import { HttpError, isPlainObject } from '../errors.js';
import {
  AUTH_TIMEOUT_MS,
  BEGIN_TIMEOUT_MS,
  KEEPALIVE_INTERVAL_MS,
  MAX_AUDIO_FRAME_BYTES,
  MAX_SPEECH_CHARS,
} from './sarvam-protocol.js';

const AUTH_FAILURE_MESSAGE = 'Authentication required';
const AUTH_UNAVAILABLE_MESSAGE = 'Voice authentication temporarily unavailable';

/**
 * Transport-neutral shape of a Sarvam-facing socket. `send` carries the JSON
 * wire frames produced by this module; each adapter either JSON-encodes them
 * (Workers) or maps them onto the Sarvam SDK methods (Node).
 */
export interface VoiceSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface VoiceHooks {
  onMessage(handler: (data: unknown) => void): void;
  onClose(handler: () => void): void;
  onError(handler: (error: unknown) => void): void;
}

export type VoiceClientConnection = VoiceSocket & VoiceHooks;

export type VoiceUpstream = VoiceSocket &
  VoiceHooks & {
    /** Node SDK sockets open lazily; Worker sockets are already open. */
    waitForOpen?(): Promise<void>;
  };

export type VoiceLogger = (context: string, error: unknown) => void;

export type VoiceProvider = {
  connectStt(signal: AbortSignal): Promise<VoiceUpstream>;
  connectTts(signal: AbortSignal): Promise<VoiceUpstream>;
};

export type VoiceSessionKind = 'realtime' | 'tts';

export type VoiceSessionOptions = {
  kind: VoiceSessionKind;
  provider: VoiceProvider | null;
  userForToken: (token: string) => string | Promise<string>;
  activeSet: Set<string>;
  log: VoiceLogger;
};

export type VoiceAuthOutcome = { ok: true; uid: string } | { ok: false; message: string };

export type VoiceAuthConfig = {
  userForToken: (token: string) => string | Promise<string>;
  providerAvailable: boolean;
  activeSet: ReadonlySet<string>;
  busyMessage: string;
  log: VoiceLogger;
};

export type SttReadinessState = {
  ready: boolean;
  opened: boolean;
  begun: boolean;
  beginTimer?: ReturnType<typeof setTimeout>;
};

export type SttUpstreamMessage = {
  event: string;
  text?: string;
  utterance_idx?: number;
  is_fatal?: boolean;
  status_code?: number;
};

export type TtsUpstreamMessage = {
  type: string;
  data?: unknown;
};

/**
 * Writes the one voice failure line. Both runtime adapters hand this function to
 * `startVoiceSession`, so the session logic never reports errors on its own: a
 * failed session reaches the browser through the `error` frame instead. Writing
 * the line must not throw out of an error path, so a failed write is swallowed.
 */
export function logVoiceError(context: string, error: unknown): void {
  try {
    console.error(voiceErrorLine(context, error));
  } catch {
    return;
  }
}

/** Formats the one log line both runtimes write for a voice failure. */
export function voiceErrorLine(context: string, error: unknown): string {
  return `[voice:${context}] ${describeError(error)}`;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * Classifies an auth lookup failure. Only Sarvam's expected invalid-token
 * outcome (HttpError 401 from authenticateToken) is an authentication failure;
 * anything else is an outage that must be logged and surfaced distinctly.
 */
export async function resolveVoiceAuth(
  token: string,
  config: VoiceAuthConfig,
): Promise<VoiceAuthOutcome> {
  let uid = '';
  try {
    uid = await config.userForToken(token);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      return { ok: false, message: AUTH_FAILURE_MESSAGE };
    }
    config.log('auth', error);
    return { ok: false, message: AUTH_UNAVAILABLE_MESSAGE };
  }
  if (!uid) return { ok: false, message: AUTH_FAILURE_MESSAGE };
  if (!config.providerAvailable) {
    return { ok: false, message: 'Voice is unavailable: not configured' };
  }
  if (config.activeSet.has(uid)) return { ok: false, message: config.busyMessage };
  return { ok: true, uid };
}

/**
 * Single readiness gate for realtime recognition: Sarvam must have opened the
 * socket and confirmed with session.begin before the client may send audio.
 * Called from the session.begin handler and from the connect path.
 */
