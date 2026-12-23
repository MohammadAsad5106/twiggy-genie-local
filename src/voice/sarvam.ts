import { SarvamAIClient } from 'sarvamai';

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

const TTS_SAMPLE_RATE = 24_000;
const CONNECTION_TIMEOUT_SECONDS = 10;

// Keep provider-specific configuration here, away from the browser and commerce code.
export function createSarvam(apiKey: string) {
  const client = new SarvamAIClient({ apiSubscriptionKey: apiKey, maxRetries: 0 });
  return {
    async connectTts(signal?: AbortSignal) {
      const socket = await client.textToSpeechStreaming.connect({
        model: 'bulbul:v4-flash',
        send_completion_event: 'true',
        reconnectAttempts: 0,
        ...(signal ? { abortSignal: signal } : {}),
      });
      await socket.waitForOpen();
      socket.configureConnection({
        language_code: 'hi-IN',
        speaker: 'shubh_enhi_ads',
        speech_sample_rate: TTS_SAMPLE_RATE,
        output_audio_codec: 'wav',
      });
      return socket;
    },
    connectStt(signal: AbortSignal) {
      return client.speechToTextRealtimeStreaming.connect({
        language_code: 'auto',
        model: 'saaras:v4',
        mode: 'translit',
        keyterms: JSON.stringify(STT_KEYTERMS),
        stream_type: 'balanced',
        encoding: 'linear16',
        sample_rate: '16000',
        silence_duration_ms: '600',
        'Api-Subscription-Key': apiKey,
        reconnectAttempts: 0,
        connectionTimeoutInSeconds: CONNECTION_TIMEOUT_SECONDS,
        abortSignal: signal,
      });
    },
  };
}

export type Sarvam = ReturnType<typeof createSarvam>;
