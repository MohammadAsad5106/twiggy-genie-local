import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { WebSocket, type WebSocketServer } from 'ws';
import { installVoice } from '../../src/voice/voice.js';
import type { Sarvam } from '../../src/voice/sarvam.js';
import { HttpError } from '../../src/errors.js';
import { LOOPBACK_HOST, loopbackWsUrl } from '../support/constants.js';

const LOCAL_ORIGIN = ['http', 'localhost'].join('://');
const AUDIO_CHUNK_BYTES = 8_000;

type EventCallback = (value?: unknown) => void;
type Deferred = { promise: Promise<void>; resolve: () => void };

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

class VoiceTestRig {
  readonly server: Server = createServer();
  readonly events: Record<string, EventCallback> = {};
  readonly speechEvents: Record<string, EventCallback> = {};
  readonly calls = {
    connect: 0,
    audio: [] as string[],
    end: 0,
    closed: 0,
    speechText: [] as string[],
    flush: 0,
    speechClosed: 0,
  };
  readonly openCalled = deferred();
  private audioWaiter: { target: number; d: Deferred } | null = null;
  private endWaiter: Deferred | null = null;
  private closeWaiter: Deferred | null = null;
  private speechTextWaiter: Deferred | null = null;
  private speechCloseWaiter: Deferred | null = null;
  private wss!: WebSocketServer;
  private wsBase = '';

  constructor(
    private readonly configured = true,
    private readonly autoBegin = true,
  ) {}

  private buildProvider(): Sarvam {
    const upstream = {
      on: (event: string, cb: EventCallback) => {
        this.events[event] = cb;
      },
      waitForOpen: () => {
        this.openCalled.resolve();
        if (this.autoBegin) this.events.message({ event: 'session.begin' });
        return Promise.resolve();
      },
      sendRealtimeAudioInput: (value: { audio: string }) => {
        this.calls.audio.push(value.audio);
        if (this.audioWaiter && this.calls.audio.length >= this.audioWaiter.target) {
          this.audioWaiter.d.resolve();
          this.audioWaiter = null;
        }
      },
      sendRealtimeEnd: () => {
        this.calls.end++;
        this.endWaiter?.resolve();
        this.endWaiter = null;
      },
      close: () => {
        this.calls.closed++;
        this.closeWaiter?.resolve();
        this.closeWaiter = null;
      },
    };
    const speech = {
      on: (event: string, cb: EventCallback) => {
        this.speechEvents[event] = cb;
      },
      convert: (text: string) => {
        this.calls.speechText.push(text);
      },
      flush: () => {
        this.calls.flush++;
        this.speechTextWaiter?.resolve();
        this.speechTextWaiter = null;
      },
      ping: () => {},
      close: () => {
        this.calls.speechClosed++;
        this.speechCloseWaiter?.resolve();
        this.speechCloseWaiter = null;
      },
    };
    return {
      connectStt: () => {
        this.calls.connect++;
        return Promise.resolve(upstream);
      },
      connectTts: () => Promise.resolve(speech),
    } as unknown as Sarvam;
  }

  async start(): Promise<this> {
    this.wss = installVoice(this.server, {
      provider: this.configured ? this.buildProvider() : null,
      userForToken: token => {
        if (token !== 'valid') throw new HttpError(401, 'Unauthorized');
        return 'user';
      },
      allowedOrigin: (_host, origin) => origin === LOCAL_ORIGIN,
    });
    await new Promise<void>(resolve => this.server.listen(0, LOOPBACK_HOST, resolve));
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('missing address');
    this.wsBase = loopbackWsUrl(address.port);
    return this;
  }

  async connect(path = '/api/voice/realtime', token = 'valid', origin = LOCAL_ORIGIN): Promise<WebSocket> {
    const ws = new WebSocket(`${this.wsBase}${path}`, { origin });
    await once(ws, 'open');
    ws.send(JSON.stringify({ token }));
    return ws;
  }

  waitForAudioCount(target: number): Promise<void> {
    if (this.calls.audio.length >= target) return Promise.resolve();
    const d = deferred();
    this.audioWaiter = { target, d };
    return d.promise;
  }

  waitForEnd(): Promise<void> {
    if (this.calls.end > 0) return Promise.resolve();
    this.endWaiter = deferred();
    return this.endWaiter.promise;
  }

  waitForUpstreamClose(): Promise<void> {
    if (this.calls.closed > 0) return Promise.resolve();
    this.closeWaiter = deferred();
    return this.closeWaiter.promise;
  }

  waitForSpeechFlush(): Promise<void> {
    if (this.calls.flush > 0) return Promise.resolve();
    this.speechTextWaiter = deferred();
    return this.speechTextWaiter.promise;
  }

  waitForSpeechClose(): Promise<void> {
    if (this.calls.speechClosed > 0) return Promise.resolve();
    this.speechCloseWaiter = deferred();
    return this.speechCloseWaiter.promise;
  }

  async close(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>(resolve => this.wss.close(() => resolve()));
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }
}

async function readMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  const [data] = await once(ws, 'message');
  return JSON.parse(data.toString()) as Record<string, unknown>;
}

