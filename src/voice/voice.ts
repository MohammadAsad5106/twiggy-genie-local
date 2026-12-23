import type { Server } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { isPlainObject } from '../http/errors.js';
import type { Sarvam } from './sarvam.js';

export const SPEECH_LIMIT = 1_000;
// Bound individual frames while allowing the same connection to carry multiple turns.
const MAX_AUDIO_FRAME = 8_192;
const AUTH_TIMEOUT_MS = 5_000;
const BEGIN_TIMEOUT_MS = 10_000;
const KEEPALIVE_INTERVAL_MS = 30_000;
const VOICE_PATHS = new Set(['/api/voice/realtime', '/api/voice/tts']);

export type VoiceOptions = {
  provider: Sarvam | null;
  userForToken: (token: string) => string | Promise<string>;
  allowedOrigin: (host: string, origin?: string) => boolean;
};

type AuthenticatedSession = {
  uid: string;
  provider: Sarvam;
  send: (payload: object) => void;
  fail: (message: string) => void;
  closeSocket: () => void;
  isClosed: () => boolean;
  onCleanup: (fn: () => void) => void;
};

type AuthConfig = {
  activeSet: Set<string>;
  busyMessage: string;
  invalidMessage: string;
  options: VoiceOptions;
};

type SocketHandlers = {
  onAuthenticated: (session: AuthenticatedSession) => Promise<void>;
  onMessage: (data: RawData, binary: boolean, session: AuthenticatedSession) => void;
};

