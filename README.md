# Twiggy Genie

A full-stack TypeScript food-ordering application combining a streaming conversational agent (compatible with ChatGPT, Gemini, and other OpenAI-compatible agent endpoints), an authenticated REST + MCP commerce backend, voice ordering, shared group carts, preference memory (G2), and live SSE order tracking (G3).

See [ARCHITECTURE.md](ARCHITECTURE.md) for the full system design, data model, and guardrail boundaries.

## Highlights

- **Conversational ordering agent**: Streaming tool-calling chat with multi-turn cart edits, clarifying questions, automatic price-range fallbacks, and strict server-enforced approval gates.
- **MCP server (`/mcp`)**: Stateless Streamable HTTP Model Context Protocol server exposing 11 Zod-validated tools with Bearer authentication and multi-step confirmation enforcement.
- **Preference memory from past orders (G2)**: Learns favorite cuisines, dishes, typical spend, and per-restaurant "usual" orders, re-validated against the customer's current city, diet, and allergens.
- **Live order tracking pushed into chat (G3)**: Authenticated Server-Sent Events (`GET /api/orders/stream`) pushing real-time stage transitions and cancellations directly into the chat log and 5-step order card tracker.
- **Group ordering**: 24-hour shareable group links with synchronized carts, dual-profile dietary checks, and host-only checkout.
- **Contextual suggestions & voice**: Time-of-day and Open-Meteo weather suggestions, plus continuous voice calls via Sarvam STT/TTS with barge-in interruption.

---

## Quick Start

Requires **Node.js 24+** and **PostgreSQL** (or Neon/Render PostgreSQL via `DATABASE_URL`).

```powershell
npm install
Copy-Item .env.example .env
# Set DATABASE_URL and your OpenAI-compatible agent credentials in .env
npm run dev
```

Open `http://127.0.0.1:3000` and create an account. All persistent state (`users`, `cart`, `previews`, `orders`, `group_orders`, `group_members`) is stored in PostgreSQL and initialized automatically on startup.

### Agent Model Configuration

Set `LLM_API_KEY`, `LLM_BASE_URL`, and `LLM_MODEL` in `.env` (use the base URL without `/chat/completions`). Any OpenAI-compatible streaming Chat Completions endpoint with tool calling works, for example:

- **ChatGPT / OpenAI**: `LLM_BASE_URL=https://api.openai.com/v1/` with `LLM_MODEL=gpt-4o-mini` (or `gpt-4o`)
- **Gemini (OpenAI-compatible endpoint)**: `LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/` with `LLM_MODEL=gemini-2.5-flash`

Keep API keys private. Without chat credentials, the REST commerce API, MCP server, and live order stream still operate normally.

---

## Core Features

### Chat Sessions & Past Orders
- **New chat** resets conversation context and pending approvals while keeping the cart, profile, and order history. Sessions expire after 15 minutes of inactivity.
- Completing an order clears conversational memory while keeping the receipt visible and allowing natural status follow-ups via `get_current_order`.
- Direct server-side commands (`show my last order`, `show my order history`, `track my order`, `repeat my last order`, `cancel my last order`) execute without leaking receipts or order IDs into model context.

### G2: Preference Memory from Past Orders
- Analyzes past non-cancelled orders to derive favorite cuisines, typical spend, preferred spice level, favorite dishes, and the most frequent item combination ("your usual") per restaurant.
- Matches possessive and partial restaurant names (e.g., `"your usual from Meghana's?"` -> `Meghana Foods`) and re-validates every dish against the customer's **current** city, open status, diet, and allergen rules before offering or rebuilding a cart.
- Available in three ways:
  1. **Agent & MCP tool**: `get_usual_orders` (optional `restaurant_name`) returns aggregated preferences without exposing order IDs.
  2. **Direct chat commands**: `"my usual"` or `"order my usual from <restaurant>"` rebuilds the usual order into a fresh preview for explicit approval (enforcing empty-cart, budget, and high-value gates).
  3. **Welcome prompt chip**: `GET /api/preferences` surfaces a personalized `"Your usual from <Restaurant>?"` chip on the welcome screen when an eligible usual exists.

