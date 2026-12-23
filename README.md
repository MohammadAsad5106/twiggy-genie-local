# Twiggy Genie

A local food ordering simulator with TypeScript, SQLite, streaming chat, Sarvam voice, shared carts and eight authenticated MCP tools. All orders are simulated.

## Quick start

Use Node.js 24 and npm.

```sh
cd genie-local
npm ci
```

Copy `.env.example` to `.env` inside `genie-local`. Set `NEBIUS_API_KEY` for chat and `SARVAM_API_KEY` for optional voice. Keep that file private.

Run `npm run dev` and open http://127.0.0.1:3000. See the [app guide](genie-local/README.md) for setup, tools, group orders and evaluations.

Run `npm run check` and `npm test` from `genie-local`. To include server integration tests, point `TEST_SERVER` at a separate local test instance with an in-memory database.
