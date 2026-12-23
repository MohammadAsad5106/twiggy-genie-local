import { SarvamAIClient } from 'sarvamai';

// Keep provider-specific configuration here, away from the browser and commerce code.
export function createSarvam(key: string) {
  const client = new SarvamAIClient({ apiSubscriptionKey: key, maxRetries: 0 });
  return {
    async connectSpeech() {
      const socket = await client.textToSpeechStreaming.connect({model:'bulbul:v4-flash',send_completion_event:'true',reconnectAttempts:0});
      await socket.waitForOpen();
      socket.configureConnection({language_code:'hi-IN',speaker:'shubh_enhi_ads',speech_sample_rate:24000,output_audio_codec:'wav'});
      return socket;
    },
    async connect(signal: AbortSignal) {
      return client.speechToTextRealtimeStreaming.connect({
        language_code: 'auto', model: 'saaras:v4', mode: 'translit',
        keyterms: JSON.stringify(['paneer', 'biryani', 'roti', 'naan', 'tikka', 'masala', 'dosa', 'samosa', 'rupees']),
        stream_type: 'balanced', encoding: 'linear16', sample_rate: '16000', silence_duration_ms: '600',
        'Api-Subscription-Key': key, reconnectAttempts: 0,
        connectionTimeoutInSeconds: 10, abortSignal: signal,
      });
    },
    async speak(text: string, signal: AbortSignal) {
      const response = await client.textToSpeech.convertStream({
        text, language_code: 'hi-IN', model: 'bulbul:v4-flash',
        speaker: 'shubh_enhi_ads', pace: 1, speech_sample_rate: 24000,
        output_audio_codec: 'mp3',
      }, { abortSignal: signal, timeoutInSeconds: 30, maxRetries: 0 });
      return response.stream();
    },
  };
}
export type Sarvam = ReturnType<typeof createSarvam>;
