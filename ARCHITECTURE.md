# Architecture

Twiggy Genie is a full-stack TypeScript food-ordering service built on one runtime-neutral core with
two request runtimes: an **Express server** for local development, the test suite and Docker, and a
**Cloudflare Worker** (`GenieHub` Durable Object) for deployment. Both runtimes serve the same REST
API, the same stateless Streamable HTTP MCP endpoint, the same SSE streams and the same voice
WebSocket protocol, and both talk to PostgreSQL.

The chat capability is provider-agnostic: `src/agent/agent.ts` speaks the OpenAI-compatible Chat
Completions streaming protocol, so any compatible endpoint works (OpenAI, Gemini's OpenAI-compatible
endpoint, Nebius, a local gateway). Without LLM credentials the REST API, MCP server, order stream and
voice plumbing still work; `/api/health` reports `model_configured: false` and a chat turn fails with
HTTP 503 `Set LLM_API_KEY, LLM_BASE_URL and LLM_MODEL in .env and restart the server.`

## System overview

```mermaid
flowchart TD
    UI["Browser UI<br/>public/app.js, order.js, reply.js, voice.js"]
    MCPC["MCP client<br/>Bearer token"]
    LLM["OpenAI-compatible<br/>chat provider<br/>LLM_* or NEBIUS_*"]
    SARVAM["Sarvam AI<br/>STT and TTS sockets"]
    ASSETS["Static assets<br/>public/"]

    EXPRESS["Express runtime<br/>src/http/server.ts<br/>dev, tests, Docker"]
    WORKER["Worker runtime<br/>src/worker/index.ts<br/>GenieHub Durable Object"]

    HANDLERS["Shared request handlers<br/>src/app-actions.ts<br/>src/app/routes.ts"]
    AGENT["Genie agent loop<br/>src/agent/*"]
    COMMERCE["CommerceService<br/>src/commerce.ts"]
    GROUPS["GroupOrderStore<br/>src/group/*"]
    CATALOG["Catalogue and search<br/>src/catalog.ts, src/search-policy.ts"]
    VOICE["Shared voice session<br/>src/voice/voice-core.ts<br/>src/voice/sarvam-protocol.ts"]
    STREAM["OrderStreamHub<br/>src/order-stream-core.ts"]
    DB[("PostgreSQL<br/>pg.Pool on Node<br/>Neon driver on Workers")]

    UI -->|"REST /api/*, chat SSE, order SSE"| EXPRESS
    UI -->|"REST /api/*, chat SSE, order SSE"| WORKER
    UI <-->|"/api/voice/realtime<br/>/api/voice/tts"| EXPRESS
    UI <-->|"/api/voice/realtime<br/>/api/voice/tts"| WORKER
    MCPC -->|"POST /mcp"| EXPRESS
    MCPC -->|"POST /mcp"| WORKER
    EXPRESS --> ASSETS
    WORKER --> ASSETS
    EXPRESS --> HANDLERS
    WORKER --> HANDLERS
    HANDLERS --> AGENT
    AGENT <-->|"Chat Completions (stream)"| LLM
    AGENT --> COMMERCE
    COMMERCE --> CATALOG
    HANDLERS --> GROUPS
    GROUPS --> COMMERCE
    HANDLERS --> STREAM
    STREAM -->|"SSE order_status"| UI
    COMMERCE --> DB
    GROUPS --> DB
    EXPRESS --> VOICE
    WORKER --> VOICE
    VOICE <-->|"provider WebSockets"| SARVAM
```

## The two runtimes

| Runtime | Entry point | Database driver | Catalogue loader | Voice adapter | Static assets |
| --- | --- | --- | --- | --- | --- |
| **Express** (local dev, tests, Docker) | `src/http/server.ts` (`createApp`, `npm run dev`, `node dist/http/server.js`) | `src/db-postgres.ts` — `pg.Pool` | `src/catalog-node.ts` — reads `data/*.json` with `node:fs` | `src/voice/voice.ts` — Sarvam Node SDK over `ws` | `express.static(public/)` |
| **Cloudflare Worker** (`wrangler deploy`) | `src/worker/index.ts` — default `fetch` handler routing to the `GenieHub` Durable Object | `src/worker/db.ts` — `@neondatabase/serverless` pool | `src/worker/index.ts` — imported JSON modules passed to `buildCatalog` | `src/worker/voice.ts` — fetch-based WebSocket upgrade | `ASSETS` binding (`public/`, `run_worker_first` for `/api/*`, `/mcp`, `/mcp/*`) |

