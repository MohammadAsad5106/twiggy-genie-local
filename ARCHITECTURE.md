# Architecture

Twiggy Genie is a full-stack TypeScript food-ordering application with a streaming chat agent, an authenticated REST + MCP commerce backend, voice ordering, shared group carts, preference memory (G2), and real-time order tracking over Server-Sent Events (G3).

## System Overview

```text
Browser UI (public/app.js, order.js, voice.js)
  |-- POST /api/chat (SSE)            --> Conversation --> Agent Loop (OpenAI-compatible LLM: ChatGPT, Gemini, etc.)
  |-- GET  /api/orders/stream (SSE)   --> OrderStreamManager <-- CommerceService.onOrderChange
  |-- GET  /api/preferences           --> Preference Memory (src/preferences.ts)
  |-- REST /api/* & /api/tools/:name  --> OrderLockCoordinator --> OrderingService
  +-- WS   /ws/voice                  --> Voice Relay (Sarvam STT + streaming TTS)

External MCP Clients (Claude Desktop, Cursor, custom agents)
  +-- POST /mcp (Streamable HTTP)     --> McpServer (11 Zod-validated tools) --> OrderingService

Persistence
  +-- PostgreSQL (DATABASE_URL) / PGlite (:memory: in tests & evals)
```

## Core Layers

### 1. Catalog & Filtering (`src/catalog.ts`, `src/search-policy.ts`)
- Loads restaurants and dishes from `data/restaurants.json` and `data/dishes.json` into indexed in-memory maps (`restaurantsById`, `dishesById`, `dishesByRestaurant`, `dishGroups`).
- Enforces dietary rules (`veg`, `jain`, `eggetarian`, `nonveg`), allergen blocking, open-restaurant checks, city matching, price/spice/rating/ETA filters, and Haversine travel-time estimation (`5 + 3 min/km`, or `20 min` fallback, plus max dish prep time).
- Strips untrusted free-text restaurant `description` fields via `toPublicRestaurant()` before returning search or menu data to any client or agent.

### 2. Commerce Engine & Data Model (`src/commerce.ts`, `src/db.ts`)
- PostgreSQL-backed via `pg.Pool` (`src/db.ts`), with an in-memory `@electric-sql/pglite` adapter for fast, isolated unit/integration tests and eval runs.
- Tables (auto-initialized on startup):
  - `users`: salted `scrypt` password hashes (`timingSafeEqual`), SHA-256 hashed bearer tokens (rotated on login), and JSON profile (`city`, `diet`, `allergens`, `budget`, optional `lat`/`lng`).
  - `cart`: per-user `(user_id, dish_id, qty)` rows enforcing the single-restaurant cart rule and quantity bounds (`0..20`).
  - `previews`: immutable 5-minute checkout snapshots (`stage`, `used`, `expires`, exact serialized `cart`) invalidated whenever the cart or profile changes.
  - `orders`: committed order records with deterministic 5-stage lifecycle (`PLACED` -> `ACCEPTED` -> `PREPARING` -> `OUT_FOR_DELIVERY` -> `DELIVERED`, 20 seconds per stage) and cancellation allowed only during `PLACED` or `ACCEPTED`.
  - `group_orders` & `group_members`: 24-hour shared-cart invite tokens and participant memberships (`src/group/group.ts`).
- Checkout (`CommerceService.place`) runs inside a PostgreSQL transaction with `SELECT ... FOR UPDATE` on the preview row, enforcing sequential approval stages:
  1. Over-budget cart: first `approve` records the budget exception only (`stage = 1`).
  2. Order confirmation: next `approve` confirms the order (or advances to `stage = 2` if total > INR 2,000).
  3. High-value confirmation (> INR 2,000): requires a separate `approve again` call before inserting the order and clearing the cart.

