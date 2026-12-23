# Twiggy Genie

A local food ordering simulator with TypeScript, SQLite, streaming chat, Sarvam voice, shared carts and eight authenticated MCP tools. All orders are simulated.

## Quick start

Use Node.js 24 and npm.

```sh
cd genie-local
npm ci
```

Copy `.env.example` to `.env` inside `genie-local`. Use any OpenAI-compatible API key for chat. Set `LLM_API_KEY`, `LLM_BASE_URL` and `LLM_MODEL` for a Chat Completions endpoint that supports streaming and tool calls. Voice is optional and uses `SARVAM_API_KEY`. Keep that file private.

Run `npm run dev` and open http://127.0.0.1:3000. See the [app guide](genie-local/README.md) for setup, tools, group orders and evaluations.

Run `npm run check` and `npm test` from `genie-local`. To include server integration tests, point `TEST_SERVER` at a separate local test instance with an in-memory database.
