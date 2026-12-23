// Opt-in live provider check. Input is raw 16 kHz mono signed 16-bit little-endian PCM.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { isMainModule } from '../src/main-module.js';
import { createSarvam, type Sarvam } from '../src/voice/sarvam.js';

const MAX_PCM_BYTES = 960_000;
const PCM_FRAME_BYTES = 3_200;
const FRAME_INTERVAL_MS = 100;
const SMOKE_TIMEOUT_MS = 60_000;
const SAMPLE_SPEECH_TEXT = '\u0926\u094b \u092a\u0928\u0940\u0930 \u0930\u094b\u0932, two paneer rolls.';

export function validatePcmInput(audio: Uint8Array): void {
  if (!audio.length || audio.length % 2 !== 0 || audio.length > MAX_PCM_BYTES) {
    throw new Error('PCM must contain at most 30 seconds of 16-bit mono audio.');
  }
}

export type VoiceSmokeResult = { transcriptChars: number; audioChunks: number };

async function runSttSmoke(
  provider: Sarvam,
  audio: Buffer,
  frameIntervalMs: number,
  signal: AbortSignal,
): Promise<number> {
  const started = performance.now();
  const sttSocket = await provider.connectStt(signal);
  try {
    let transcriptChars = 0;
    const sttDone = new Promise<void>((resolve, reject) => {
      sttSocket.on('message', event => {
        if (event.event === 'transcript.final') {
          transcriptChars = event.text.length;
          console.log(
            `Final transcript received after ${Math.round(performance.now() - started)} ms (${event.text.length} characters).`,
          );
        } else if (event.event === 'session.end') {
          resolve();
        } else if (event.event === 'error' && event.is_fatal) {
          reject(new Error(`Sarvam realtime error: ${event.code}`));
        }
      });
      sttSocket.on('error', () => reject(new Error('Realtime connection failed')));
      sttSocket.on('close', () => reject(new Error('Realtime connection closed')));
    });
    await sttSocket.waitForOpen();
    for (let offset = 0; offset < audio.length; offset += PCM_FRAME_BYTES) {
      sttSocket.sendRealtimeAudioInput({
        event: 'audio_input',
        audio: audio.subarray(offset, offset + PCM_FRAME_BYTES).toString('base64'),
      });
      if (frameIntervalMs > 0) {
        await delay(frameIntervalMs, undefined, { signal });
      }
    }
    sttSocket.sendRealtimeEnd({ event: 'end' });
    await sttDone;
    return transcriptChars;
  } finally {
    sttSocket.close();
  }
}

async function runTtsSmoke(provider: Sarvam, signal: AbortSignal): Promise<number> {
  const speechStart = performance.now();
  const ttsSocket = await provider.connectTts(signal);
  try {
    let audioChunks = 0;
    const ttsDone = new Promise<void>((resolve, reject) => {
      ttsSocket.on('message', message => {
        if (message.type === 'audio' && message.data.audio) audioChunks++;
        else if (message.type === 'event') resolve();
        else if (message.type === 'error') reject(new Error('Streaming speech synthesis failed'));
      });
      ttsSocket.on('error', () => reject(new Error('Streaming speech connection failed')));
      ttsSocket.on('close', () => reject(new Error('Streaming speech connection closed')));
    });
    ttsSocket.convert(SAMPLE_SPEECH_TEXT);
    ttsSocket.flush();
    await ttsDone;
    if (!audioChunks) throw new Error('No streaming synthesis audio returned');
    console.log(
      `Streaming TTS verified: ${audioChunks} chunk(s) in ${Math.round(performance.now() - speechStart)} ms.`,
    );
    return audioChunks;
  } finally {
    ttsSocket.close();
  }
}

export async function runVoiceSmoke(
  provider: Sarvam,
  audio: Buffer,
  frameIntervalMs = FRAME_INTERVAL_MS,
): Promise<VoiceSmokeResult> {
  validatePcmInput(audio);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), SMOKE_TIMEOUT_MS);
  try {
    const transcriptChars = await runSttSmoke(provider, audio, frameIntervalMs, controller.signal);
    const audioChunks = await runTtsSmoke(provider, controller.signal);
    return { transcriptChars, audioChunks };
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

if (isMainModule(import.meta.url)) {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const key = process.env.SARVAM_API_KEY?.trim();
  const audioPath = process.argv[2];
  if (!key || !audioPath) {
    throw new Error('Set SARVAM_API_KEY and provide a raw 16 kHz mono PCM file path.');
  }
  const bytes = await readFile(audioPath);
  await runVoiceSmoke(createSarvam(key), bytes);
}
