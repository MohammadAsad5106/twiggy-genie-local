import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../../src/errors.js';
import { TTS_CONFIG, sarvamVoiceEndpoints } from '../../src/voice/sarvam-protocol.js';

/**
 * `handleWorkerVoice` only speaks the Workers WebSocket/Response dialect, so this
 * suite installs a minimal fake of `WebSocketPair`, `Response` and `fetch` that
 * records what the adapter sends to the browser and to Sarvam.
 *
 * The module is imported through a computed specifier on purpose: the Node
 * project does not compile `src/worker/**` (that is `npm run worker:check`), but
 * the code still runs here against the fake Workers runtime.
 */
const VOICE_MODULE_URL = new URL(['..', '..', 'src', 'worker', 'voice.js'].join('/'), import.meta.url).href;

type WorkerVoiceOptions = {
  sarvamApiKey?: string;
  sarvamApiBase?: string;
  userForToken: (token: string) => Promise<string>;
};

type WorkerVoiceModule = {
  handleWorkerVoice(
    pathname: '/api/voice/realtime' | '/api/voice/tts',
    options: WorkerVoiceOptions,
    activeRecording: Set<string>,
    activeSpeaking: Set<string>,
  ): Response;
};

let workerVoice: Promise<WorkerVoiceModule> | null = null;

function loadWorkerVoice(): Promise<WorkerVoiceModule> {
  workerVoice ??= import(VOICE_MODULE_URL) as Promise<WorkerVoiceModule>;
  return workerVoice;
}

type SocketListener = (event: { data?: unknown }) => void;

class FakeWorkerSocket {
  static instances: FakeWorkerSocket[] = [];
  static OPEN = 1;
  readyState = 1;
  accepted = false;
  sent: string[] = [];
  private readonly listeners = new Map<string, SocketListener[]>();

  constructor() {
    FakeWorkerSocket.instances.push(this);
  }

  accept(): void {
    this.accepted = true;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  addEventListener(type: string, handler: SocketListener): void {
    const handlers = this.listeners.get(type) ?? [];
    handlers.push(handler);
    this.listeners.set(type, handlers);
  }

  emit(type: string, event: { data?: unknown } = {}): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  frames(): Array<Record<string, unknown>> {
    return this.sent.map(frame => JSON.parse(frame) as Record<string, unknown>);
  }
}

class FakeWebSocketPair {
  0 = new FakeWorkerSocket();
  1 = new FakeWorkerSocket();
}

class FakeResponse {
  readonly status: number;
  readonly webSocket: FakeWorkerSocket | undefined;

