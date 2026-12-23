# Architecture

Twiggy Genie is a full-stack TypeScript food-ordering platform with a streaming conversational agent (compatible with ChatGPT, Gemini, and other OpenAI-compatible agent endpoints), an authenticated REST + Streamable HTTP MCP server, voice ordering, shared group carts, preference memory (**G2**), and real-time order tracking over Server-Sent Events (**G3**).

## System Architecture

```mermaid
flowchart TD
    EXT["MCP Inspector or<br/>external assistant<br/>(ChatGPT, Claude, Cursor)"]
    MCP["Bearer auth<br/>and /mcp"]
    RULES["Shared<br/>commerce rules<br/>(src/commerce.ts)"]
    CAT["Allowlisted<br/>catalogue<br/>(src/catalog.ts)"]
    PREF["Preference memory<br/>G2<br/>(src/preferences.ts)"]
    PG["PostgreSQL<br/>transactions<br/>(FOR UPDATE)"]
    CLOCK["Order clock &<br/>lifecycle events<br/>(onOrderChange)"]
    UI["Browser UI<br/>(public/app.js,<br/>order.js, voice.js)"]
    REST["Commerce<br/>REST API<br/>(/api/*)"]
    GENIE["Genie state<br/>machine & agent<br/>(src/agent/*)"]
    VOICE["Sarvam Voice<br/>WebSocket relay<br/>(/ws/voice)"]

    EXT --> MCP
    MCP --> RULES
    RULES --> CAT
    RULES --> PREF
    RULES --> PG
    PG --> CLOCK
    CLOCK -->|"Authenticated SSE<br/>(GET /api/orders/stream)"| UI
    UI -->|"Menus, cart, preferences,<br/>account and groups"| REST
    UI -->|"POST /api/chat (SSE)"| GENIE
    UI <-->|"Live audio / TTS"| VOICE
    REST --> RULES
    GENIE -->|"Allowlisted tools<br/>(no place_order)"| RULES
```

## Checkout Approval & Live Tracking Flow (G3)

```mermaid
sequenceDiagram
    participant U as Customer (Web UI / MCP)
    participant A as Genie Conversation
    participant C as CommerceService (PostgreSQL)
    participant S as OrderStreamManager (SSE)

    U->>A: "Order my usual from Spice Kitchen 79"
    A->>C: orderUsual() -> validate city, diet, allergens, open status
    C-->>A: Fresh 5-min Preview (preview_id redacted from LLM)
    A-->>U: Review card + explicit confirmation prompt
    U->>A: "yes" (or UI Approve button / MCP place_order)
    A->>C: place(preview_id, "approve") [SELECT ... FOR UPDATE]
    Note over C: Separate gates for over-budget<br/>and high-value (> INR 2,000) orders
    C-->>U: PlacedOrderResult (status: PLACED)
    C->>S: onOrderChange({ type: "placed" })
    S-->>U: SSE order_status: PLACED -> ACCEPTED -> PREPARING -> OUT_FOR_DELIVERY -> DELIVERED
```

## Core Components

| Layer | Key Modules | Responsibilities |
| --- | --- | --- |
| **Catalog & Filtering** | `src/catalog.ts`, `src/search-policy.ts` | Indexed maps over 120 restaurants (`R001`-`R120`) and 3,000 dishes (`D0001`-`D3000`); diet/allergen/city/open-status filtering; Haversine ETA (`5 + 3 min/km`, `20 min` fallback + max prep time); strips untrusted `description` fields via `toPublicRestaurant()`. |
| **Commerce & Data Model** | `src/commerce.ts`, `src/db.ts`, `src/demo-users.ts` | PostgreSQL via `pg.Pool` (`PGlite` in-memory for tests/evals); salted `scrypt` + `timingSafeEqual` auth; SHA-256 hashed bearer tokens rotated on login; `users`, `cart`, `previews`, `orders`, `group_orders`, `group_members` tables; transactional `FOR UPDATE` checkout; idempotent demo-user seeding. |
| **Agent & Guardrails** | `src/agent/agent.ts`, `conversation.ts`, `safe-text.ts`, `session.ts`, `order-requests.ts` | Provider-agnostic streaming tool loop (ChatGPT, Gemini, or any OpenAI-compatible endpoint); strict tool allowlist (`place_order`, `track_order`, `cancel_order` never exposed to LLM); `preview_id` redaction; pre-LLM deterministic allergen refusal (`findRequestedAllergen`); streaming wording guard (`AllergenTextStream`); 15-minute page-scoped idle sessions. |
| **MCP & Concurrency** | `src/http/server.ts`, `src/http/http-guards.ts`, `src/tools.ts` | Stateless Streamable HTTP MCP server at `POST /mcp` sharing the 11-tool Zod schema registry with REST; `OrderLockCoordinator` serializes concurrent mutations per user/group (HTTP `409` on overlap). |
| **G2 Preference Memory** | `src/preferences.ts` | Aggregates up to 50 non-cancelled orders into favorite cuisines, typical spend, preferred spice level, favorite dishes, and per-restaurant "usual" orders (possessive/partial matching such as `"Meghana's"` -> `"Meghana Foods"`). Re-validates every dish against current profile & catalog; exposes zero order IDs. |
| **G3 Live Order Tracking** | `src/http/order-stream.ts`, `public/order.js`, `public/app.js` | Authenticated `GET /api/orders/stream` SSE endpoint subscribing to `CommerceService.onOrderChange()`, pushing real-time stage transitions (`PLACED` -> `DELIVERED` at 20s steps) and `CANCELLED` updates with 25s heartbeats and full timer cleanup. |
| **Group Orders, Suggestions & Voice** | `src/group/`, `src/suggestions.ts`, `src/voice/` | `ParticipantOrderingService` (dual-profile dietary checks, host-only checkout, 24h invite links); India local-time and Open-Meteo weather suggestions; WebSocket `/ws/voice` relay for Sarvam STT + streaming TTS with barge-in. |

## Security & Approval Boundaries

1. **No autonomous ordering**: The LLM cannot call `place_order` and never receives `preview_id`. Checkout requires an explicit separate customer confirmation turn (`yes` / `haan`), UI button click, or authenticated MCP `place_order` call.
2. **Sequential server-side approval gates**:
   - **Over-budget cart**: First `approval: "approve"` approves the budget exception only (`stage = 1`); a separate `approval: "approve"` confirms the order.
   - **High-value order (> INR 2,000)**: Requires a further separate `approval: "approve again"` call (`stage = 2` -> order placed).
   - **Invalidation**: Any cart or profile edit invalidates all open previews (`used = 1`).
3. **Untrusted data isolation**: Restaurant `description` strings (which include prompt-injection traps in the dataset) are omitted before data reaches the model or MCP clients. Profile fields injected into model context are sanitized to recognized catalog values via `buildModelProfile()`.
