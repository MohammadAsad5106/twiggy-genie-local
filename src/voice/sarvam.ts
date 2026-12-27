import { SarvamAIClient } from 'sarvamai';
import {
  CONNECTION_TIMEOUT_SECONDS,
  PROVIDER_RECONNECT_ATTEMPTS,
  STT_CONFIG,
  TTS_CONFIG,
  TTS_MODEL,
  sarvamVoiceEndpoints,
  type SarvamEndpointConfig,
} from './sarvam-protocol.js';

// Keep provider-specific configuration here, away from the browser and commerce code.
export function createSarvam(apiKey: string, config?: SarvamEndpointConfig) {
  const client = new SarvamAIClient({
    apiSubscriptionKey: apiKey,
    maxRetries: PROVIDER_RECONNECT_ATTEMPTS,
    baseUrl: sarvamVoiceEndpoints(config).socketOrigin,
  });
  return {
    async connectTts(signal?: AbortSignal) {
      const socket = await client.textToSpeechStreaming.connect({
        model: TTS_MODEL,
        send_completion_event: 'true',
        reconnectAttempts: PROVIDER_RECONNECT_ATTEMPTS,
        ...(signal ? { abortSignal: signal } : {}),
      });
      await socket.waitForOpen();
      socket.configureConnection(TTS_CONFIG);
      return socket;
    },
    connectStt(signal: AbortSignal) {
      return client.speechToTextRealtimeStreaming.connect({
        ...STT_CONFIG,
        'Api-Subscription-Key': apiKey,
        reconnectAttempts: PROVIDER_RECONNECT_ATTEMPTS,
        connectionTimeoutInSeconds: CONNECTION_TIMEOUT_SECONDS,
        abortSignal: signal,
      });
    },
  };
}

export type Sarvam = ReturnType<typeof createSarvam>;
