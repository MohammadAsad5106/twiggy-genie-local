import { isPlainObject } from '../http/errors.js';

const SPEECH_LIMIT = 1_000;
const MAX_AUDIO_FRAME = 8_192;
const AUTH_TIMEOUT_MS = 5_000;
const BEGIN_TIMEOUT_MS = 10_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const TTS_SAMPLE_RATE = 24_000;

const STT_KEYTERMS = [
  'paneer',
  'biryani',
  'roti',
  'naan',
  'tikka',
  'masala',
  'dosa',
  'samosa',
  'rupees',
];

export type WorkerVoiceOptions = {
  sarvamApiKey?: string;
  userForToken: (token: string) => Promise<string>;
};

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function openSarvamWebSocket(
  url: string,
  headers: Record<string, string>,
): Promise<WebSocket> {
  const res = await fetch(url, {
    headers: {
      Upgrade: 'websocket',
      ...headers,
    },
  });
  const ws = res.webSocket;
  if (!ws) {
    throw new Error(`Sarvam WebSocket upgrade failed (${res.status})`);
  }
  ws.accept();
  return ws;
}

/**
 * Handle Cloudflare Workers WebSocket upgrades for /api/voice/realtime and
 * /api/voice/tts using WebSocketPair and outbound fetch WebSocket upgrades.
 */
