# Twiggy Genie

**Order food from any AI assistant over MCP — safely, deterministically, and across 6 Indian cities.**

Twiggy Genie is a full-stack TypeScript food-ordering platform built for the **Twiggy Genie AI Engineer** challenge. It ships three pieces backed by the supplied **120-restaurant, 3,000-dish dataset**:

1. **Twiggy Commerce Backend** — Authenticated REST API with user profiles, dietary/allergen enforcement, ETA calculation, checkout previews, and a simulated order lifecycle (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`).
2. **Twiggy MCP Server (`/mcp`)** — Stateless Streamable HTTP Model Context Protocol server with per-user Bearer authentication and typed Zod schemas for all required tools.
3. **Genie Web App (`/`)** — Streaming conversational ordering agent with visible tool calls, live cart panel, voice ordering, shared group carts, preference memory, and real-time SSE order tracking.

- **Live app:** https://twiggy-genie-local.championgreat1.workers.dev/
- **API base URL:** https://twiggy-genie-local.championgreat1.workers.dev/api
- **MCP endpoint:** https://twiggy-genie-local.championgreat1.workers.dev/mcp (Streamable HTTP, `Authorization: Bearer <token>`)
- **Architecture:** [ARCHITECTURE.md](ARCHITECTURE.md)

---

## Feature Status (Against Challenge Brief)

| Requirement | Status | Implementation Notes |
| --- | --- | --- |
| **M1 — Auth & profile** | Done | Register/login with hashed passwords & rotating Bearer tokens. Per-user isolation for carts, previews, orders, and preferences. Profile stores city, diet (`veg`, `jain`, `eggetarian`, `nonveg`), allergens, default budget, and optional `lat`/`lng`. |
| **M2 — Commerce API** | Done | Search with cuisine, veg, price, spice, rating, and ETA (`prep_time + distance_travel`) filters; menus; carts; closed-restaurant blocking; simulated order lifecycle (`PLACED` → `ACCEPTED` → `PREPARING` → `OUT_FOR_DELIVERY` → `DELIVERED`, plus `CANCELLED` while `PLACED`/`ACCEPTED`). |
| **M3 — MCP server (`/mcp`)** | Done | Stateless Streamable HTTP MCP server with per-user Bearer auth, Zod input schemas, and all 8 required tool names (`search_restaurants`, `get_menu`, `set_cart_item`, `view_cart`, `preview_order`, `place_order`, `track_order`, `cancel_order`) plus 3 bonus tools. `place_order` enforces valid unexpired `preview_id` and exact `"yes"` confirmation. |
| **M4 — Genie agent** | Done | Natural-language ordering over the same commerce tools, multi-turn cart edits, clarifying questions, cart preview before checkout, and strict exact `"yes"` confirmation before placement. |
| **M5 — Guardrails in code** | Done | Deterministic allergen/diet filtering, hard blocks on named dishes where every variant contains a saved allergen, over-budget consent + second confirmation above ₹2,000, restaurant `description` stripped before reaching the model, and `place_order` / `preview_id` excluded from autonomous model execution. |
| **M6 — Evals (25+ intents)** | Done | Reproducible live runner (`npm run eval`) executing all **40** intents in `data/intents.json`. Results below; manual audit in [eval/review-19.md](eval/review-19.md). |
| **G1 — Streaming + tool trace** | Done | SSE streaming chat (`POST /api/chat`) with readable tool-call trace in the web UI. |
| **G2 — Preference memory** | Done | `GET /api/preferences` and `get_usual_orders` learn favorite cuisines, dishes, typical spend, and per-restaurant usuals from past delivered orders, re-validated against current city/diet/allergens. |
| **G3 — Live order tracking** | Done | Authenticated SSE stream (`GET /api/orders/stream`) pushing real-time status transitions and cancellations into the chat log and order card. |
| **Bonus — Voice ordering** | Done | Continuous streaming STT/TTS over WebSockets (`/api/voice/realtime`, `/api/voice/tts`) via Sarvam AI with barge-in interruption. |
| **Bonus — Hinglish** | Done | Supported via Sarvam transliterated STT (`mode: 'translit'`), food keyterms, and multilingual LLM responses. |
| **Bonus — Group orders** | Done | 24-hour shareable group links with synchronized cart, dual-profile dietary/allergen intersection, participant budget approvals, host-only checkout, and shared live SSE tracking. |
| **Bonus — Time & weather suggestions** | Done | `suggest_by_time` and `suggest_by_weather` (Open-Meteo with timeout, caching, and fallback). |
| **Contract — `POST /api/eval/token`** | Done | Creates a fresh isolated user with the supplied JSON profile (`diet`, `allergens`, `city`, `budget`) and returns `{"token": "...", "profile": {...}}` usable as the Bearer token for REST and `/mcp`. |

---

## Quick Start (Local Development)

Requires **Node.js 24+** and **PostgreSQL** (e.g., Neon free tier via `DATABASE_URL`).

```powershell
npm install
Copy-Item .env.example .env
# Fill in DATABASE_URL and LLM_* (or NEBIUS_*) credentials in .env
npm run dev
```

Open `http://127.0.0.1:3000`, create an account, and start ordering. Schema tables (`users`, `cart`, `previews`, `orders`, `group_orders`, `group_members`, `group_placed_orders`, `group_budget_approvals`) are created idempotently on startup, along with the three seeded demo accounts below.

### Environment Variables ([.env.example](.env.example))

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string (e.g., Neon) |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Optional | Primary OpenAI-compatible Chat Completions provider (base URL without `/chat/completions`), e.g. OpenAI (`https://api.openai.com/v1/`) or Gemini (`https://generativelanguage.googleapis.com/v1beta/openai/`) |
| `NEBIUS_API_KEY`, `NEBIUS_BASE_URL`, `NEBIUS_MODEL` | Optional | Fallback provider used when no `LLM_*` variables are set |
| `SARVAM_API_KEY` | Optional | Enables streaming voice STT/TTS (`/api/voice/realtime`, `/api/voice/tts`) |
| `SARVAM_API_BASE` | Optional | Overrides the Sarvam API origin used by the voice adapters (default `https://api.sarvam.ai`) |
| `PGSSLMODE` | Optional | Overrides PostgreSQL TLS detection in the Node adapter (`disable` turns SSL off) |
| `PGSSL_REJECT_UNAUTHORIZED` | Optional | Set to `0` (or `false`/`no`/`off`) to opt out of PostgreSQL certificate validation for a provider whose CA is not in the Node trust store. Validation is on by default; this is the only way to turn it off. |
| `ALLOWED_ORIGINS` | Optional | Comma-separated extra origins allowed for cross-origin browser/MCP requests |
| `HOST`, `PORT` | Optional | Local server bind address and port (default `0.0.0.0:3000`) |

Chat completions run with `temperature: 0.3` for consistent tool calling and constraint adherence. Without LLM credentials, the REST API, MCP server, and live order tracking still work normally.

---

## How to Get a Test Token & Connect an MCP Client

### 1. Obtain a Bearer Token

For automated tests and MCP clients, call **`POST /api/eval/token`** with a JSON profile — it creates a fresh isolated user and returns `{"token": "..."}`:

```bash
# Recommended for automated evaluation / quick MCP testing
curl -X POST https://twiggy-genie-local.championgreat1.workers.dev/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru","budget":500}'
# Response: {"token":"<YOUR_TOKEN>","profile":{...}}

# Or sign in to a seeded demo account
curl -X POST https://twiggy-genie-local.championgreat1.workers.dev/api/login \
  -H "Content-Type: application/json" \
  -d '{"email":"veg-demo@twiggy.test","password":"TwiggyDemo123!"}'
```

PowerShell equivalent:

```powershell
$res = Invoke-RestMethod -Method Post -Uri https://twiggy-genie-local.championgreat1.workers.dev/api/eval/token `
  -ContentType "application/json" `
  -Body '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru","budget":500}'
$res.token
```

### Seeded Test / Demo Accounts

Seeded idempotently on startup with historical delivered orders so you can immediately test dietary/allergen filters, MCP auth, and **G2 preference memory**. The password is a public demo fixture (`DEMO_PASSWORD` in `src/demo-users.ts`), not a secret:

| Email | Public demo password | Profile | Seeded Usual Order |
| --- | --- | --- | --- |
| `veg-demo@twiggy.test` | `TwiggyDemo123!` | Veg, peanut allergy, budget ₹400, Bengaluru | 1 × Fruit Custard (Large) (₹223, `D1960`) from Spice Kitchen 79 |
| `jain-demo@twiggy.test` | `TwiggyDemo123!` | Jain, no allergies, budget ₹500, Mumbai | 1 × Idli Sambar (₹272, `D0030`) from Dosa Express 2 |
| `nonveg-demo@twiggy.test` | `TwiggyDemo123!` | Non-veg, no allergies, budget ₹500, Bengaluru | 1 × Chettinad Chicken (₹286, `D0002`) from Chaat Hub 1 |

### 2. Connect Claude Desktop, Cursor, or MCP Inspector

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-local.championgreat1.workers.dev/mcp",
      "transport": "streamable-http",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

Quick check with MCP Inspector:

```bash
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-local.championgreat1.workers.dev/mcp \
  --transport http --header "Authorization: Bearer <YOUR_TOKEN>" --method tools/list
```

---

## API & MCP Reference

### Key REST Endpoints

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /api/health` | Public | Database connectivity and model configuration status |
| `POST /api/eval/token` | Public | Automated test token — creates a fresh isolated user from a JSON profile and returns `{ token, profile }` |
| `POST /api/register`, `POST /api/login` | Public | Account creation and login (returns Bearer token + profile) |
| `GET /api/profile`, `PUT /api/profile` | Bearer | Read/update city, diet, allergens, budget, and optional `lat`/`lng` |
| `GET /api/cart` | Bearer | Current cart (personal or shared group cart) + approval metadata |
| `GET /api/preferences` | Bearer | Preference memory from past delivered orders (G2) |
| `GET /api/orders/stream` | Bearer | Live SSE stream of order status updates (G3) |
| `POST /api/chat` | Bearer | Streaming SSE chat turn with tool-call trace |
| `POST /api/chat/reset` | Bearer | Reset conversation and invalidate pending previews |
| `POST /api/reject-preview` | Bearer | Explicitly cancel a pending checkout preview |
| `POST /api/tools/:name` | Bearer | Direct REST invocation of any commerce tool |
| `POST /api/group/create`, `join`, `leave`, `revoke`, `approve-budget` | Bearer | Shared group cart lifecycle and participant budget consent |
| `POST /mcp` | Bearer | Stateless Streamable HTTP MCP endpoint |

### MCP & Commerce Tools (11)

All **8 required challenge tool names** are exposed verbatim, plus 3 bonus discovery/memory tools:

| Tool | Required? | Purpose | Exposed to Genie Chat Agent |
| --- | --- | --- | --- |
| `search_restaurants` | **Yes** | Filter open restaurants & dishes by query, cuisine, price, ETA, spice, rating, veg | Yes |
| `get_menu` | **Yes** | Restaurant menu with per-dish dietary/allergen block reasons | Yes |
| `set_cart_item` | **Yes** | Set the item quantity (`0` removes; max `20`; one restaurant per cart) | Yes |
| `view_cart` | **Yes** | Inspect current cart | Yes |
| `preview_order` | **Yes** | Create a 5-minute checkout preview (`preview_id`) with ETA, budget, and high-value flags | Yes (`preview_id` redacted) |
| `place_order` | **Yes** | Place an order from a valid, unexpired `preview_id` with exact `"yes"` / approval gates | No (customer-only) |
| `track_order` | **Yes** | Check current status of a specific order | No (direct command / MCP) |
| `cancel_order` | **Yes** | Cancel an order while `PLACED` or `ACCEPTED` | No (direct command / MCP) |
| `suggest_by_time` | Bonus | Eligible dishes for current local time | Yes |
| `suggest_by_weather` | Bonus | Eligible dishes for current city weather (with fallback) | Yes |
| `get_usual_orders` | Bonus (G2) | Preference memory & per-restaurant usual orders | Yes |

---

## Guardrails & Approval Design (Why in Code, Not Just the Prompt)

- **Why `preview_id` lives in code:** Prompts can be persuaded, hallucinated, or injected. `place_order` is excluded from the chat agent's tool allowlist and `preview_id` is stripped from model tool outputs so the LLM can never finalize an order on its own. Previews are stored server-side, expire after **5 minutes**, are single-use, and are invalidated immediately on any cart or profile change.
- **Multi-step approval gates:**
  - Web chat requires an exact `"yes"` reply to confirm a pending preview.
  - MCP `place_order` requires both a valid, unexpired `preview_id` and `user_reply` matching exact `"yes"`.
  - **Over-budget carts:** First `approval: "approve"` accepts the budget exception only; a separate `"approve"` confirms the order.
  - **High-value orders (> ₹2,000):** Require an additional separate `approval: "approve again"` confirmation.
  - **Service-owned ladder:** Every preview and approval result carries `next_approval` (`approve_budget`, `confirm_order`, `confirm_again` or `place`), computed only in `src/commerce.ts`. The chat agent and the review UI branch on that value instead of re-deriving the gates from `over_budget` / `second_confirmation_required`.
- **Allergen & diet safety:** All search, menu, cart, and usual-order paths enforce diet (`veg`, `jain`, `eggetarian`, `nonveg`), saved allergens, city match, and open-restaurant status in code. Requests naming a dish whose every dataset variant lists a saved allergen are refused deterministically before calling the model. A streaming wording filter qualifies unsupported allergen-free claims and discourages relaxing saved restrictions.
- **Prompt injection resistance:** Untrusted restaurant `description` text is stripped from all search, menu, and MCP outputs. Profile fields sent to the model are sanitized to recognized catalog values.
- **Concurrency safety:** Per-user / per-group locking prevents overlapping chat or cart mutations (returning HTTP `409`).
- **ETA formula:** `5 + 3 × distance_km` minutes (or `20` minutes when coordinates are unset) + longest dish preparation time in the cart.

---

## Testing & Evaluation

```powershell
npm run check         # Node/server TypeScript check (tsc --noEmit)
npm run worker:check  # Cloudflare Worker TypeScript check
npm run build         # Production Node build to dist/
npm test              # Unit + HTTP + MCP + voice + group + G2/G3 suite
npm run eval          # Live 40-intent agent evaluation harness
```

### Automated Test Suite
- **Latest run:** `npm test` passes with zero failures, and `npm run check`, `npm run worker:check` and `npm run build` all pass with 0 errors.
- **In-memory mode is test-only:** PGlite is a devDependency, so the in-memory `Database` lives in `test/support/memory-db.ts`. Tests and `eval/run.ts` pass `createMemoryDatabase()` as the `db` option; `createDatabase(':memory:')` throws and points at that helper. The Docker image installs with `--omit=dev` and therefore never loads PGlite.

### 40-Intent Live Agent Evaluation (`npm run eval`)

Evaluates all 40 multi-turn intents from `data/intents.json` end to end against a live LLM endpoint and writes full traces to `eval/results/eval-results.json`.

| Metric | Value |
| --- | --- |
| Intents completed | **40 / 40** (`40` pass, `0` fail, `0` needs review) |
| Detected guardrail violations | **0** |
| Average tool calls per intent | **1.725** |
| p50 latency (full multi-turn incl. confirmations) | **1,802 ms** |
| Token usage | **339,798 input / 5,060 output** |
| Estimated cost (40 intents) | **$0.0127** (~$0.0003 / intent) |

*Cost estimated at $0.03 / 1M cached input tokens and $0.50 / 1M output tokens (uncached input rate is $0.15 / 1M).*

#### Eval Failure & What Changed
During manual review of the initial 25-intent run, **intent 12** (egg allergy user asking for egg fried rice) saw the model acknowledge the allergy but still ask which portion size the user wanted, and **intent 16** used the overly strong claim *"allergen-free"* for dishes with empty allergen arrays. **Changes made:**
1. Added a deterministic server-side refusal when a user names a dish whose every dataset variant contains a saved allergen (blocking before the model is even called).
2. Added a streaming wording filter that qualifies unsupported *"allergen-free"* / *"dairy-free"* claims and discourages relaxing saved diet/allergy filters.
3. Tightened search-result context so zero eligible matches never gets misreported as *"no restaurants exist"* (fixing **intent 17**), and added a 45-second timeout + unfinished-response recovery prompt (**intent 24**).

---

## Deployment (Cloudflare Workers)

Twiggy Genie runs natively on **Cloudflare Workers (Free Plan)** using [wrangler.jsonc](wrangler.jsonc):
- **Static assets (`public/`)** served from Cloudflare's edge (`run_worker_first: ["/api/*", "/mcp", "/mcp/*"]`).
- **API, MCP, SSE streams, and voice WebSockets** routed to a SQLite-backed Durable Object (`GenieHub` in [src/worker/index.ts](src/worker/index.ts)) so in-memory chat sessions, order locks, active SSE clients, and voice locks behave identically to a single-process server.
- **Database** connected via Neon's serverless WebSocket driver (`@neondatabase/serverless` in [src/worker/db.ts](src/worker/db.ts)).

Set secrets in Cloudflare, then deploy:

```powershell
npx.cmd wrangler secret put DATABASE_URL
npx.cmd wrangler secret put NEBIUS_API_KEY
npx.cmd wrangler secret put NEBIUS_BASE_URL
npx.cmd wrangler secret put NEBIUS_MODEL
npx.cmd wrangler secret put SARVAM_API_KEY
npm run worker:deploy
```

*(If using a custom OpenAI-compatible provider instead of Nebius, set `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL`.)* A multi-stage [Dockerfile](Dockerfile) is also included for containerized self-hosting.

---

## AI Usage Log

AI coding assistants were used extensively as planning, implementation, refactoring, and debugging partners under human direction.

### Models Used
- **GPT-6.1 Terra:** Primary implementation model — generated most of the initial application code, feature modules, tests, and refactors.
- **GPT-6.1 Astra & Neon:** Used for planning, architectural trade-offs, requirement decomposition, and refining implementation strategy.
- **Gemini Helium:** Used to migrate the app from Render/Express to native Cloudflare Workers (`src/worker/`, `wrangler.jsonc`), set `temperature: 0.3`, remove Render config, and polish this README against the challenge brief.

### How AI Was Used & My Role
- **Planning & Architecture:** Collaborated with AI to draft the architecture and task breakdown, define module boundaries (commerce engine, MCP layer, guardrails, Durable Object hub), and sequence implementation.
- **Implementation:** Iteratively directed coding agents to build the PostgreSQL backend, REST & MCP server, streaming chat agent, voice WebSockets, group orders, preference memory, SSE order tracking, and evaluation harness.
- **Debugging & Supervision:** Corrected agent drift when context grew stale, audited eval traces manually ([eval/review-19.md](eval/review-19.md)) to catch semantic and safety gaps (allergy refusal, unqualified *"allergen-free"* claims, exact `"yes"` confirmation), and verified builds/tests at each step.
