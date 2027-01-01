import type { Server } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { isPlainObject } from '../errors.js';
import type { Sarvam } from './sarvam.js';
import { MAX_AUDIO_FRAME_BYTES } from './sarvam-protocol.js';
import {
  logVoiceError,
  startVoiceSession,
  type VoiceClientConnection,
  type VoiceProvider,
  type VoiceUpstream,
} from './voice-core.js';

const TTS_PATH = '/api/voice/tts';
const VOICE_PATHS = new Set(['/api/voice/realtime', TTS_PATH]);

export type VoiceOptions = {
  provider: Sarvam | null;
  userForToken: (token: string) => string | Promise<string>;
  allowedOrigin: (host: string, origin?: string) => boolean;
};

type TtsSocket = Awaited<ReturnType<Sarvam['connectTts']>>;
type SttSocket = Awaited<ReturnType<Sarvam['connectStt']>>;

type OutboundFrame =
  | { type: 'text'; text: string }
  | { type: 'flush' }
  | { type: 'ping' }
  | { event: 'audio_input'; audio: string }
  | { event: 'end' };

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/** Decodes the shared session's JSON wire frames back into SDK calls. */
function parseOutboundFrame(data: string | Uint8Array): OutboundFrame | null {
  if (typeof data !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(data);
    if (!isPlainObject(parsed)) return null;
    if (parsed.type === 'text' && isPlainObject(parsed.data) && typeof parsed.data.text === 'string') {
      return { type: 'text', text: parsed.data.text };
    }
    if (parsed.type === 'flush') return { type: 'flush' };
    if (parsed.type === 'ping') return { type: 'ping' };
    if (parsed.event === 'audio_input' && typeof parsed.audio === 'string') {
      return { event: 'audio_input', audio: parsed.audio };
    }
    if (parsed.event === 'end') return { event: 'end' };
    return null;
  } catch {
    return null;
  }
}

function wrapTts(socket: TtsSocket): VoiceUpstream {
  return {
    send(data) {
      const frame = parseOutboundFrame(data);
      if (!frame || 'event' in frame) return;
      if (frame.type === 'text') socket.convert(frame.text);
      else if (frame.type === 'flush') socket.flush();
      else socket.ping();
    },
    close: () => socket.close(),
    onMessage: handler => socket.on('message', handler),
    onClose: handler => socket.on('close', handler),
    onError: handler => socket.on('error', handler),
  };
}

function wrapStt(socket: SttSocket): VoiceUpstream {
  return {
    send(data) {
      const frame = parseOutboundFrame(data);
      if (!frame || !('event' in frame)) return;
      if (frame.event === 'audio_input') {
        socket.sendRealtimeAudioInput({ event: 'audio_input', audio: frame.audio });
      } else {
        socket.sendRealtimeEnd({ event: 'end' });
      }
    },
    close: () => socket.close(),
    onMessage: handler => socket.on('message', handler),
    onClose: handler => socket.on('close', handler),
    onError: handler => socket.on('error', handler),
    waitForOpen: async () => {
      await socket.waitForOpen();
    },
  };
}

function createProvider(provider: Sarvam): VoiceProvider {
  return {
    async connectTts(signal) {
      return wrapTts(await provider.connectTts(signal));
    },
    async connectStt(signal) {
      return wrapStt(await provider.connectStt(signal));
    },
  };
}

function createClientConnection(ws: WebSocket): VoiceClientConnection {
  return {
    send(data) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close() {
      ws.close();
    },
    onMessage(handler) {
      ws.on('message', (data, isBinary) => {
        handler(isBinary ? rawDataToBuffer(data) : rawDataToBuffer(data).toString('utf8'));
      });
    },
    onClose(handler) {
      ws.on('close', () => handler());
    },
    onError(handler) {
      ws.on('error', error => handler(error));
    },
  };
}

export function installVoice(server: Server, options: VoiceOptions): WebSocketServer {
  const recording = new Set<string>();
  const speaking = new Set<string>();
  const provider = options.provider ? createProvider(options.provider) : null;
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_AUDIO_FRAME_BYTES });

  server.on('upgrade', (req, socket, head) => {
    const pathname = req.url ?? '';
    if (!VOICE_PATHS.has(pathname) || !options.allowedOrigin(req.headers.host ?? '', req.headers.origin)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws, req) => {
    const isTts = req.url === TTS_PATH;
    startVoiceSession(createClientConnection(ws), {
      kind: isTts ? 'tts' : 'realtime',
      provider,
      userForToken: options.userForToken,
      activeSet: isTts ? speaking : recording,
      log: logVoiceError,
    });
  });

  return wss;
}