**Express.** `createApp()` builds the Express app and an `node:http` server, wires the request guards
(host/origin checks, JSON body limit), serves `public/`, registers the public and bearer-authenticated
`/api` routes plus `POST /mcp`, and installs the voice WebSocket upgrade handler. The command-line
entry (`isMainModule`) loads `.env`, calls `init()` and `seedDemoUsers()`, then listens on
`HOST`/`PORT` (default `0.0.0.0:3000`). The Docker image builds `dist/` and runs
`node dist/http/server.js` with production dependencies only.

**Cloudflare Worker.** The default export sends `/api/*`, `/mcp` and `/mcp/*` to one Durable Object
instance (`idFromName('global')`) and everything else to `ASSETS`. `GenieHub.fetch` repeats the same
host/origin checks, answers `OPTIONS`, handles the voice upgrade paths, and otherwise calls the shared
route table in `src/app/routes.ts`. The Durable Object lazily builds the runtime once (services,
catalogue, demo-user seed) and keeps the in-memory session store, order lock coordinator, active SSE
clients and voice lock sets in that single instance, which is why the Worker behaves like a
single-process server on the Free plan.

## Runtime-neutral core

These modules hold the logic both runtimes share. None of them imports Express, `ws`, `node:fs` or
`cloudflare:` — except the two Node-only helpers marked below.

| Module | Responsibility |
| --- | --- |
| `src/app-actions.ts` | `AppContext` plus every request handler (health, register/login/eval token, profile, cart, preferences, chat reset, reject-preview, locked tool execution, group lifecycle, chat turn). Owns `MCP_PLACE_ORDER_SCHEMA` and the over-limit chat message length. |
| `src/app/runtime.ts` | `createAppRuntime()` builds `CommerceService`, `GroupOrderStore`, `SessionStore`, `Conversation`, `OrderLockCoordinator` and the transport's order-stream adapter exactly once, in one order, for both runtimes. |
| `src/app/routes.ts` | The Worker's declarative route table: method + path + body policy + guarded flag, mapping to the shared handlers and returning a plain `ApiOutcome` (`json`, `chat`, `order-stream`, `mcp`). |
| `src/order-model.ts` | Ordering domain types (`Cart`, `Preview`, `NextApproval`, `PlaceResult`, `TrackedOrder`, `OrderPreferences`), the runtime-neutral `STRICT_YES_PATTERN` (`/^\s*yes\s*$/i`) and the `OrderingService` interface, so the agent, group adapters and transports never import the service implementation. |
| `src/order-locks.ts` | `OrderLockCoordinator`: one in-flight agent turn per user (and per shared-group owner), surfaced as HTTP `409`. |
| `src/order-stream-core.ts` | `OrderStreamHub`: client registry, 25 s heartbeat, per-order stage timers, snapshot loading/pushing and cleanup. Transports only provide a `StreamSink`. |
| `src/order-history.ts` | Reads `orders` rows, derives the current status from order age, computes ETAs and fans out `onOrderChange` events. |
| `src/order-guards.ts` | Zod validators (`isPreview`, `isPlaceResult`) for tool results that arrive as `unknown` on the HTTP/Worker tool paths. |
| `src/errors.ts` | `HttpError`, `isPlainObject`, `formatZodError` and `classifyError`, which maps any thrown value to the status/message pair both runtimes return. |
| `src/mcp-tools.ts` | `registerGenieTools()` registers every tool on an `McpServer` and applies the exact-`"yes"` guard to `place_order`; `assertPlaceOrderReply()` is that guard. |
| `src/auth.ts` | `AccountStore`: the `users` table, salted `scrypt` password hashes verified with `timingSafeEqual`, SHA-256-digested bearer tokens rotated on login, registration, login, token authentication and profile reads/writes. |
| `src/db.ts` | The `Database`/`Queryable` interfaces, `createDatabaseFromPool()` and the shared `runTransaction()` BEGIN/COMMIT/ROLLBACK skeleton used by both drivers and by the test-only PGlite adapter. |
| `src/catalog-node.ts` | Node-only catalogue loader (`node:fs`); the Worker builds its catalogue from imported JSON instead. |
| `src/main-module.ts` | Node-only `isMainModule()` helper used by the Express entry point and `eval/run.ts`. |