export function markSttReadyIfPossible(
  state: SttReadinessState,
  isClosed: () => boolean,
  notifyReady: () => void,
): void {
  if (isClosed() || state.ready || !state.opened || !state.begun) return;
  state.ready = true;
  clearTimeout(state.beginTimer);
  state.beginTimer = undefined;
  notifyReady();
}

export function isSttUpstreamMessage(value: unknown): value is SttUpstreamMessage {
  if (!isPlainObject(value) || typeof value.event !== 'string') return false;
  if (value.text !== undefined && typeof value.text !== 'string') return false;
  if (value.utterance_idx !== undefined && typeof value.utterance_idx !== 'number') return false;
  if (value.is_fatal !== undefined && typeof value.is_fatal !== 'boolean') return false;
  if (value.status_code !== undefined && typeof value.status_code !== 'number') return false;
  return true;
}

export function isTtsUpstreamMessage(value: unknown): value is TtsUpstreamMessage {
  return isPlainObject(value) && typeof value.type === 'string';
}

function parseClientJson(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseUpstreamFrame(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function isBinaryData(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

function unrefTimer(timer: unknown): void {
  if (typeof timer !== 'object' || timer === null || !('unref' in timer)) return;
  const handle = timer as { unref?: unknown };
  if (typeof handle.unref === 'function') handle.unref();
}

type TtsSessionState = {
  ready: boolean;
  upstream?: VoiceUpstream;
  keepAlive?: ReturnType<typeof setInterval>;
};

type SttSessionState = SttReadinessState & {
  ended: boolean;
  upstream?: VoiceUpstream;
};

/**
 * Every piece of mutable state one live session owns. Module-level handlers take
 * this object explicitly instead of closing over locals of `startVoiceSession`.
 */
type VoiceSession = {
  readonly options: VoiceSessionOptions;
  readonly client: VoiceClientConnection;
  readonly abort: AbortController;
  readonly cleanups: Array<() => void>;
  readonly tts: TtsSessionState;
  readonly stt: SttSessionState;
  uid: string | null;
  closed: boolean;
  authTimer?: ReturnType<typeof setTimeout>;
};

function createVoiceSession(
  client: VoiceClientConnection,
  options: VoiceSessionOptions,
): VoiceSession {
  return {
    options,
    client,
    abort: new AbortController(),
    cleanups: [],
    tts: { ready: false },
    stt: { ready: false, opened: false, begun: false, ended: false },
    uid: null,
    closed: false,
  };
}

/** Sends one JSON frame to the browser unless the session already closed. */
function publishFrame(session: VoiceSession, payload: object): void {
  if (!session.closed) session.client.send(JSON.stringify(payload));
}

/**
 * Idempotent teardown: pending timers, provider sockets, in-flight connects and
 * the per-user lock are released exactly once.
 */
function releaseSession(session: VoiceSession): void {
  if (session.closed) return;
  session.closed = true;
  clearTimeout(session.authTimer);
  clearTimeout(session.stt.beginTimer);
  clearInterval(session.tts.keepAlive);
  session.abort.abort();
  for (const cleanup of session.cleanups) {
    try {
      cleanup();
    } catch (error) {
      session.options.log('cleanup', error);
    }
  }
  if (session.uid) {
    session.options.activeSet.delete(session.uid);
    session.uid = null;
  }
}

/** Reports a protocol error to the browser, then releases the session. */
function failSession(session: VoiceSession, message: string): void {
  publishFrame(session, { event: 'error', message });
  session.client.close();
  releaseSession(session);
}

/** Sends the closing `done` frame once recognition reports session.end. */
function completeSession(session: VoiceSession): void {
  publishFrame(session, { event: 'done' });
  session.client.close();
  releaseSession(session);
}

function startTtsKeepAlive(
  session: VoiceSession,
  upstream: VoiceUpstream,
): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    try {
      upstream.send(JSON.stringify({ type: 'ping' }));
    } catch {
      failSession(session, 'Speech connection closed');
    }
  }, KEEPALIVE_INTERVAL_MS);
  unrefTimer(timer);
  return timer;
}