test('realtime voice authenticates, forwards PCM and returns partial and final results', async () => {
  const app = await new VoiceTestRig().start();
  try {
    const bad = await app.connect('/api/voice/realtime', 'wrong');
    assert.match(String((await readMessage(bad)).message), /Authentication/);
    assert.equal(app.calls.connect, 0);

    const ws = await app.connect();
    assert.equal((await readMessage(ws)).event, 'ready');

    const vad = readMessage(ws);
    app.events.message({ event: 'vad.speech_end' });
    assert.equal((await vad).event, 'vad.speech_end');

    const warning = readMessage(ws);
    app.events.message({ event: 'error', is_fatal: false });
    assert.equal((await warning).event, 'warning');

    const audioArrived = app.waitForAudioCount(1);
    ws.send(Buffer.from([1, 2, 3, 4]));
    await audioArrived;
    assert.deepEqual(app.calls.audio, [Buffer.from([1, 2, 3, 4]).toString('base64')]);

    let next = readMessage(ws);
    app.events.message({ event: 'transcript.partial', utterance_idx: 0, text: 'two paneer' });
    assert.equal((await next).text, 'two paneer');

    next = readMessage(ws);
    app.events.message({ event: 'transcript.final', utterance_idx: 0, text: 'two paneer rolls' });
    assert.equal((await next).text, 'two paneer rolls');

    const endArrived = app.waitForEnd();
    ws.send(JSON.stringify({ event: 'end' }));
    await endArrived;
    assert.equal(app.calls.end, 1);

    next = readMessage(ws);
    app.events.message({ event: 'session.end' });
    assert.equal((await next).event, 'done');
  } finally {
    await app.close();
  }
});

test('recognition is not ready until Sarvam confirms session.begin', async () => {
  const app = await new VoiceTestRig(true, false).start();
  try {
    const ws = await app.connect();
    await app.openCalled.promise;
    let received = false;
    const ready = readMessage(ws).then(value => {
      received = true;
      return value;
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(received, false);
    app.events.message({ event: 'session.begin' });
    assert.equal((await ready).event, 'ready');
    ws.close();
  } finally {
    await app.close();
  }
});

test('streaming speech authenticates, forwards sentences and audio, and closes on interruption', async () => {
  const app = await new VoiceTestRig().start();
  try {
    const ws = await app.connect('/api/voice/tts');
    assert.equal((await readMessage(ws)).event, 'ready');

    const flushed = app.waitForSpeechFlush();
    ws.send(JSON.stringify({ event: 'text', text: 'Hello there.' }));
    await flushed;
    assert.deepEqual(app.calls.speechText, ['Hello there.']);
    assert.equal(app.calls.flush, 1);

    const next = readMessage(ws);
    app.speechEvents.message({ type: 'audio', data: { audio: 'AQID', content_type: 'audio/wav' } });
    assert.equal((await next).audio, 'AQID');

    const upstreamClosed = app.waitForSpeechClose();
    const closed = once(ws, 'close');
    ws.close();
    await Promise.all([closed, upstreamClosed]);
    assert.equal(app.calls.speechClosed, 1);
  } finally {
    await app.close();
  }
});

test('realtime connection accepts multiple turns and more than 30 seconds of audio', async () => {
  const app = await new VoiceTestRig().start();
  try {
    const ws = await app.connect();
    assert.equal((await readMessage(ws)).event, 'ready');
    const allReceived = app.waitForAudioCount(121);
    for (let i = 0; i < 121; i++) ws.send(Buffer.alloc(AUDIO_CHUNK_BYTES));
    await allReceived;
    assert.equal(app.calls.audio.length, 121);
    const next = readMessage(ws);
    app.events.message({ event: 'transcript.final', utterance_idx: 1, text: 'another turn' });
    assert.equal((await next).text, 'another turn');
    ws.close();
  } finally {
    await app.close();
  }
});

test('missing Sarvam credentials leave voice unavailable without connecting', async () => {
  const app = await new VoiceTestRig(false).start();
  try {
    const stt = await app.connect('/api/voice/realtime');
    assert.match(String((await readMessage(stt)).message), /not configured/);
    const tts = await app.connect('/api/voice/tts');
    assert.match(String((await readMessage(tts)).message), /not configured/);
    assert.equal(app.calls.connect, 0);
  } finally {
    await app.close();
  }
});

test('a user cannot start a second recording and disconnect releases the provider', async () => {
  const app = await new VoiceTestRig().start();
  try {
    const first = await app.connect();
    assert.equal((await readMessage(first)).event, 'ready');

    const second = await app.connect();
    assert.match(String((await readMessage(second)).message), /already in progress/);
    assert.equal(app.calls.connect, 1);

    const upstreamClosed = app.waitForUpstreamClose();
    const closed = once(first, 'close');
    first.close();
    await Promise.all([closed, upstreamClosed]);
    assert.equal(app.calls.closed, 1);

    const third = await app.connect();
    assert.equal((await readMessage(third)).event, 'ready');
    const error = readMessage(third);
    third.send(Buffer.from([1, 2, 3]));
    assert.match(String((await error).message), /invalid audio/);
    assert.equal(app.calls.audio.length, 0);
  } finally {
    await app.close();
  }
});