### 3. Agent & Guardrail Architecture (`src/agent/`)
- **Provider-agnostic agent loop (`src/agent/agent.ts`)**: Talks to any OpenAI-compatible streaming Chat Completions endpoint (such as ChatGPT / OpenAI, Gemini, or compatible agent backends) configured via `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL`.
- **Tool allowlist**: Only read/cart/preview tools (`suggest_by_time`, `suggest_by_weather`, `get_usual_orders`, `search_restaurants`, `get_menu`, `add_to_cart`, `view_cart`, `preview_order`, `get_current_order`) are exposed to the agent. `place_order`, `track_order`, and `cancel_order` are never callable by the LLM.
- **Preview isolation (`src/agent/conversation.ts`)**: `preview_id` is redacted from tool outputs sent to the model. Order placement only occurs when the customer explicitly sends an approval turn (`yes` / `haan`) or clicks the UI approval control.
- **Safety filters (`src/agent/safe-text.ts`)**:
  - `buildModelProfile`: sanitizes profile fields in system context to recognized catalog values.
  - `findRequestedAllergen`: deterministically refuses requests naming a dish whose every dataset variant lists one of the customer's saved allergens before contacting the model.
  - `AllergenTextStream`: streaming output guard that qualifies unsupported allergen-free claims and discourages relaxing saved dietary/allergen filters.
- **Session isolation (`src/agent/session.ts`)**: Per-user conversation memory scoped to a page `X-Chat-Id` with a 15-minute sliding idle expiry. Checkout clears conversational memory while retaining `lastOrderId` for natural status follow-ups.

### 4. MCP Server & Concurrency (`src/http/server.ts`, `src/http/http-guards.ts`, `src/tools.ts`)
- Stateless Streamable HTTP MCP server at `POST /mcp` authenticated with the same `Authorization: Bearer <token>` middleware as REST.
- All 11 commerce tools share a single Zod schema registry (`src/tools.ts`) across REST (`POST /api/tools/:name`), MCP, and the chat agent.
- `OrderLockCoordinator` serializes concurrent chat/cart/tool mutations per user (or per shared group host), returning HTTP `409` on overlap so cart state cannot drift mid-turn.

### 5. Bonus Features
- **G2 - Preference Memory from Past Orders (`src/preferences.ts`)**:
  - `deriveOrderPreferences()` analyzes up to 50 recent non-cancelled orders to compute favorite cuisines, typical spend, preferred spice level, favorite dishes, and per-restaurant "usual" orders (most frequent item combination, tie-broken by recency).
  - Re-checks every dish against the customer's *current* city, open status, diet, and allergens, and matches possessive/partial restaurant names (e.g., `"Meghana's"` -> `"Meghana Foods"`).
  - Exposed via the read-only `get_usual_orders` agent/MCP tool (without order IDs), `GET /api/preferences` (powering a personalized `"Your usual from <Restaurant>?"` welcome chip), and direct `"my usual"` / `"order my usual from <restaurant>"` commands (`src/agent/order-requests.ts`) that build a fresh preview for explicit approval.
- **G3 - Live Order Tracking via SSE (`src/http/order-stream.ts`)**:
  - `CommerceService` emits lightweight `placed` / `cancelled` lifecycle events via `onOrderChange()`.
  - `OrderStreamManager` serves `GET /api/orders/stream` (authenticated SSE, optional `?order_id=<id>`), pushing real-time `order_status` events across all 5 stages and immediate cancellation updates, with 25-second heartbeats and automatic timer cleanup on disconnect/shutdown.
  - The frontend (`public/app.js`, `public/order.js`) subscribes via authenticated `fetch` SSE with reconnect backoff, updating the 5-step progress tracker on the order card in place and pushing deduplicated live status updates into the chat log.
- **Group Orders (`src/group/`)**: `ParticipantOrderingService` wraps `OrderingService` without proxy indirection so participants can search/add to the host's shared cart under both users' dietary restrictions while checkout remains host-only.
- **Time & Weather Suggestions (`src/suggestions.ts`)**: India local-time meal suggestions and Open-Meteo city-centre weather suggestions with automatic fallback.
- **Continuous Voice Call (`src/voice/`, `public/voice.js`)**: WebSocket relay (`/ws/voice`) bridging live browser audio to Sarvam STT (with Roman-script transliteration) and streaming TTS with barge-in interruption.