export function handleWorkerVoice(
  pathname: '/api/voice/realtime' | '/api/voice/tts',
  options: WorkerVoiceOptions,
  activeRecording: Set<string>,
  activeSpeaking: Set<string>,
): Response {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();

  const isTts = pathname === '/api/voice/tts';
  const activeSet = isTts ? activeSpeaking : activeRecording;
  const busyMessage = isTts
    ? 'Speech playback is already in progress'
    : 'A recording is already in progress';
  const invalidMessage = isTts ? 'Invalid speech message' : 'Authentication required';

  let closed = false;
  let uid: string | null = null;
  let upstream: WebSocket | null = null;
  let ready = false;
  let ended = false;
  let begun = false;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let beginTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (payload: object) => {
    if (!closed && server.readyState === WebSocket.OPEN) {
      server.send(JSON.stringify(payload));
    }
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    clearTimeout(authTimer);
    clearTimeout(beginTimer);
    clearInterval(keepAlive);
    if (upstream) {
      try {
        upstream.close();
      } catch {
        // Ignore close errors.
      }
      upstream = null;
    }
    if (uid) {
      activeSet.delete(uid);
      uid = null;
    }
  };

  const fail = (message: string) => {
    send({ event: 'error', message });
    try {
      server.close();
    } catch {
      // Ignore close errors.
    }
    finish();
  };

  const authTimer = setTimeout(() => fail('Authentication required'), AUTH_TIMEOUT_MS);

  const connectTts = async (apiKey: string) => {
    try {
      const ws = await openSarvamWebSocket(
        'https://api.sarvam.ai/text-to-speech/ws?model=bulbul%3Av4-flash&send_completion_event=true',
        { 'Api-Subscription-Key': apiKey },
      );
      if (closed) {
        ws.close();
        return;
      }
      upstream = ws;
      ws.addEventListener('message', event => {
        const msg = parseJsonObject(event.data);
        if (!msg) return;
        const type = msg.type;
        const data = isPlainObject(msg.data) ? msg.data : null;
        if (type === 'audio' && typeof data?.audio === 'string') {
          send({ event: 'audio', audio: data.audio });
        } else if (type === 'event') {
          send({ event: 'flushed' });
        } else if (type === 'error') {
          fail('Speech synthesis is unavailable');
        }
      });
      ws.addEventListener('error', () => fail('Speech synthesis is unavailable'));
      ws.addEventListener('close', () => {
        if (!closed) fail('Speech connection closed');
      });

      ws.send(
        JSON.stringify({
          type: 'config',
          data: {
            language_code: 'hi-IN',
            speaker: 'shubh_enhi_ads',
            speech_sample_rate: TTS_SAMPLE_RATE,
            output_audio_codec: 'wav',
          },
        }),
      );

      keepAlive = setInterval(() => {
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          fail('Speech connection closed');
        }
      }, KEEPALIVE_INTERVAL_MS);

      ready = true;
      send({ event: 'ready' });
    } catch {
      if (!closed) fail('Speech synthesis is unavailable');
    }
  };

  const connectStt = async (apiKey: string) => {
    try {
      const params = new URLSearchParams({
        language_code: 'auto',
        model: 'saaras:v4',
        mode: 'translit',
        keyterms: JSON.stringify(STT_KEYTERMS),
        stream_type: 'balanced',
        encoding: 'linear16',
        sample_rate: '16000',
        silence_duration_ms: '600',
      });
      const ws = await openSarvamWebSocket(
        `https://api.sarvam.ai/speech-to-text-realtime/ws?${params.toString()}`,
        { 'Api-Subscription-Key': apiKey },
      );
      if (closed) {
        ws.close();
        return;
      }
      upstream = ws;
      beginTimer = setTimeout(() => fail('Voice recognition session did not start'), BEGIN_TIMEOUT_MS);

      ws.addEventListener('message', event => {
        const msg = parseJsonObject(event.data);
        if (!msg) return;
        const kind = msg.event;
        if (kind === 'session.begin') {
          begun = true;
          if (!ready && !closed) {
            ready = true;
            clearTimeout(beginTimer);
            send({ event: 'ready' });
          }
          return;
        }
        if (kind === 'transcript.partial' || kind === 'transcript.final') {
          send({ event: kind, text: msg.text, utterance_idx: msg.utterance_idx });
          return;
        }
        if (kind === 'vad.speech_start' || kind === 'vad.speech_end') {
          send({ event: kind, utterance_idx: msg.utterance_idx });
          return;
        }
        if (kind === 'session.end') {
          send({ event: 'done' });
          server.close();
          finish();
          return;
        }
        if (kind === 'error') {
          if (msg.is_fatal) {
            fail(
              msg.status_code === 429
                ? 'Voice provider rate limit reached'
                : 'Voice recognition is unavailable',
            );
          } else {
            send({ event: 'warning', message: 'Voice recognition encountered a temporary error' });
          }
        }
      });
      ws.addEventListener('error', () => fail('Voice recognition is unavailable'));
      ws.addEventListener('close', () => {
        if (!closed) fail('Voice recognition connection closed');
      });
      if (begun && !ready && !closed) {
        ready = true;
        clearTimeout(beginTimer);
        send({ event: 'ready' });
      }
    } catch {
      if (!closed) fail('Voice recognition is unavailable');
    }
  };

  server.addEventListener('close', finish);
  server.addEventListener('error', finish);
  server.addEventListener('message', async event => {
    if (closed) return;
    if (!uid) {
      const payload = parseJsonObject(event.data);
      if (!payload || typeof payload.token !== 'string') {
        fail(invalidMessage);
        return;
      }
      let resolved = '';
      try {
        resolved = await options.userForToken(payload.token);
      } catch {
        resolved = '';
      }
      if (!resolved) {
        fail('Authentication required');
        return;
      }
      if (!options.sarvamApiKey) {
        fail('Voice is unavailable: not configured');
        return;
      }
      if (activeSet.has(resolved)) {
        fail(busyMessage);
        return;
      }
      clearTimeout(authTimer);
      uid = resolved;
      activeSet.add(resolved);
      if (isTts) {
        await connectTts(options.sarvamApiKey);
      } else {
        await connectStt(options.sarvamApiKey);
      }
      return;
    }

    if (isTts) {
      const message = parseJsonObject(event.data);
      if (!message) {
        fail('Invalid speech message');
        return;
      }
      if (!ready || !upstream) {
        fail('Speech session is not ready');
        return;
      }
      const validText =
        message.event === 'text' &&
        typeof message.text === 'string' &&
        message.text.trim().length > 0 &&
        message.text.length <= SPEECH_LIMIT;
      if (validText) {
        upstream.send(JSON.stringify({ type: 'text', data: { text: message.text } }));
        upstream.send(JSON.stringify({ type: 'flush' }));
      } else if (message.event === 'ping') {
        upstream.send(JSON.stringify({ type: 'ping' }));
      } else {
        fail('Invalid speech message');
      }
      return;
    }

    if (!ready || ended || !upstream) {
      fail('Voice session is not ready');
      return;
    }
    if (event.data instanceof ArrayBuffer) {
      if (
        event.data.byteLength === 0 ||
        event.data.byteLength % 2 !== 0 ||
        event.data.byteLength > MAX_AUDIO_FRAME
      ) {
        fail('Recording contains invalid audio');
        return;
      }
      try {
        upstream.send(
          JSON.stringify({ event: 'audio_input', audio: arrayBufferToBase64(event.data) }),
        );
      } catch {
        fail('Voice recognition is unavailable');
      }
      return;
    }
    const message = parseJsonObject(event.data);
    if (!message || message.event !== 'end') {
      fail('Invalid voice message');
      return;
    }
    ended = true;
    try {
      upstream.send(JSON.stringify({ event: 'end' }));
    } catch {
      fail('Voice recognition is unavailable');
    }
  });

  return new Response(null, { status: 101, webSocket: client });
}