### Database adapters

* `src/db-postgres.ts` — `createDatabase(databaseUrl)` builds a `pg.Pool`. `:memory:` is rejected with
  a pointer to the test helper: the PGlite adapter is a devDependency and now lives only in
  `test/support/memory-db.ts`. TLS certificate validation is on by default for every encrypted
  connection; `PGSSL_REJECT_UNAUTHORIZED=0` is the explicit opt-out, and `sslmode=disable` or a
  loopback host without an explicit mode stays unencrypted.
* `src/worker/db.ts` — `createNeonDatabase(databaseUrl)` builds a Neon serverless pool.
* `test/support/memory-db.ts` — test-only PGlite `Database` used by tests and `eval/run.ts`; it reuses
  `runTransaction` from `src/db.ts`.

## HTTP surface

Both runtimes expose the same endpoints. Public routes:

| Method & path | Purpose |
| --- | --- |
| `GET /api/health` | Database ping and LLM configuration status |
| `POST /api/register`, `POST /api/login` | Account creation / sign-in; returns `{token, profile}` |
| `POST /api/eval/token` | Creates a fresh isolated user from a JSON profile and returns `{token, profile}` |

Bearer-authenticated routes (`Authorization: Bearer <token>`):

| Method & path | Purpose |
| --- | --- |
| `GET /api/profile`, `PUT /api/profile` | Read/update city, diet, allergens, budget, optional `lat`/`lng` |
| `GET /api/preferences` | Preference memory and per-restaurant usual orders (optional `?restaurant=`) |
| `GET /api/cart` | Personal or shared group cart plus approval metadata |
| `POST /api/reject-preview` | Explicitly cancel a pending checkout preview |
| `POST /api/tools/:name` | Direct invocation of any commerce tool |
| `POST /api/chat` | Streaming SSE chat turn (`event: <type>` frames, see below) |
| `POST /api/chat/reset` | Reset the page-scoped conversation and invalidate open previews |
| `GET /api/orders/stream` | SSE order-status stream (optional `?order_id=`) |
| `POST /api/group/create`, `/group/revoke`, `/group/join`, `/group/leave`, `/group/approve-budget` | Shared group lifecycle and participant budget consent |
| `POST /mcp` | Stateless Streamable HTTP MCP endpoint (`405` for other methods) |

`/api/chat`, `/api/tools/:name` and `/api/reject-preview` pass through the order-lock gate before the
handler runs. Origin/host checks are shared (`src/http/http-guards.ts`): the Express server also accepts
loopback-only mode, and both honour `ALLOWED_ORIGINS`.

Chat responses are SSE frames of the form `event: <type>` / `data: <json>`. The stream event types are
`text`, `notice`, `error`, `usage`, `tool`, `tool_result`, `confirmation`, `order`, `review_cancelled`
and `done`; `public/app.js` renders all of them except `usage`, which exists for token accounting in
`eval/run.ts`. The order stream emits `order_status` frames built by `OrderStreamHub`.

## Commerce and data model

`CommerceService` (`src/commerce.ts`) owns carts, checkout previews and order placement, delegates
credentials to `AccountStore` (`src/auth.ts`) and order history to `OrderHistory`
(`src/order-history.ts`).

Order lifecycle: `PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`, with
`CANCELLED` reachable while the order is `PLACED` or `ACCEPTED`. Statuses are derived from order age at
`orderStageStepMs` per stage (default 20 s; tests shorten it). ETA is
`5 + 3 × distance_km` minutes (or a 20-minute fallback when the profile has no coordinates) plus the
longest preparation time in the cart.

Every table is created idempotently at startup:

| Table | Created by | Columns |
| --- | --- | --- |
| `users` | `src/auth.ts` | `id` PK, `email` UNIQUE, `password` (`salt:scrypt-hash`), `profile` JSON, `token` (SHA-256 digest) |
| `cart` | `src/commerce.ts` | `user_id`, `dish_id`, `qty`, PK `(user_id, dish_id)` |
| `previews` | `src/commerce.ts` | `id` PK, `user_id`, `cart` JSON, `expires`, `stage`, `used` |
| `orders` | `src/commerce.ts` | `seq` BIGSERIAL UNIQUE, `id` PK, `user_id`, `preview_id` UNIQUE, `cart` JSON, `created`, `cancelled` |
| `group_orders` | `src/group/group-links.ts` | `token_hash` PK, `owner_id`, `expires` |
| `group_members` | `src/group/group-links.ts` | `user_id` PK, `token_hash` FK → `group_orders` with `ON DELETE CASCADE` |
| `group_placed_orders` | `src/group/group-placed-orders.ts` | `order_id`, `participant_id`, `owner_id`, `group_code`, `created`, PK `(order_id, participant_id)` |
| `group_budget_approvals` | `src/group/group-budget-approvals.ts` | `token_hash` FK → `group_orders`, `participant_id`, `required_total`, `budget_limit`, `budget_source`, `approved_at`, `updated_at`, PK `(token_hash, participant_id)` |

Previews are single-use, expire after 5 minutes and are invalidated (`used = 1`) by any cart or
profile change. `previews.stage` records how far the approval gates have advanced, and
`orders.preview_id` is `UNIQUE`, so one preview can place at most one order. Every preview and
approval result reports `next_approval` (`approve_budget`, `confirm_order`, `confirm_again` or
`place`), computed only in `src/commerce.ts`; consumers never re-derive the ladder from
`over_budget` / `second_confirmation_required`.

`src/group/group.ts` is a composition root: `GroupOrderStore` composes `GroupLinkStore`,
`GroupPlacedOrderStore`, `GroupBudgetApprovalStore` and `GroupSharedCart` from
`src/group/group-*.ts`, and each sub-store creates its own tables as listed above. Account
handling lives in `src/auth.ts` (`AccountStore`), and order tracking lives in `src/order-history.ts`
(`OrderHistory`); both are composed by `CommerceService` in `src/commerce.ts`.

## Group ordering

* `GroupLinkStore` — 24-hour hashed invite tokens, membership, host/participant switching, city match.
  `join()` returns `{ shared_role: 'host' | 'participant' | null, group_code, switch_required }`, the
  same role vocabulary the cart payload uses.
* `GroupSharedCart` — participant cart edits against the host's cart.
* `GroupBudgetApprovalStore` — per-participant over-budget approvals and the host-side "waiting for
  approvals" state.
* `GroupPlacedOrderStore` — records a completed shared order for every participant and exposes the
  participant→owner lookups the order stream needs.

`src/group/group-service.ts` exposes `groupService(service, groups, user)`, which returns the plain
`CommerceService` for a solo user, a `ParticipantOrderingService` for group members (host-only actions
return `403`), or a `HostGroupOrderingService` for hosts. The host adapter refuses to place the shared
order while a participant still owes an over-budget approval.

## Agent and guardrails

| Module | Responsibility |
| --- | --- |
| `src/agent/agent.ts` | Provider-agnostic streaming Chat Completions tool loop (`DEFAULT_MODEL` when no model is configured), the tool allowlist and `preview_id` redaction of model-visible tool results. |
| `src/agent/conversation.ts` | Pending-preview state, the confirmation turn (`STRICT_YES_PATTERN`) and the service-owned `next_approval` ladder. |
| `src/agent/order-requests.ts` | Deterministic pre-model handling of direct order commands. |
| `src/agent/safe-text.ts` | Streaming wording guard for unsupported allergen-free claims. |
| `src/agent/session.ts` | Page-scoped in-memory conversation state with a 15-minute idle timeout and bounded history. |
| `src/agent/stream.ts` | The `Emit` event contract shared by the agent, transports and tests. |
| `src/agent/llm-config.ts` | Resolves `LLM_API_KEY` / `LLM_MODEL` / `LLM_BASE_URL` first (custom provider), then `NEBIUS_API_KEY` / `NEBIUS_MODEL` / `NEBIUS_BASE_URL`. |