type TtsSocket = Awaited<ReturnType<Sarvam['connectTts']>>;
type SttSocket = Awaited<ReturnType<Sarvam['connectStt']>>;
type TtsState = {
  ready: boolean;
  upstream?: TtsSocket;
  keepAlive?: ReturnType<typeof setInterval>;
  controller: AbortController;
};
type SttState = {
  ended: boolean;
  ready: boolean;
  opened: boolean;
  begun: boolean;
  beginTimer?: ReturnType<typeof setTimeout>;
  upstream?: SttSocket;
  controller: AbortController;
};

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function parseSocketJson(data: RawData): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawDataToBuffer(data).toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function logVoiceError(context: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[voice:${context}] ${detail}\n`);
}

type AuthOutcome = { ok: true; uid: string; provider: Sarvam } | { ok: false; error: string };

async function resolveTokenAuth(data: RawData, binary: boolean, config: AuthConfig): Promise<AuthOutcome> {
  if (binary) return { ok: false, error: config.invalidMessage };
  const payload = parseSocketJson(data);
  if (!payload) return { ok: false, error: config.invalidMessage };
  let uid = '';
  try {
    uid = typeof payload.token === 'string' ? await config.options.userForToken(payload.token) : '';
  } catch {
    uid = '';
  }
  if (!uid) return { ok: false, error: 'Authentication required' };
  if (!config.options.provider) {
    return { ok: false, error: 'Voice is unavailable: Sarvam is not configured' };
  }
  if (config.activeSet.has(uid)) return { ok: false, error: config.busyMessage };
  return { ok: true, uid, provider: config.options.provider };
}

function runCleanups(cleanups: ReadonlyArray<() => void>): void {
  for (const cleanup of cleanups) {
    try {
      cleanup();
    } catch (error) {
      logVoiceError('cleanup', error);
    }
  }
}

function authenticateVoiceSocket(ws: WebSocket, config: AuthConfig, handlers: SocketHandlers): void {
  let activeSession: AuthenticatedSession | null = null;
  let closed = false;
  const cleanups: Array<() => void> = [];

  const send = (payload: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    clearTimeout(authTimer);
    runCleanups(cleanups);
    if (activeSession) {
      config.activeSet.delete(activeSession.uid);
      activeSession = null;
    }
  };

  const fail = (message: string) => {
    send({ event: 'error', message });
    ws.close();
    finish();
  };

  const authTimer = setTimeout(() => fail('Authentication required'), AUTH_TIMEOUT_MS);

  ws.on('close', finish);
  ws.on('error', finish);
  ws.on('message', async (data, binary) => {
    if (activeSession) {
      handlers.onMessage(data, binary, activeSession);
      return;
    }
    const authResult = await resolveTokenAuth(data, binary, config);
    if (!authResult.ok) {
      fail(authResult.error);
      return;
    }
    clearTimeout(authTimer);
    activeSession = {
      uid: authResult.uid,
      provider: authResult.provider,
      send,
      fail,
      closeSocket: () => ws.close(),
      isClosed: () => closed,
      onCleanup: fn => cleanups.push(fn),
    };
    config.activeSet.add(authResult.uid);
    await handlers.onAuthenticated(activeSession);
  });
}

function forwardTtsUpstreamMessage(message: { type: string; data?: { audio?: string } }, session: AuthenticatedSession): void {
  if (message.type === 'audio' && message.data?.audio) {
    session.send({ event: 'audio', audio: message.data.audio });
  } else if (message.type === 'event') {
    session.send({ event: 'flushed' });
  } else if (message.type === 'error') {
    session.fail('Speech synthesis is unavailable');
  }
}

function startTtsKeepAlive(socket: TtsSocket, session: AuthenticatedSession): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    try {
      socket.ping();
    } catch {
      session.fail('Speech connection closed');
    }
  }, KEEPALIVE_INTERVAL_MS);
  timer.unref();
  return timer;
}

async function connectTtsUpstream(state: TtsState, session: AuthenticatedSession): Promise<void> {
  session.onCleanup(() => {
    clearInterval(state.keepAlive);
    state.controller.abort();
    state.upstream?.close();
  });
  try {
    const socket = await session.provider.connectTts(state.controller.signal);
    if (session.isClosed()) {
      socket.close();
      return;
    }
    state.upstream = socket;
    socket.on('message', message => forwardTtsUpstreamMessage(message as { type: string; data?: { audio?: string } }, session));
    socket.on('error', error => {
      logVoiceError('tts', error);
      session.fail('Speech synthesis is unavailable');
    });
    socket.on('close', () => {
      if (!session.isClosed()) session.fail('Speech connection closed');
    });
    state.keepAlive = startTtsKeepAlive(socket, session);
    state.ready = true;
    session.send({ event: 'ready' });
  } catch (error) {
    logVoiceError('tts-connect', error);
    if (!session.isClosed()) session.fail('Speech synthesis is unavailable');
  }
}

function handleTtsClientMessage(state: TtsState, data: RawData, binary: boolean, session: AuthenticatedSession): void {
  if (binary) {
    session.fail('Invalid speech message');
    return;
  }
  const message = parseSocketJson(data);
  if (!message) {
    session.fail('Invalid speech message');
    return;
  }
  if (!state.ready || !state.upstream) {
    session.fail('Speech session is not ready');
    return;
  }
  const validText =
    message.event === 'text' &&
    typeof message.text === 'string' &&
    message.text.trim().length > 0 &&
    message.text.length <= SPEECH_LIMIT;
  if (validText) {
    state.upstream.convert(message.text as string);
    state.upstream.flush();
  } else if (message.event === 'ping') {
    state.upstream.ping();
  } else {
    session.fail('Invalid speech message');
  }
}

function handleTtsSocket(ws: WebSocket, speaking: Set<string>, options: VoiceOptions): void {
  const state: TtsState = { ready: false, controller: new AbortController() };
  authenticateVoiceSocket(
    ws,
    {
      activeSet: speaking,
      busyMessage: 'Speech playback is already in progress',
      invalidMessage: 'Invalid speech message',
      options,
    },
    {
      onAuthenticated: session => connectTtsUpstream(state, session),
      onMessage: (data, binary, session) => handleTtsClientMessage(state, data, binary, session),
    },
  );
}

type SttUpstreamMessage = {
  event: string;
  text?: string;
  utterance_idx?: number;
  is_fatal?: boolean;
  status_code?: number;
};

function forwardSttUpstreamMessage(message: SttUpstreamMessage, state: SttState, session: AuthenticatedSession, markReady: () => void): void {
  if (message.event === 'session.begin') {
    state.begun = true;
    markReady();
    return;
  }
  if (message.event === 'transcript.partial' || message.event === 'transcript.final') {
    session.send({ event: message.event, text: message.text, utterance_idx: message.utterance_idx });
    return;
  }
  if (message.event === 'vad.speech_start' || message.event === 'vad.speech_end') {
    session.send({ event: message.event, utterance_idx: message.utterance_idx });
    return;
  }
  if (message.event === 'session.end') {
    session.send({ event: 'done' });
    session.closeSocket();
    return;
  }
  if (message.event === 'error') {
    if (message.is_fatal) {
      const reason =
        message.status_code === 429
          ? 'Voice provider rate limit reached'
          : 'Voice recognition is unavailable';
      session.fail(reason);
    } else {
      session.send({ event: 'warning', message: 'Voice recognition encountered a temporary error' });
    }
  }
}

function markSttReadyIfPossible(state: SttState, session: AuthenticatedSession): void {
  if (!session.isClosed() && !state.ready && state.opened && state.begun) {
    state.ready = true;
    clearTimeout(state.beginTimer);
    session.send({ event: 'ready' });
  }
}

async function connectSttUpstream(state: SttState, session: AuthenticatedSession): Promise<void> {
  session.onCleanup(() => {
    clearTimeout(state.beginTimer);
    state.controller.abort();
    state.upstream?.close();
  });
  const markReady = () => markSttReadyIfPossible(state, session);
  try {
    const socket = await session.provider.connectStt(state.controller.signal);
    if (session.isClosed()) {
      socket.close();
      return;
    }
    state.upstream = socket;
    state.beginTimer = setTimeout(() => session.fail('Voice recognition session did not start'), BEGIN_TIMEOUT_MS);
    socket.on('message', message => forwardSttUpstreamMessage(message as SttUpstreamMessage, state, session, markReady));
    socket.on('error', error => {
      logVoiceError('stt', error);
      session.fail('Voice recognition is unavailable');
    });
    socket.on('close', () => {
      if (!session.isClosed()) session.fail('Voice recognition connection closed');
    });
    await socket.waitForOpen();
    state.opened = true;
    markReady();
  } catch (error) {
    logVoiceError('stt-connect', error);
    if (!session.isClosed()) session.fail('Voice recognition is unavailable');
  }
}

function handleSttClientMessage(state: SttState, data: RawData, binary: boolean, session: AuthenticatedSession): void {
  if (!state.ready || state.ended || !state.upstream) {
    session.fail('Voice session is not ready');
    return;
  }
  if (binary) {
    const chunk = rawDataToBuffer(data);
    if (!chunk.length || chunk.length % 2 !== 0 || chunk.length > MAX_AUDIO_FRAME) {
      session.fail('Recording contains invalid audio');
      return;
    }
    try {
      state.upstream.sendRealtimeAudioInput({ event: 'audio_input', audio: chunk.toString('base64') });
    } catch (error) {
      logVoiceError('stt-audio', error);
      session.fail('Voice recognition is unavailable');
    }
    return;
  }
  const message = parseSocketJson(data);
  if (!message || message.event !== 'end') {
    session.fail('Invalid voice message');
    return;
  }
  state.ended = true;
  try {
    state.upstream.sendRealtimeEnd({ event: 'end' });
  } catch (error) {
    logVoiceError('stt-end', error);
    session.fail('Voice recognition is unavailable');
  }
}

function handleRealtimeSocket(ws: WebSocket, recording: Set<string>, options: VoiceOptions): void {
  const state: SttState = {
    ended: false,
    ready: false,
    opened: false,
    begun: false,
    controller: new AbortController(),
  };
  authenticateVoiceSocket(
    ws,
    {
      activeSet: recording,
      busyMessage: 'A recording is already in progress',
      invalidMessage: 'Authentication required',
      options,
    },
    {
      onAuthenticated: session => connectSttUpstream(state, session),
      onMessage: (data, binary, session) => handleSttClientMessage(state, data, binary, session),
    },
  );
}

export function installVoice(server: Server, options: VoiceOptions): WebSocketServer {
  const recording = new Set<string>();
  const speaking = new Set<string>();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AUDIO_FRAME });

  server.on('upgrade', (req, socket, head) => {
    const pathname = req.url ?? '';
    if (!VOICE_PATHS.has(pathname) || !options.allowedOrigin(req.headers.host ?? '', req.headers.origin)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    if (req.url === '/api/voice/tts') {
      handleTtsSocket(ws, speaking, options);
    } else {
      handleRealtimeSocket(ws, recording, options);
    }
  });

  return wss;
}