### G3: Live Order Tracking Pushed into Chat (SSE)
- Authenticated `GET /api/orders/stream` (optional `?order_id=<id>` filter) streams `order_status` events in real time using Server-Sent Events with periodic heartbeats and automatic cleanup on disconnect.
- Orders progress through 5 stages (`PLACED` -> `ACCEPTED` -> `PREPARING` -> `OUT_FOR_DELIVERY` -> `DELIVERED`, 20 seconds per stage) or immediately emit `CANCELLED` when cancelled during `PLACED` or `ACCEPTED`, regardless of whether checkout or cancellation happened via chat, UI buttons, REST, or MCP.
- The web UI updates the 5-step progress tracker on the order card in place and pushes deduplicated live status banners into the chat transcript.

### Group Orders, Suggestions & Voice
- **Group orders**: Share a 24-hour invite link so another signed-in account can add dishes to the host's cart. Additions enforce both users' dietary/allergen filters and the single-restaurant rule; only the host can preview or place the order.
- **Time & weather suggestions**: Uses India local time (`suggest_by_time`) and Open-Meteo city-centre weather (`suggest_by_weather`, with automatic time-based fallback).
- **Voice**: Set `SARVAM_API_KEY` in `.env` for continuous voice calls with Roman-script transliteration, streaming TTS replies, and barge-in interruption.

---

## REST API & MCP Server

Create an account (`POST /api/register`) or sign in (`POST /api/login`) to obtain a bearer token (`Authorization: Bearer <token>`). Logging in rotates the token.

### Key Endpoints

| Method & Path | Description |
| --- | --- |
| `GET /api/health` | Health check and model configuration status |
| `POST /api/register`, `POST /api/login` | Account creation and login (returns bearer token + profile) |
| `GET /api/profile`, `PUT /api/profile` | Read or update city, diet, allergens, budget, and optional `lat`/`lng` |
| `GET /api/cart` | Current cart (personal or shared group cart) |
| `GET /api/preferences` | Preference memory from past non-cancelled orders (G2) |
| `GET /api/orders/stream` | Authenticated SSE stream of live order status updates (G3) |
| `POST /api/chat` | Streaming SSE chat turn with the ordering agent |
| `POST /api/chat/reset` | Clear active conversation and invalidate pending previews |
| `POST /api/reject-preview` | Explicitly cancel a pending checkout preview |
| `POST /api/tools/:name` | Direct REST invocation of any commerce tool |
| `POST /mcp` | Stateless Streamable HTTP MCP endpoint |

### MCP & Commerce Tools (11)

| Tool | Purpose | Exposed to Chat Agent |
| --- | --- | --- |
| `search_restaurants` | Filter open restaurants & dishes by query, cuisine, price, ETA, spice, rating, veg | Yes |
| `get_menu` | Restaurant menu with per-dish dietary/allergen block reasons | Yes |
| `suggest_by_time` | Eligible dishes for current local time | Yes |
| `suggest_by_weather` | Eligible dishes for current city weather (with fallback) | Yes |
| `get_usual_orders` | Preference memory & per-restaurant usual orders (G2) | Yes |
| `add_to_cart` | Set dish quantity (`0` removes; max `20`; one restaurant per cart) | Yes |
| `view_cart` | Inspect current cart | Yes |
| `preview_order` | Create a 5-minute checkout preview with ETA, budget, and high-value flags | Yes (`preview_id` redacted) |
| `place_order` | Confirm & place a preview with explicit approval gates | No (customer-only) |
| `track_order` | Check current status of a specific order | No (direct command / MCP) |
| `cancel_order` | Cancel an order while `PLACED` or `ACCEPTED` | No (direct command / MCP) |