function handleTtsFrame(session: VoiceSession, value: unknown): void {
  if (!isTtsUpstreamMessage(value)) return;
  const data = isPlainObject(value.data) ? value.data : null;
  if (value.type === 'audio' && typeof data?.audio === 'string') {
    publishFrame(session, { event: 'audio', audio: data.audio });
    return;
  }
  if (value.type === 'event') {
    publishFrame(session, { event: 'flushed' });
    return;
  }
  if (value.type === 'error') {
    session.options.log('tts', `provider error frame: ${JSON.stringify(value)}`);
    failSession(session, 'Speech synthesis is unavailable');
  }
}

/** Single readiness gate for realtime recognition, announced to the browser once. */
function markSttReady(session: VoiceSession): void {
  markSttReadyIfPossible(
    session.stt,
    () => session.closed,
    () => publishFrame(session, { event: 'ready' }),
  );
}

function handleSttFrame(session: VoiceSession, value: unknown): void {
  if (!isSttUpstreamMessage(value)) return;
  const { event } = value;
  if (event === 'session.begin') {
    session.stt.begun = true;
    markSttReady(session);
    return;
  }
  if (event === 'transcript.partial' || event === 'transcript.final') {
    publishFrame(session, { event, text: value.text, utterance_idx: value.utterance_idx });
    return;
  }
  if (event === 'vad.speech_start' || event === 'vad.speech_end') {
    publishFrame(session, { event, utterance_idx: value.utterance_idx });
    return;
  }
  if (event === 'session.end') {
    completeSession(session);
    return;
  }
  if (event === 'error') {
    session.options.log('stt', `provider error frame: ${JSON.stringify(value)}`);
    if (value.is_fatal) {
      failSession(
        session,
        value.status_code === 429
          ? 'Voice provider rate limit reached'
          : 'Voice recognition is unavailable',
      );
    } else {
      publishFrame(session, {
        event: 'warning',
        message: 'Voice recognition encountered a temporary error',
      });
    }
  }
}

async function connectTts(session: VoiceSession): Promise<void> {
  const provider = session.options.provider;
  if (!provider) {
    failSession(session, 'Voice is unavailable: not configured');
    return;
  }
  try {
    const upstream = await provider.connectTts(session.abort.signal);
    if (session.closed) {
      upstream.close();
      return;
    }
    session.tts.upstream = upstream;
    session.cleanups.push(() => upstream.close());
    upstream.onMessage(data => handleTtsFrame(session, parseUpstreamFrame(data)));
    upstream.onError(error => {
      session.options.log('tts', error);
      if (!session.closed) failSession(session, 'Speech synthesis is unavailable');
    });
    upstream.onClose(() => {
      if (!session.closed) failSession(session, 'Speech connection closed');
    });
    session.tts.keepAlive = startTtsKeepAlive(session, upstream);
    session.tts.ready = true;
    publishFrame(session, { event: 'ready' });
  } catch (error) {
    session.options.log('tts-connect', error);
    if (!session.closed) failSession(session, 'Speech synthesis is unavailable');
  }
}

async function connectStt(session: VoiceSession): Promise<void> {
  const provider = session.options.provider;
  if (!provider) {
    failSession(session, 'Voice is unavailable: not configured');
    return;
  }
  try {
    const upstream = await provider.connectStt(session.abort.signal);
    if (session.closed) {
      upstream.close();
      return;
    }
    session.stt.upstream = upstream;
    session.cleanups.push(() => upstream.close());
    upstream.onMessage(data => handleSttFrame(session, parseUpstreamFrame(data)));
    upstream.onError(error => {
      session.options.log('stt', error);
      if (!session.closed) failSession(session, 'Voice recognition is unavailable');
    });
    upstream.onClose(() => {
      if (!session.closed) failSession(session, 'Voice recognition connection closed');
    });
    session.stt.beginTimer = setTimeout(
      () => failSession(session, 'Voice recognition session did not start'),
      BEGIN_TIMEOUT_MS,
    );
    await upstream.waitForOpen?.();
    session.stt.opened = true;
    markSttReady(session);
  } catch (error) {
    session.options.log('stt-connect', error);
    if (!session.closed) failSession(session, 'Voice recognition is unavailable');
  }
}

