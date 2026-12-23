# Twiggy Genie — local simulator

An independently implemented TypeScript ordering simulator inspired by [Neeraj’s Twiggy Genie](https://github.com/MohammadAsad5106/twiggy-genie-neeraj). The supplied dataset is in `data/`; restaurant and dish IDs are unchanged. This project is separate from the existing prototype.

## Chat sessions and past orders

**New chat** clears the conversation and pending approval while keeping the cart, profile and saved orders. The browser and server also expire chat context after 15 minutes without a chat or cart action. Opening a fresh page starts a new conversation. Only one page per account has active context at a time. API clients can send a distinct `X-Chat-Id` for each page or call authenticated `POST /api/chat/reset`.

Completing an order clears model memory. The receipt stays visible until the chat is reset. Use **show my last order**, **show my order history** (up to five orders), **track my order** or **repeat my last order** to request saved information. These commands run on the server without sending receipts to the model. Reordering requires an empty cart, rechecks the current profile and creates a fresh preview for approval.

## Run locally

Requires Node.js 24 and npm. From this directory:

```powershell
npm install
$env:NEBIUS_API_KEY = "your Nebius Token Factory API key"
npm run dev
```

Open http://127.0.0.1:3000 and create an account. Alternatively, put `NEBIUS_API_KEY=your-key` in a `.env` file in this directory. If the server started without a Nebius key in its environment, it can pick up the key from `.env` on the next request. Keep the key private: it stays on the server and is never sent to the browser or model as context. Without a key the commerce API and MCP still work, but chat reports a configuration error. The default model is `deepseek-ai/DeepSeek-V4.1-Flash-1017`; `NEBIUS_MODEL` can override it, and `NEBIUS_BASE_URL` can select the endpoint. Model access, rate limits, and billing depend on your Nebius account. SQLite data is persisted in `genie.sqlite`; set `DB_PATH` to change its path. Only loopback access is supported. No public deployment or multi-user security hardening is provided.

The city selector offers Bengaluru, Mumbai, Delhi, Hyderabad, Pune and Chennai. If you change cities with items in your cart, remove those items before ordering from the new city.

## Group orders and suggestions

Select **Share group order** to create a link valid for 24 hours. This simulator runs on the local computer: another signed-in account can open the link on the same computer and join the shared cart. The host and participant can each ask their own Genie to find and add dishes, or use the cart controls; their cart views refresh approximately every five seconds. The host controls checkout. The participant can leave the group to return to their personal cart. A new link replaces the old one; the host can disable it, and successful checkout closes it. Everyone must use the same city. Additions respect both the guest's and host's dietary restrictions, restaurant availability and the one-restaurant cart rule. Cart changes invalidate pending previews. To prevent changes while Genie is processing a group order, one group chat runs at a time.

Both accounts should see the same short group code next to their cart, with one labeled host and the other participant. Their chat histories are separate; the shared cart is synchronized. Opening your own link keeps you as host. If an invited account already hosts another group, the app asks it to explicitly end its old group before switching; its personal cart is preserved.

Ask Genie for ideas based on the time of day or weather, or choose the corresponding suggestion on the welcome screen. Time uses India local time. Weather suggestions send the approximate centre of the saved city to [Open-Meteo](https://open-meteo.com/); they use time-based options when weather is unavailable. Recommendations are simple menu-based suggestions, not assurances about availability or suitability beyond the saved filters.

## Voice

Set `SARVAM_API_KEY` in the server environment or the project’s `.env` file, then restart. Press the microphone to start a continuous call and grant microphone permission. Sarvam receives live mono audio; final transcripts use Roman-script transliteration and are sent automatically after a pause. Interim partial transcripts may appear in the original script until Sarvam finalizes them. The call stays open for further turns. Spoken replies use Sarvam streaming synthesis. Speak during a reply to stop playback and interrupt the response; press **End call** to stop the microphone. Browser echo cancellation and recognition accuracy depend on the device; headphones can improve interruption detection.

Review an order before speaking a confirmation. A separate “yes” or “haan” can place a simulated order, and high-value orders and budget exceptions still require their separate confirmations. Microphone audio and spoken reply text are sent to Sarvam. The application keeps no recording files.

The browser console reports per-turn milliseconds from speech end to final transcript, first customer-visible response text and first audio chunk. These timings depend on network, provider, browser and tool calls; no latency target is guaranteed.

Create an account or log in through `/api/register` and `/api/login`. Both return a bearer token. Profile fields are `city`, `diet` (`veg`, `jain`, `eggetarian`, or `nonveg`), `allergens` (array), optional `budget`, and optional `lat`/`lng`. The token authenticates REST and the stateless Streamable HTTP endpoint `http://127.0.0.1:3000/mcp`. Use `Authorization: Bearer <token>` on every request. Logging in rotates the token. MCP tools are `search_restaurants`, `get_menu`, `add_to_cart` (quantity 0 removes), `view_cart`, `preview_order`, `place_order`, `track_order`, and `cancel_order`. The generic REST equivalent is `POST /api/tools/<tool>` with JSON arguments. The customer must review a preview and approve it in a separate chat message or with the browser control. The chat model cannot place orders or access the preview ID. Orders above ₹2,000 require a second, separate approval. A different chat message ends the pending yes/no exchange.

A preview expires after five minutes. Its user, exact cart, and current profile rules are checked at placement; cart/profile changes invalidate previews, including changes later reversed. For an over-budget preview, the first `approval: "approve"` approves the budget exception only. A separate `approval: "approve"` then approves the order. For orders over ₹2,000, a further separate call with `approval: "approve again"` is required. MCP clients must obtain each approval from the customer and must not fabricate them. A rejected preview can be invalidated via `POST /api/reject-preview`. Orders are simulated and move through five states every 20 seconds; cancellation is possible while placed or accepted. One restaurant per cart. If a cart exceeds the saved budget, the customer must first approve that budget exception, then separately approve the order; the saved budget remains unchanged. Orders over ₹2,000 still require an additional confirmation. Travel time is five minutes plus three minutes per kilometre using straight-line distance; without both coordinates it is 20 minutes, plus the longest dish preparation time. Allergen labels are dataset metadata and cannot guarantee safety.

## Checks and evaluation

```powershell
npm test
npm run check
npm run eval
```

The evaluation defaults to all 40 supplied intents and calls the live model (set `EVAL_LIMIT` to change the count). It records multi-turn approvals, heuristic pass/fail/needs-review outcomes, detected violations, tool calls, p50 latency, and provider token usage in `eval-results.json`. The heuristic does not establish semantic correctness or complete guardrail coverage; unobserved or subjective checks are marked needs-review rather than silently passed. Set `EVAL_INPUT_USD_PER_MILLION` and `EVAL_OUTPUT_USD_PER_MILLION` for a rough token-based cost estimate; otherwise cost is unknown. Provider billing, caching, tiers and failed calls may differ. Do not compare these results with another project’s score without matching the scoring method.

For a targeted rerun, set `EVAL_IDS` to comma-separated intent IDs. Set `EVAL_OUTPUT` to a separate filename to preserve previous results.

The agent bounds tool steps and displays tool activity. Restaurant descriptions are omitted from search and menu results. Only recognized catalogue city and allergen values, plus the validated diet and budget, are included in model profile context; commerce still checks the full saved profile. The Nebius integration uses streaming, but real model availability and tool-call behavior must be verified with an actual key and quota.

Search supports dish and restaurant keywords, price, ETA, rating, vegetarian and spice filters. Restaurant descriptions are omitted from menu and search results because they are untrusted free text. Other tool and user data must still be treated as untrusted; this does not eliminate prompt injection.

When a customer explicitly names a dish whose dataset variants all list one of their saved allergens, the chat refuses that request before contacting the model. A narrow streaming filter qualifies common unsupported allergen-free claims and suggestions to remove dietary filters. Both checks are conservative aids, not comprehensive semantic or medical safety guarantees; dataset labels cannot establish allergen safety.

The app retries temporary HTTP 429 and 503 responses up to twice, with backoff and a visible notice. It does not retry tool actions or a partially streamed response. It uses the configured Nebius model and does not automatically fall back to Gemini. It requests low reasoning effort to preserve the previous low-latency preference; actual support and interpretation depend on Nebius and the selected model.