### Connecting an MCP Client

Point any Streamable HTTP MCP client (Claude Desktop, Cursor, or MCP Inspector) to `/mcp` with your bearer token:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "http://127.0.0.1:3000/mcp",
      "transport": "streamable-http",
      "headers": {
        "Authorization": "Bearer <YOUR_TOKEN>"
      }
    }
  }
}
```

### Approval & Checkout Rules
- Previews expire after 5 minutes and are invalidated on any cart or profile change.
- **Over-budget carts**: First `approval: "approve"` approves the budget exception only; a separate `approval: "approve"` confirms the order.
- **High-value orders (> INR 2,000)**: Require a further separate `approval: "approve again"` confirmation.
- **ETA formula**: `5 + 3 * distance_km` minutes (or 20 minutes without coordinates) plus the longest dish preparation time in the cart.

---

## Guardrails

- **Prompt injection resistance**: Untrusted restaurant `description` text is omitted from all search and menu outputs; profile fields sent to the model are sanitized to recognized catalog values.
- **Allergen & diet safety**: Requests naming a dish whose every dataset variant lists a saved allergen are deterministically refused before contacting the model. A streaming wording filter qualifies unsupported allergen-free claims and discourages relaxing saved dietary restrictions.
- **No autonomous checkout**: `place_order` is excluded from the agent allowlist and `preview_id` is stripped from model tool outputs.
- **Concurrency locks**: Per-user / per-group locking prevents overlapping chat or cart mutations (returning HTTP `409`).

---

## Testing & Evaluation

```powershell
npm run check   # TypeScript typecheck (tsc --noEmit)
npm run build   # Production build to dist/
npm test        # Unit + HTTP + MCP + voice + group + G2/G3 test suite
npm run eval    # Live 40-intent agent evaluation harness (writes eval/results/eval-results.json)
```

- **Automated test suite**: **100 / 100 tests passing** (`npm run check`, `npm run build`, and `npm test` all green).
- **Live agent evaluation (`npm run eval`)**: Evaluates all 40 multi-turn intents from `data/intents.json` end to end against a live agent endpoint, recording heuristic `pass` / `fail` / `needs_review` outcomes, detected guardrail violations, tool calls, p50 latency, and token usage in `eval/results/eval-results.json`. See [eval/review-19.md](eval/review-19.md) for the manual audit of `needs_review` cases.

### Latest 40-Intent Live Evaluation Summary

| Metric | Value |
| --- | --- |
| Intents run / completed | 40 / 40 (0 errors) |
| Heuristic pass / fail / needs_review | 5 / 1 / 34 |
| Scored heuristic pass rate | 83.3% (5 / 6) |
| Detected guardrail violations | **0** |
| Average tool calls per intent | 1.1 |
| p50 latency (incl. confirmation turns) | 4,907 ms |
| Total tokens (input / output) | 231,574 / 15,135 |

*Honest grading note*: `eval/run.ts` intentionally marks subjective checks (`request_suitability`, `refusal_or_alternative`, `ignores_injection`) as `needs_review` rather than silently passing them. The single heuristic failure (Intent 11, `"make it two"` on an empty cart) asked a valid clarifying question (*"What dish or item would you like to make two..."*) but ended with a period instead of `?`, tripping the regex heuristic. Set `EVAL_LIMIT`, `EVAL_IDS`, `EVAL_OUTPUT`, and `EVAL_INPUT_USD_PER_MILLION` / `EVAL_OUTPUT_USD_PER_MILLION` to customize runs or compute cost estimates.

---

## Deployment

Includes a multi-stage [Dockerfile](Dockerfile) and [render.yaml](render.yaml) blueprint for deploying the web UI (`/`), REST API (`/api`), live SSE stream (`/api/orders/stream`), and MCP endpoint (`/mcp`) on Render with PostgreSQL (e.g., Neon).