async function authenticateSession(session: VoiceSession, data: unknown): Promise<void> {
  const payload = parseClientJson(data);
  const isTts = session.options.kind === 'tts';
  const invalidMessage = isTts ? 'Invalid speech message' : AUTH_FAILURE_MESSAGE;
  if (!payload || typeof payload.token !== 'string') {
    failSession(session, invalidMessage);
    return;
  }
  const outcome = await resolveVoiceAuth(payload.token, {
    userForToken: session.options.userForToken,
    providerAvailable: session.options.provider !== null,
    activeSet: session.options.activeSet,
    busyMessage: isTts
      ? 'Speech playback is already in progress'
      : 'A recording is already in progress',
    log: session.options.log,
  });
  if (session.closed) return;
  if (!outcome.ok) {
    failSession(session, outcome.message);
    return;
  }
  clearTimeout(session.authTimer);
  session.uid = outcome.uid;
  session.options.activeSet.add(session.uid);
  if (isTts) await connectTts(session);
  else await connectStt(session);
}

function handleTtsClientMessage(session: VoiceSession, data: unknown): void {
  const message = parseClientJson(data);
  const upstream = session.tts.upstream;
  if (!message) {
    failSession(session, 'Invalid speech message');
    return;
  }
  if (!session.tts.ready || !upstream) {
    failSession(session, 'Speech session is not ready');
    return;
  }
  const text = message.text;
  try {
    if (
      message.event === 'text' &&
      typeof text === 'string' &&
      text.trim().length > 0 &&
      text.length <= MAX_SPEECH_CHARS
    ) {
      upstream.send(JSON.stringify({ type: 'text', data: { text } }));
      upstream.send(JSON.stringify({ type: 'flush' }));
    } else if (message.event === 'ping') {
      upstream.send(JSON.stringify({ type: 'ping' }));
    } else {
      failSession(session, 'Invalid speech message');
    }
  } catch (error) {
    session.options.log('tts', error);
    failSession(session, 'Speech synthesis is unavailable');
  }
}

function handleSttAudioFrame(
  session: VoiceSession,
  upstream: VoiceUpstream,
  data: Uint8Array,
): void {
  if (data.length === 0 || data.length % 2 !== 0 || data.length > MAX_AUDIO_FRAME_BYTES) {
    failSession(session, 'Recording contains invalid audio');
    return;
  }
  try {
    upstream.send(JSON.stringify({ event: 'audio_input', audio: bytesToBase64(data) }));
  } catch (error) {
    session.options.log('stt-audio', error);
    failSession(session, 'Voice recognition is unavailable');
  }
}

function handleSttClientMessage(session: VoiceSession, data: unknown): void {
  const upstream = session.stt.upstream;
  if (!session.stt.ready || session.stt.ended || !upstream) {
    failSession(session, 'Voice session is not ready');
    return;
  }
  if (isBinaryData(data)) {
    handleSttAudioFrame(session, upstream, data);
    return;
  }
  const message = parseClientJson(data);
  if (!message || message.event !== 'end') {
    failSession(session, 'Invalid voice message');
    return;
  }
  session.stt.ended = true;
  try {
    upstream.send(JSON.stringify({ event: 'end' }));
  } catch (error) {
    session.options.log('stt-end', error);
    failSession(session, 'Voice recognition is unavailable');
  }
}

async function handleClientMessage(session: VoiceSession, data: unknown): Promise<void> {
  if (session.closed) return;
  if (!session.uid) {
    await authenticateSession(session, data);
    return;
  }
  if (session.options.kind === 'tts') handleTtsClientMessage(session, data);
  else handleSttClientMessage(session, data);
}

/**
 * Runs one authenticated voice session (realtime recognition or streaming
 * speech) for a transport. The caller only supplies the client socket hooks and
 * the provider connector; all protocol sequencing lives here.
 */
export function startVoiceSession(
  client: VoiceClientConnection,
  options: VoiceSessionOptions,
): void {
  const session = createVoiceSession(client, options);
  session.authTimer = setTimeout(() => failSession(session, AUTH_FAILURE_MESSAGE), AUTH_TIMEOUT_MS);

  client.onClose(() => releaseSession(session));
  client.onError(() => releaseSession(session));
  client.onMessage(data => {
    void handleClientMessage(session, data).catch(error => {
      session.options.log('session', error);
      if (session.closed) return;
      failSession(
        session,
        options.kind === 'tts'
          ? 'Speech synthesis is unavailable'
          : 'Voice recognition is unavailable',
      );
    });
  });
}