  constructor(readonly body: unknown, init: { status?: number; webSocket?: FakeWorkerSocket } = {}) {
    this.status = init.status ?? 200;
    this.webSocket = init.webSocket;
  }
}

function tick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

type VoiceCall = { url: string; headers: Record<string, string> | undefined };

/** Install the fake Workers runtime and return the upstream sockets it hands out. */
function installWorkerRuntime(upstream: FakeWorkerSocket[]): { calls: VoiceCall[]; restore: () => void } {
  const calls: VoiceCall[] = [];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ['WebSocketPair', 'Response', 'fetch']) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  Object.defineProperty(globalThis, 'WebSocketPair', { configurable: true, value: FakeWebSocketPair });
  Object.defineProperty(globalThis, 'Response', { configurable: true, value: FakeResponse });
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    value: (url: string, init: { headers?: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      const webSocket = upstream.shift();
      if (!webSocket) throw new Error('unexpected outbound WebSocket upgrade');
      return Promise.resolve({ status: 101, webSocket });
    },
  });
  return {
    calls,
    restore: () => {
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

type VoiceResponse = { status: number; webSocket: FakeWorkerSocket };

/** `handleWorkerVoice` answers with a 101 upgrade whose socket drives the session. */
function upgradeStatus(response: Response): number {
  return (response as unknown as VoiceResponse).status;
}

/**
 * The adapter drives the pair's server socket: frames it sends are what the
 * browser receives, and frames emitted on it are what the browser sent.
 */
function sessionSocket(): FakeWorkerSocket {
  const socket = FakeWorkerSocket.instances.at(-1);
  if (!socket) throw new Error('missing server socket');
  return socket;
}

const RECORDING = 'user-1';

test('worker realtime voice authenticates, forwards PCM and ends on request', async () => {
  const upstreamSocket = new FakeWorkerSocket();
  const runtime = installWorkerRuntime([upstreamSocket]);
  FakeWorkerSocket.instances = [];
  const recording = new Set<string>();
  const speaking = new Set<string>();
  try {
    const { handleWorkerVoice } = await loadWorkerVoice();
    const response = handleWorkerVoice(
      '/api/voice/realtime',
      { sarvamApiKey: 'sarvam-key', userForToken: async () => RECORDING },
      recording,
      speaking,
    );
    assert.equal(upgradeStatus(response), 101);
    const server = sessionSocket();
    assert.equal(server.accepted, true);

    server.emit('message', { data: JSON.stringify({ token: 'valid' }) });
    await tick();
    assert.equal(runtime.calls.length, 1);
    assert.equal(runtime.calls[0].url, sarvamVoiceEndpoints().sttUrl);
    assert.equal(runtime.calls[0].headers?.['Api-Subscription-Key'], 'sarvam-key');
    assert.deepEqual([...recording], [RECORDING]);

    upstreamSocket.emit('message', { data: JSON.stringify({ event: 'session.begin' }) });
    assert.deepEqual(server.frames(), [{ event: 'ready' }]);

    server.emit('message', { data: new Uint8Array([1, 2, 3, 4]) });
    assert.deepEqual(upstreamSocket.frames(), [
      { event: 'audio_input', audio: Buffer.from([1, 2, 3, 4]).toString('base64') },
    ]);

    server.emit('message', { data: JSON.stringify({ event: 'end' }) });
    assert.deepEqual(upstreamSocket.frames().at(-1), { event: 'end' });

    // Disconnect releases the per-user recording lock.
    server.close();
    assert.deepEqual([...recording], []);
  } finally {
    runtime.restore();
  }
});

test('worker streaming speech sends text frames and forwards provider audio', async () => {
  const upstreamSocket = new FakeWorkerSocket();
  const runtime = installWorkerRuntime([upstreamSocket]);
  FakeWorkerSocket.instances = [];
  try {
    const { handleWorkerVoice } = await loadWorkerVoice();
    const response = handleWorkerVoice(
      '/api/voice/tts',
      { sarvamApiKey: 'sarvam-key', userForToken: async () => RECORDING },
      new Set<string>(),
      new Set<string>(),
    );
    const server = sessionSocket();
    assert.equal(upgradeStatus(response), 101);

    server.emit('message', { data: JSON.stringify({ token: 'valid' }) });
    await tick();
    assert.equal(runtime.calls[0].url, sarvamVoiceEndpoints().ttsUrl);
    assert.deepEqual(upstreamSocket.frames()[0], { type: 'config', data: TTS_CONFIG });
    assert.deepEqual(server.frames(), [{ event: 'ready' }]);

    server.emit('message', { data: JSON.stringify({ event: 'text', text: 'Hello there.' }) });
    assert.deepEqual(upstreamSocket.frames().slice(1), [
      { type: 'text', data: { text: 'Hello there.' } },
      { type: 'flush' },
    ]);

    upstreamSocket.emit('message', { data: JSON.stringify({ type: 'audio', data: { audio: 'AQID' } }) });
    assert.deepEqual(server.frames().at(-1), { event: 'audio', audio: 'AQID' });
  } finally {
    runtime.restore();
  }
});

test('worker voice rejects an unconfigured provider and a busy user without connecting', async () => {
  const runtime = installWorkerRuntime([]);
  FakeWorkerSocket.instances = [];
  try {
    const { handleWorkerVoice } = await loadWorkerVoice();
    const unconfigured = handleWorkerVoice(
      '/api/voice/realtime',
      { userForToken: async () => RECORDING },
      new Set<string>(),
      new Set<string>(),
    );
    const unconfiguredClient = sessionSocket();
    assert.equal(upgradeStatus(unconfigured), 101);
    unconfiguredClient.emit('message', { data: JSON.stringify({ token: 'valid' }) });
    await tick();
    assert.deepEqual(unconfiguredClient.frames(), [
      { event: 'error', message: 'Voice is unavailable: not configured' },
    ]);

    const busy = handleWorkerVoice(
      '/api/voice/tts',
      { sarvamApiKey: 'sarvam-key', userForToken: async () => RECORDING },
      new Set<string>(),
      new Set([RECORDING]),
    );
    const busyClient = sessionSocket();
    assert.equal(upgradeStatus(busy), 101);
    busyClient.emit('message', { data: JSON.stringify({ token: 'valid' }) });
    await tick();
    assert.deepEqual(busyClient.frames(), [
      { event: 'error', message: 'Speech playback is already in progress' },
    ]);

    const rejected = handleWorkerVoice(
      '/api/voice/realtime',
      {
        sarvamApiKey: 'sarvam-key',
        userForToken: async () => {
          throw new HttpError(401, 'Unauthorized');
        },
      },
      new Set<string>(),
      new Set<string>(),
    );
    const rejectedClient = sessionSocket();
    assert.equal(upgradeStatus(rejected), 101);
    rejectedClient.emit('message', { data: JSON.stringify({ token: 'bad' }) });
    await tick();
    assert.deepEqual(rejectedClient.frames(), [{ event: 'error', message: 'Authentication required' }]);

    assert.equal(runtime.calls.length, 0);
  } finally {
    runtime.restore();
  }
});
