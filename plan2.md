# Twiggy Genie voice integration with Sarvam

Add optional voice input and spoken replies to `genie-local`. Keep the existing Nebius / DeepSeek agent, chat history, MCP tools, and server-side order approvals. Use the Sarvam JavaScript SDK from the TypeScript backend. No live multimodal model or separate Python service is needed.

## First release

The customer taps the mic, speaks, and taps Stop. Genie puts the transcript in the message box for review. The customer can edit, send, or discard it. When spoken replies are enabled, Genie reads the assistant's response aloud while the text remains visible.

The supplied `transcribe` example takes a completed recording. The supplied `convertStream` example takes a complete text input and streams audio back. Start with these two calls. Live partial transcripts, automatic silence detection, and hands-free interruption can follow after the first release is measured.

## 1. Verify the SDK and configure the server

- From `genie-local`, install `sarvamai` and commit the package manifest and lockfile. Check the installed SDK types and run a short smoke test with the supplied settings before building the UI.
- Add a blank `SARVAM_API_KEY=` to `.env.example`. Read the real value from the server environment or ignored `.env`. Initialize `SarvamAIClient` with `apiSubscriptionKey` only when configured. Missing credentials must leave text chat working.
- Put the SDK behind a small adapter in `src/sarvam.ts` so tests can substitute a fake client. Keep model and voice settings server-side.

| Setting | Speech to text | Text to speech |
| --- | --- | --- |
| SDK call | `speechToText.transcribe` | `textToSpeech.convertStream` |
| Model | `saaras:v4` | `bulbul:v4-flash` |
| Language | `language_code: "unknown"` | `target_language_code: "hi-IN"` |
| Sample rate | `sample_rate: 16000` | `speech_sample_rate: 24000` |
| Other options | `mode: "transcribe"` | `speaker: "shubh_enhi_ads"`, `pace: 1` |

Confirm the SDK accepts an in-memory WAV upload and verify the returned audio codec and content type. The example saves an MP3. Check the bytes before choosing the browser playback path. Test Hindi, English, and Hinglish with the supplied voice. If English needs a different voice or language, verify a supported combination before adding it. Keep the original chat text unchanged.

## 2. Add authenticated speech routes

Register both routes after `app.use('/api', auth)` in `src/server.ts`. Use the existing bearer token. Neither route may call commerce tools or submit chat messages.

| Route | Request | Response |
| --- | --- | --- |
| `POST /api/voice/transcribe` | Raw `audio/wav` body | JSON containing `transcript` |
| `POST /api/voice/speak` | JSON containing `text` | Audio stream with the verified media type |

- Use route-specific raw body parsing for WAV. Start with a 30-second recording limit and a 1 MiB upload cap. Validate the WAV header, channel count, sample format, sample rate, and actual data length before forwarding.
- Reject empty text and oversized synthesis requests. Choose a chunk limit within the verified provider limit. Bound concurrent requests per user and time out stalled calls.
- Pipe synthesis output to the HTTP response instead of writing `speech.mp3`. Set `Cache-Control: no-store`. On disconnect, stop consuming the stream and cancel upstream work where supported.
- Return clear errors for invalid input, unavailable credentials, rate limits, and timeouts. If an audio stream fails after headers are sent, end playback and keep the text visible. Never retry a chat turn to recover from speech failure.
- Explain that recordings and text selected for playback go to Sarvam. Keep recordings in memory and exclude audio, transcript contents, and keys from application logs.

## 3. Connect the microphone to chat

Add accessible mic, Stop, Discard, and spoken-reply controls in `public/index.html` and `public/style.css`. Use `type="button"` for voice controls and explicitly select the Send button in `public/app.js`. Put recording and playback logic in `public/voice.js`.

1. Request microphone permission only after a tap. Stop ongoing playback before recording. Show elapsed time and a visible recording indicator.
2. Capture mono audio with Web Audio, resample to 16 kHz, and encode 16-bit PCM WAV. Verify the actual sample rate. Renaming a browser WebM recording to WAV will fail.
3. On Stop, release the microphone and upload once. On Discard or logout, release the microphone without uploading. Ignore stale responses after cancellation.
4. Put the result in `#message` without overwriting an existing draft. Keep the existing 4,000-character chat limit and let the customer correct names, quantities, and prices.
5. Only an explicit Send submits the text through the existing `POST /api/chat` flow. Never auto-submit a recognized “yes”. Preserve typed confirmations, the review buttons, preview expiry, and the separate second approval above ₹2,000.

## 4. Speak the assistant's reply

- Default spoken replies to off. Start with one short reply after the chat stream emits `done`. Split longer replies at sentence boundaries and play chunks in order.
- Use only customer-visible `text` events. Exclude tool arguments, tool results, reasoning, notices, and errors. Clear pending speech on a failed turn. Keep the server's order review visible and avoid reading duplicate confirmation text.
- Fetch audio with the bearer token. For the first version, play each completed audio blob through one audio element and release its object URL afterward. If autoplay is blocked, show a Play button.
- Stop speaking, starting a recording, sending a new turn, and logging out must abort pending playback requests and clear the audio queue. Stopping audio must leave the chat and cart intact.
- Once reliable, reduce delay by buffering complete sentences from streamed text and requesting audio before `done`. Keep incomplete sentences across chunks, handle prices such as ₹249.50, and flush the last fragment once. Measure time to first audible speech before and after this change.

## 5. Verify before release

Run `npm run check` and `npm test` in `genie-local`. Run the server-dependent tests with `TEST_SERVER` pointing to an isolated local instance. Use mocked Sarvam calls for automated tests and reserve live calls for an opt-in smoke test.

| Scenario | Expected result |
| --- | --- |
| Missing key, denied mic, or unavailable audio device | Text chat and cart still work |
| Unauthorized request, malformed WAV, or oversized upload | Rejected before calling Sarvam |
| “दो पनीर रोल”, “two paneer rolls”, “do paneer rolls under 300 rupees” | Inspect transcript accuracy, quantities, and pronunciation in all three cases |
| Wrong quantity or a recognized “yes” during preview | Editable draft only. No tool runs until Send |
| Order above ₹2,000 | First approval requests another confirmation. Only the second places the order |
| Tool events mixed with text | Only the assistant's visible reply is spoken, once and in order |
| Playback stopped, network failure, or logout | No stale audio, duplicate order, or active mic |

Record transcription latency, time from Send to first audible reply, and recognition errors on dish names and amounts. Use those results to decide whether sentence-level playback or streaming recognition should come next.
