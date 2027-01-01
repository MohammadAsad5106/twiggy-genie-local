import { TTS_CONFIG, sarvamVoiceEndpoints } from '../voice/sarvam-protocol.js';
import {
  logVoiceError,
  startVoiceSession,
  type VoiceClientConnection,
  type VoiceHooks,
  type VoiceProvider,
  type VoiceUpstream,
} from '../voice/voice-core.js';

export type WorkerVoiceOptions = {
  sarvamApiKey?: string;
  sarvamApiBase?: string;
  userForToken: (token: string) => Promise<string>;
};

async function openSarvamWebSocket(url: string, apiKey: string): Promise<WebSocket> {
  const response = await fetch(url, {
    headers: {
      Upgrade: 'websocket',
      'Api-Subscription-Key': apiKey,
    },
  });
  const socket = response.webSocket;
  if (!socket) {
    throw new Error(`Sarvam WebSocket upgrade failed (${response.status})`);
  }
  socket.accept();
  return socket;
}

/** Closes a Worker socket without surfacing "already closed" errors. */
function closeWebSocket(socket: WebSocket, code?: number, reason?: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // Ignore close errors on an already-closed socket.
  }
}

/** Worker sockets dispatch DOM events; both wrappers map them onto voice hooks. */
function webSocketHooks(socket: WebSocket): VoiceHooks {
  return {
    onMessage(handler) {
      socket.addEventListener('message', event => handler(event.data));
    },
    onClose(handler) {
      socket.addEventListener('close', () => handler());
    },
    onError(handler) {
      socket.addEventListener('error', event => handler(event));
    },
  };
}

function wrapUpstream(socket: WebSocket): VoiceUpstream {
  return {
    ...webSocketHooks(socket),
    send(data) {
      socket.send(data);
    },
    close(code, reason) {
      closeWebSocket(socket, code, reason);
    },
  };
}

function createWorkerProvider(apiKey: string, apiBase?: string): VoiceProvider {
  const { ttsUrl, sttUrl } = sarvamVoiceEndpoints({ baseUrl: apiBase });
  return {
    async connectTts() {
      const socket = await openSarvamWebSocket(ttsUrl, apiKey);
      socket.send(JSON.stringify({ type: 'config', data: TTS_CONFIG }));
      return wrapUpstream(socket);
    },
    async connectStt() {
      return wrapUpstream(await openSarvamWebSocket(sttUrl, apiKey));
    },
  };
}

function createClientConnection(socket: WebSocket): VoiceClientConnection {
  return {
    ...webSocketHooks(socket),
    send(data) {
      if (socket.readyState === WebSocket.OPEN) socket.send(data);
    },
    close() {
      closeWebSocket(socket);
    },
  };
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
  const apiKey = options.sarvamApiKey?.trim();
  startVoiceSession(createClientConnection(server), {
    kind: isTts ? 'tts' : 'realtime',
    provider: apiKey ? createWorkerProvider(apiKey, options.sarvamApiBase) : null,
    userForToken: token => options.userForToken(token),
    activeSet: isTts ? activeSpeaking : activeRecording,
    log: logVoiceError,
  });

  return new Response(null, { status: 101, webSocket: client });
}
