import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SPEECH_CHARS } from '../../src/voice/sarvam-protocol.js';
import { createVoice, decodeSpeechChunk, splitText } from '../../public/voice.js';

const PCM_MAX_INT16 = 32_768;
const PCM_POSITIVE_PEAK = 32_767;
const FAKE_AUDIO_SAMPLE_RATE = 48_000;

type FakeElement = {
  hidden: boolean;
  textContent: string;
  onclick?: () => Promise<void> | void;
  classList: { toggle(): void };
  addEventListener(): void;
};

class FakeBrowserSocket {
  static OPEN = 1;
  static instances: FakeBrowserSocket[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    FakeBrowserSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  message(value: object) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

type FakeBufferSource = {
  buffer: unknown;
  connect(): void;
  start(): void;
  stop(): void;
  onended: (() => void) | null;
};

class FakeAudioContext {
  static played: FakeBufferSource[] = [];
  static stoppedCount = 0;
  sampleRate = FAKE_AUDIO_SAMPLE_RATE;
  currentTime = 0;
  destination = {};

  resume() {
    return Promise.resolve();
  }

  close() {
    return Promise.resolve();
  }

  createMediaStreamSource() {
    return { connect() {} };
  }

  createScriptProcessor() {
    return { connect() {}, disconnect() {}, onaudioprocess: null };
  }

  createBuffer(_channels: number, length: number, rate: number) {
    const samples = new Float32Array(length);
    return { duration: length / rate, getChannelData: () => samples };
  }

  createBufferSource(): FakeBufferSource {
    const source: FakeBufferSource = {
      buffer: null,
      connect() {},
      start() {
        FakeAudioContext.played.push(source);
      },
      stop() {
        FakeAudioContext.stoppedCount++;
      },
      onended: null,
    };
    return source;
  }
}

test('speech chunks retain decimal prices and stay within the provider limit', () => {
  const text = `The total is \u20b9249.50. ${'Paneer roll. '.repeat(150)}Thank you!`;
  const chunks = splitText(text);
  assert.ok(chunks.every(chunk => chunk.length <= MAX_SPEECH_CHARS));
  assert.equal(chunks.join(' '), text.replace(/\s+/g, ' ').trim());
});

test('streaming WAV header and fragmented PCM are decoded in order', () => {
  const header = new Uint8Array(44);
  header.set(Buffer.from('RIFF'), 0);
  header.set(Buffer.from('WAVEfmt '), 8);
  new DataView(header.buffer).setUint32(16, 16, true);
  header.set(Buffer.from('data'), 36);
  const first = decodeSpeechChunk(header);
  assert.equal(first.samples.length, 0);
  const second = decodeSpeechChunk(new Uint8Array([0, 64, 255]), first.carry);
  assert.deepEqual([...second.samples], [0.5]);
  assert.equal(second.carry, 255);
  const third = decodeSpeechChunk(new Uint8Array([127]), second.carry);
  assert.equal(third.samples.length, 1);
  assert.equal(third.samples[0], PCM_POSITIVE_PEAK / PCM_MAX_INT16);
  assert.equal(third.carry, null);
});

test('browser call stays connected across turns and interrupts queued playback', async () => {
  const keys = ['document', 'navigator', 'window', 'location', 'WebSocket'] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  FakeBrowserSocket.instances = [];
  FakeAudioContext.played = [];
  FakeAudioContext.stoppedCount = 0;

  const elements = new Map<string, FakeElement>();
  const getElement = (key: string): FakeElement => {
    let existing = elements.get(key);
    if (!existing) {
      existing = { hidden: false, textContent: '', classList: { toggle() {} }, addEventListener() {} };
      elements.set(key, existing);
    }
    return existing;
  };
  let tracksStopped = 0;

  Object.defineProperty(globalThis, 'document', { configurable: true, value: { querySelector: getElement } });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: () =>
          Promise.resolve({
            getTracks: () => [
              {
                stop() {
                  tracksStopped++;
                },
              },
            ],
          }),
      },
    },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { AudioContext: FakeAudioContext } });
  Object.defineProperty(globalThis, 'location', { configurable: true, value: { protocol: 'http:', host: 'localhost' } });
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: FakeBrowserSocket });

  try {
    const voice = createVoice(() => 'valid');
    const transcripts: string[] = [];
    let interrupts = 0;
    voice.setHooks({
      interrupt() {
        interrupts++;
      },
      transcript(text: string) {
        transcripts.push(text);
      },
    });
    await getElement('#voice-start').onclick?.();
    const stt = FakeBrowserSocket.instances[0];
    stt.onopen?.();
    stt.message({ event: 'ready' });
    stt.message({ event: 'vad.speech_end' });
    stt.message({ event: 'transcript.final', text: 'Find dosa', utterance_idx: 0 });
    assert.deepEqual(transcripts, ['Find dosa']);
    assert.equal(voice.isActive(), true);

    voice.push('Here is a dosa. ');
    const tts = FakeBrowserSocket.instances[1];
    tts.onopen?.();
    tts.message({ event: 'ready' });
    assert.ok(tts.sent.some(entry => entry.includes('Here is a dosa.')));
    tts.message({ event: 'audio', audio: Buffer.from([0, 64]).toString('base64') });
    assert.equal(FakeAudioContext.played.length, 1);

    stt.message({ event: 'vad.speech_start', utterance_idx: 1 });
    assert.equal(FakeAudioContext.stoppedCount, 1);
    assert.equal(tts.readyState, 3);
    assert.ok(interrupts >= 1);

    stt.message({ event: 'transcript.final', text: 'Make it two', utterance_idx: 1 });
    stt.message({ event: 'transcript.final', text: 'Make it two', utterance_idx: 1 });
    stt.message({ event: 'vad.speech_start', utterance_idx: 3 });
    stt.message({ event: 'transcript.final', text: 'stale', utterance_idx: 2 });
    assert.deepEqual(transcripts, ['Find dosa', 'Make it two']);
    assert.equal(FakeBrowserSocket.instances.filter(sock => sock.url.endsWith('/realtime')).length, 1);

    voice.discard();
    assert.equal(tracksStopped, 1);
  } finally {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