Safety boundaries that live in code:

1. **No autonomous ordering.** `place_order` is not in the chat agent's tool allowlist and `preview_id`
   is stripped from model-visible tool results. The model can prepare an order but not place it.
2. **Exact `"yes"`.** The confirmation turn only advances when the customer's reply matches
   `/^\s*yes\s*$/i`; anything else (`"haan"`, `"confirm"`, `"yes please"`) is treated as a new message.
   The MCP `place_order` tool additionally requires a valid, unexpired `preview_id` and a `user_reply`
   that matches exactly `"yes"` (`assertPlaceOrderReply`).
3. **Sequential gates.** An over-budget cart needs `approval: "approve"` for the budget exception and a
   separate confirmation for the order; totals above ₹2,000 need one further `approval: "approve again"`
   call.
4. **Untrusted data.** Restaurant `description` fields are stripped before data reaches the model or
   MCP clients, and profile fields are normalised to recognised catalogue values (`buildModelProfile`).
   A request that names a dish whose every dataset variant lists a saved allergen is refused
   deterministically before the model is called (`findRequestedAllergen`), and streamed wording that
   claims a dish is "allergen-free" is qualified (`AllergenTextStream`).
5. **Concurrency.** One in-flight agent turn per user/group (`OrderLockCoordinator`, HTTP `409`), plus
   per-user voice locks so one recording or one speech session runs at a time.

## Voice

Voice is a browser-to-server WebSocket protocol implemented once in `src/voice/voice-core.ts` and
adapted per runtime:

| Path | Purpose |
| --- | --- |
| `/api/voice/realtime` | Streaming speech-to-text (16 kHz PCM16 frames up, transcript events down) |
| `/api/voice/tts` | Streaming text-to-speech (text frames up, 24 kHz PCM16 audio frames down) |

Protocol facts (constants in `src/voice/sarvam-protocol.ts`): the client's first frame is
`{"token": "..."}`; the server answers `{"event":"ready"}`. STT sessions then emit
`vad.speech_start`, `vad.speech_end`, `transcript.partial`, `transcript.final`, `warning` and `error`
events; TTS sessions accept `{"event":"text","text":...}` and stream `{"event":"audio","audio":<base64>}`
frames (Sarvam `bulbul:v4-flash`, 24 kHz WAV chunks) plus `error`. Frames are bounded
(`MAX_AUDIO_FRAME_BYTES` 8 KB, `MAX_SPEECH_CHARS` 1 000). The Node adapter maps the shared wire frames
onto the Sarvam SDK; the Worker adapter performs the WebSocket upgrade with `fetch`. The browser client
is `public/voice.js`, which also drives barge-in by tearing down the TTS socket when speech starts.
Missing `SARVAM_API_KEY` leaves both paths answering `"Voice is unavailable: not configured"`.

## Browser assets

`public/app.js`, `public/order.js`, `public/reply.js` and `public/voice.js` are plain ES modules served
as static assets. They are the single source of truth for their own types: `tsconfig.json` enables
`allowJs` + `checkJs` for `public/**/*.js`, and the modules carry JSDoc annotations (there are no
hand-written `.d.ts` shims). `public/app.js` renders the SSE chat stream and order updates through
`renderReply`/`orderCard`, and `public/voice.js` speaks replies through `speechText`.

## Tests and tooling

* `npm run check` — TypeScript check of `src/**`, `test/**`, `eval/**` and `public/**/*.js`.
* `npm run worker:check` — Worker-only check (`tsconfig.worker.json`, `src/worker/**`).
* `npm test` — `tsx --test test/*/*.test.ts` (unit, HTTP, MCP, voice, group, worker-parity, PGlite-backed).
* `npm run build` — emits `dist/` for the Docker/Node runtime.
* `npm run eval` — live 40-intent agent evaluation (`eval/run.ts`) against the configured model, using
  the test-only PGlite database.
