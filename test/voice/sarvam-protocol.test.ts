import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_AUDIO_FRAME_BYTES,
  MAX_SPEECH_CHARS,
  SARVAM_DEFAULT_BASE_URL,
  STT_CONFIG,
  STT_KEYTERMS,
  STT_MODEL,
  TTS_CONFIG,
  TTS_MODEL,
  TTS_SAMPLE_RATE,
  sarvamVoiceEndpoints,
} from '../../src/voice/sarvam-protocol.js';

test('protocol constants expose the shared provider limits and defaults', () => {
  assert.equal(MAX_SPEECH_CHARS, 1_000);
  assert.equal(MAX_AUDIO_FRAME_BYTES, 8_192);
  assert.equal(TTS_MODEL, 'bulbul:v4-flash');
  assert.equal(TTS_SAMPLE_RATE, 24_000);
  assert.equal(TTS_CONFIG.speech_sample_rate, TTS_SAMPLE_RATE);
  assert.equal(STT_MODEL, 'saaras:v4');
  assert.equal(STT_CONFIG.model, STT_MODEL);
  assert.equal(STT_CONFIG.sample_rate, '16000');
  assert.deepEqual(JSON.parse(STT_CONFIG.keyterms), [...STT_KEYTERMS]);
});

test('endpoints use the default host and encode the STT and TTS parameters', () => {
  const endpoints = sarvamVoiceEndpoints();
  assert.ok(endpoints.ttsUrl.startsWith(`${SARVAM_DEFAULT_BASE_URL}/text-to-speech/ws?`));
  assert.match(endpoints.ttsUrl, /model=bulbul%3Av4-flash/);
  assert.match(endpoints.ttsUrl, /send_completion_event=true/);
  assert.equal(endpoints.socketOrigin, SARVAM_DEFAULT_BASE_URL.replace(/^https:/, 'wss:'));

  const stt = new URL(endpoints.sttUrl);
  assert.equal(stt.origin, SARVAM_DEFAULT_BASE_URL);
  assert.equal(stt.pathname, '/speech-to-text-realtime/ws');
  assert.equal(stt.searchParams.get('model'), STT_MODEL);
  assert.equal(stt.searchParams.get('sample_rate'), '16000');
  assert.deepEqual(JSON.parse(stt.searchParams.get('keyterms') ?? '[]'), [...STT_KEYTERMS]);
});

/** Sarvam base override used by the URL-builder cases. */
const VOICE_HOST = 'voice.example.test';
const VOICE_HTTPS_BASE = `https://${VOICE_HOST}`;
const VOICE_WSS_BASE = `wss://${VOICE_HOST}`;

test('endpoints honour a base override in either scheme', () => {
  const fromTrailingSlash = sarvamVoiceEndpoints({ baseUrl: `${VOICE_HTTPS_BASE}/` });
  assert.match(fromTrailingSlash.ttsUrl, /^https:\/\/voice\.example\.test\/text-to-speech\/ws\?/);
  assert.equal(fromTrailingSlash.socketOrigin, VOICE_WSS_BASE);

  const fromSocketScheme = sarvamVoiceEndpoints({ baseUrl: `${VOICE_WSS_BASE}/` });
  assert.match(fromSocketScheme.sttUrl, /^https:\/\/voice\.example\.test\//);
  assert.equal(fromSocketScheme.socketOrigin, VOICE_WSS_BASE);

  const fromHttpBase = sarvamVoiceEndpoints({ baseUrl: 'http://voice.example.test' });
  assert.equal(fromHttpBase.socketOrigin, 'ws://voice.example.test');
  assert.match(fromHttpBase.ttsUrl, /^http:\/\/voice\.example\.test\//);
});
