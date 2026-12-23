# Twiggy Genie

A full-stack TypeScript food-ordering application combining a streaming conversational agent (compatible with ChatGPT, Gemini, and other OpenAI-compatible agent endpoints), an authenticated REST + MCP commerce backend, voice ordering, shared group carts, preference memory (G2), and live SSE order tracking (G3).

- **Live app:** https://twiggy-genie-local.onrender.com/
- **API base URL:** https://twiggy-genie-local.onrender.com/api
- **MCP endpoint:** https://twiggy-genie-local.onrender.com/mcp (Streamable HTTP, `Authorization: Bearer <token>`)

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

1. **Get your Bearer token** by registering a new account (`POST /api/register`) or signing in to an existing / demo account (`POST /api/login`):

```bash
# Sign in (or use POST /api/register to create a new account)
curl -X POST https://twiggy-genie-local.onrender.com/api/login \
  -H "Content-Type: application/json" \
  -d '{"email":"veg-demo@twiggy.test","password":"TwiggyDemo123!"}'
# Response: {"token":"<YOUR_TOKEN>","profile":{...}}
```

PowerShell equivalent:

```powershell
$res = Invoke-RestMethod -Method Post -Uri https://twiggy-genie-local.onrender.com/api/login `
  -ContentType "application/json" `
  -Body '{"email":"veg-demo@twiggy.test","password":"TwiggyDemo123!"}'
$res.token
```

*(Logging in rotates the token; any previous token for that account is invalidated. Use the returned token in `Authorization: Bearer <YOUR_TOKEN>` on every REST and `/mcp` request.)*

2. **Point any Streamable HTTP MCP client** (Claude Desktop, Cursor, or MCP Inspector) to `/mcp`:

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "https://twiggy-genie-local.onrender.com/mcp",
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
npx @modelcontextprotocol/inspector --cli https://twiggy-genie-local.onrender.com/mcp \
  --transport http --header "Authorization: Bearer <YOUR_TOKEN>" --method tools/list
```

### Seeded Test / Demo Accounts

Three test accounts with historical delivered orders are seeded idempotently on server startup so you can test dietary/allergen filters, MCP auth, and **G2 preference memory ("your usual")** immediately:

| Email | Password | Profile | Seeded Usual Order |
| --- | --- | --- | --- |
| `veg-demo@twiggy.test` | `TwiggyDemo123!` | Veg, peanut allergy, budget INR 400, Bengaluru | 1 x Fruit Custard (Large) (INR 223, `D1960`) from Spice Kitchen 79 |
| `jain-demo@twiggy.test` | `TwiggyDemo123!` | Jain, no allergies, budget INR 500, Mumbai | 1 x Idli Sambar (INR 272, `D0030`) from Dosa Express 2 |
| `nonveg-demo@twiggy.test` | `TwiggyDemo123!` | Non-veg, no allergies, budget INR 500, Bengaluru | 1 x Chettinad Chicken (INR 286, `D0002`) from Chaat Hub 1 |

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

- **Automated test suite**: **101 / 101 tests passing** (`npm run check`, `npm run build`, and `npm test` all green).
- **Live agent evaluation (`npm run eval`)**: Evaluates all 40 multi-turn intents from `data/intents.json` end to end against a live agent endpoint, recording heuristic `pass` / `fail` / `needs_review` outcomes, detected guardrail violations, tool calls, p50 latency, and token usage in `eval/results/eval-results.json`. See [eval/review-19.md](eval/review-19.md) for the manual audit of `needs_review` cases.

### Latest 40-Intent Live Evaluation Summary

| Metric | Value |
| --- | --- |
| Intents completed | **40 / 40** (0 failures) |
| Detected guardrail violations | **0** |
| Average tool calls per intent | 1.15 |
| p50 latency (full multi-turn incl. confirmations) | 3,531 ms |
| Estimated cost (40 intents) | **$0.0901** (~$0.0023 / intent) |

---

## AI Usage Log

AI tools were used extensively throughout the development of Twiggy Genie, primarily as planning assistants, coding agents, and debugging partners.

### Models Used

- **GPT-6.1 Terra:** The primary model used for implementation. It handled most of the code generation, feature development, refactoring, and debugging through an agent-assisted workflow.
- **GPT-6.1 Astra and Neon:** Used primarily during planning, architectural discussions, evaluating different approaches, breaking down requirements, and refining implementation strategies.

### How AI Was Used

**Planning and Architecture**

I worked with AI to develop the planning documents for the project. This included defining the system architecture, breaking the requirements into individual components, deciding implementation order, and establishing the responsibilities and interfaces of different modules.
The plan files served as the reference for subsequent implementation, and I used them to guide the coding agents throughout development.

** Code Generation and Implementation **

AI coding agents were responsible for implementing most of the application. This included:

Most implementation code was generated through iterative instructions to the coding agents rather than manually written line by line.

** Debugging and Iterative Development **

My involvement was particularly important when the coding agent encountered errors or started relying on previous conversation context that was no longer relevant. In some instances, this caused it to deviate from the intended implementation sequence or repeat earlier decisions. I intervened by correcting the context, clarifying requirements, redirecting the agent to the relevant planning documents, and ensuring that implementation continued in the intended order.

### My Contribution

My role was primarily focused on project direction, planning, technical decision-making, and supervising AI-assisted implementation.

I defined the overall requirements and functionality, authored the planning documents with AI assistance, selected and refined architectural approaches, guided the implementation process, reviewed generated solutions, and intervened when the agent produced incorrect or inconsistent results.

AI generated the majority of the implementation, but the development process remained iterative and directed rather than being a single autonomous generation. I was responsible for deciding what needed to be built, how the components should fit together, identifying deviations from the intended design, and directing subsequent changes.

**Overall, Twiggy Genie was developed using an AI-assisted, agent-driven development workflow, with human-led planning, supervision, and iterative problem-solving.**


## Deployment

Includes a multi-stage [Dockerfile](Dockerfile) and [render.yaml](render.yaml) blueprint for deploying the web UI (`/`), REST API (`/api`), live SSE stream (`/api/orders/stream`), and MCP endpoint (`/mcp`) on Render with PostgreSQL (e.g., Neon).
