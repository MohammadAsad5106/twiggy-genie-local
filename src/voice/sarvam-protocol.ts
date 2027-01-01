/**
 * Sarvam provider protocol facts shared by the Node and Workers voice adapters.
 * This module is dependency-free so it is safe to import from the Worker bundle.
 */

export const SARVAM_DEFAULT_BASE_URL = 'https://api.sarvam.ai';
export const TTS_WS_PATH = '/text-to-speech/ws';
export const STT_WS_PATH = '/speech-to-text-realtime/ws';

export const MAX_SPEECH_CHARS = 1_000;
// Bound individual frames while allowing the same connection to carry multiple turns.
export const MAX_AUDIO_FRAME_BYTES = 8_192;
export const AUTH_TIMEOUT_MS = 5_000;
export const BEGIN_TIMEOUT_MS = 10_000;
export const KEEPALIVE_INTERVAL_MS = 30_000;
export const CONNECTION_TIMEOUT_SECONDS = 10;
// Streaming reconnects are handled by the session state machine, not the SDK.
export const PROVIDER_RECONNECT_ATTEMPTS = 0;

export const TTS_MODEL = 'bulbul:v4-flash';
export const TTS_SAMPLE_RATE = 24_000;
export const TTS_CONFIG = {
  language_code: 'hi-IN',
  speaker: 'shubh_enhi_ads',
  speech_sample_rate: TTS_SAMPLE_RATE,
  output_audio_codec: 'wav',
} as const;

export const STT_MODEL = 'saaras:v4';
export const STT_KEYTERMS = [
  'paneer',
  'biryani',
  'roti',
  'naan',
  'tikka',
  'masala',
  'dosa',
  'samosa',
  'rupees',
] as const;
export const STT_CONFIG = {
  language_code: 'auto',
  model: STT_MODEL,
  mode: 'translit',
  keyterms: JSON.stringify(STT_KEYTERMS),
  stream_type: 'balanced',
  encoding: 'linear16',
  sample_rate: '16000',
  silence_duration_ms: '600',
} as const;

export type SarvamEndpointConfig = { baseUrl?: string | undefined };

/**
 * Normalise an override such as SARVAM_API_BASE into the HTTP(S) origin used by
 * Workers' fetch-based WebSocket upgrades.
 */
function normalizeSarvamOrigin(baseUrl?: string): string {
  const base = (baseUrl?.trim() || SARVAM_DEFAULT_BASE_URL).replace(/\/+$/, '');
  return base.replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:');
}

export type SarvamVoiceEndpoints = {
  /** Origin with a WebSocket scheme, as the Node Sarvam SDK expects. */
  socketOrigin: string;
  /** HTTPS upgrade URL for streaming speech. */
  ttsUrl: string;
  /** HTTPS upgrade URL for realtime recognition. */
  sttUrl: string;
};

/**
 * Derives every voice endpoint from one normalised origin, so the Node SDK and
 * the Workers fetch-upgrade adapters cannot disagree about host, model or query.
 */
export function sarvamVoiceEndpoints(config?: SarvamEndpointConfig): SarvamVoiceEndpoints {
  const origin = normalizeSarvamOrigin(config?.baseUrl);
  const ttsQuery = new URLSearchParams({ model: TTS_MODEL, send_completion_event: 'true' });
  const sttQuery = new URLSearchParams({ ...STT_CONFIG });
  return {
    socketOrigin: origin.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:'),
    ttsUrl: `${origin}${TTS_WS_PATH}?${ttsQuery.toString()}`,
    sttUrl: `${origin}${STT_WS_PATH}?${sttQuery.toString()}`,
  };
}
