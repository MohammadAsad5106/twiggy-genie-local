import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../../src/errors.js';
import {
  isSttUpstreamMessage,
  markSttReadyIfPossible,
  resolveVoiceAuth,
  startVoiceSession,
  voiceErrorLine,
  type SttReadinessState,
  type VoiceClientConnection,
  type VoiceLogger,
  type VoiceProvider,
  type VoiceSessionOptions,
  type VoiceUpstream,
} from '../../src/voice/voice-core.js';

type Frame = Record<string, unknown>;

function tick(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

class FakeClient implements VoiceClientConnection {
  readonly sent: Frame[] = [];
  closed = false;
  private messageHandler: ((data: unknown) => void) | null = null;
  private closeHandler: (() => void) | null = null;

  send(data: string | Uint8Array): void {
    assert.equal(typeof data, 'string');
    this.sent.push(JSON.parse(String(data)) as Frame);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeHandler?.();
  }

  onMessage(handler: (data: unknown) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  onError(): void {}

  deliver(data: unknown): void {
    this.messageHandler?.(data);
  }
}

class FakeUpstream implements VoiceUpstream {
  readonly frames: Frame[] = [];
  closed = false;
  waitForOpen?: () => Promise<void>;
  private messageHandler: ((data: unknown) => void) | null = null;
  private closeHandler: (() => void) | null = null;
  private errorHandler: ((error: unknown) => void) | null = null;

  send(data: string | Uint8Array): void {
    assert.equal(typeof data, 'string');
    this.frames.push(JSON.parse(String(data)) as Frame);
  }

  close(): void {
    this.closed = true;
  }

  onMessage(handler: (data: unknown) => void): void {
    this.messageHandler = handler;
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }

  onError(handler: (error: unknown) => void): void {
    this.errorHandler = handler;
  }

  emit(value: unknown): void {
    this.messageHandler?.(value);
  }

  emitError(error: unknown): void {
    this.errorHandler?.(error);
  }

  emitClose(): void {
    this.closeHandler?.();
  }
}

function provider(overrides: Partial<VoiceProvider>): VoiceProvider {
  return {
    async connectStt() {
      throw new Error('unexpected STT connect');
    },
    async connectTts() {
      throw new Error('unexpected TTS connect');
    },
    ...overrides,
  };
}

/** Voice log sink for the cases that assert protocol frames only. */
const ignoreVoiceLog: VoiceLogger = (context, error) => {
  void context;
  void error;
};

function sessionOptions(
  kind: VoiceSessionOptions['kind'],
  voiceProvider: VoiceProvider,
  log?: VoiceLogger,
  userForToken?: (token: string) => string | Promise<string>,
): VoiceSessionOptions {
  return {
    kind,
    provider: voiceProvider,
    userForToken: userForToken ?? (() => 'user'),
    activeSet: new Set<string>(),
    log: log ?? ignoreVoiceLog,
  };
}

test('readiness needs both an open socket and session.begin, then notifies once', () => {
  const state: SttReadinessState = { ready: false, opened: false, begun: false };
  let notified = 0;
  const notify = () => {
    notified += 1;
  };

  markSttReadyIfPossible(state, () => false, notify);
  assert.equal(notified, 0);

  state.begun = true;
  markSttReadyIfPossible(state, () => false, notify);
  assert.equal(notified, 0);

  state.opened = true;
  markSttReadyIfPossible(state, () => false, notify);
  assert.equal(state.ready, true);
  assert.equal(notified, 1);

  markSttReadyIfPossible(state, () => false, notify);
  assert.equal(notified, 1);
});

test('readiness never notifies a closed session', () => {
  const state: SttReadinessState = { ready: false, opened: true, begun: true };
  let notified = 0;
  markSttReadyIfPossible(state, () => true, () => {
    notified += 1;
  });
  assert.equal(notified, 0);
  assert.equal(state.ready, false);
});

test('upstream frame guards reject malformed provider frames', () => {
  assert.equal(isSttUpstreamMessage({ event: 'session.begin' }), true);
  assert.equal(isSttUpstreamMessage({ event: 42 }), false);
  assert.equal(isSttUpstreamMessage({ event: 'transcript.final', text: 7 }), false);
  assert.equal(isSttUpstreamMessage('{}'), false);
});

test('voice error lines keep the context label and the failure message', () => {
  assert.equal(
    voiceErrorLine('auth', new Error('database offline')),
    '[voice:auth] database offline',
  );
  assert.equal(voiceErrorLine('tts', 'plain text'), '[voice:tts] plain text');
  assert.equal(voiceErrorLine('cleanup', { code: 1 }), '[voice:cleanup] {"code":1}');
});

test('resolveVoiceAuth treats only HttpError 401 as an auth failure', async () => {
  const logged: Array<{ context: string; error: unknown }> = [];
  const log: VoiceLogger = (context, error) => {
    logged.push({ context, error });
  };
  const base = {
    providerAvailable: true,
    activeSet: new Set<string>(),
    busyMessage: 'A recording is already in progress',
    log,
  };

  assert.deepEqual(
    await resolveVoiceAuth('bad', {
      ...base,
      userForToken: () => {
        throw new HttpError(401, 'Unauthorized');
      },
    }),
    { ok: false, message: 'Authentication required' },
  );
  assert.equal(logged.length, 0);

  const outage = new Error('database offline');
  assert.deepEqual(
    await resolveVoiceAuth('valid', {
      ...base,
      userForToken: () => {
        throw outage;
      },
    }),
    { ok: false, message: 'Voice authentication temporarily unavailable' },
  );
  assert.deepEqual(logged, [{ context: 'auth', error: outage }]);

  assert.deepEqual(await resolveVoiceAuth('valid', { ...base, userForToken: () => 'user' }), {
    ok: true,
    uid: 'user',
  });
  assert.deepEqual(await resolveVoiceAuth('valid', { ...base, userForToken: () => '' }), {
    ok: false,
    message: 'Authentication required',
  });
  assert.deepEqual(
    await resolveVoiceAuth('valid', { ...base, providerAvailable: false, userForToken: () => 'user' }),
    { ok: false, message: 'Voice is unavailable: not configured' },
  );
  assert.deepEqual(
    await resolveVoiceAuth('valid', {
      ...base,
      activeSet: new Set(['user']),
      userForToken: () => 'user',
    }),
    { ok: false, message: 'A recording is already in progress' },
  );
});

test('shared session drives realtime recognition through fake sockets', async () => {
  const client = new FakeClient();
  const upstream = new FakeUpstream();
  upstream.waitForOpen = async () => {
    await tick();
  };
  let connects = 0;
  startVoiceSession(
    client,
    sessionOptions('realtime', provider({
      async connectStt() {
        connects += 1;
        return upstream;
      },
    })),
  );

  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();
  assert.equal(connects, 1);
  assert.deepEqual(client.sent, []);

  upstream.emit({ event: 'session.begin' });
  await tick();
  assert.deepEqual(client.sent, [{ event: 'ready' }]);

  client.deliver(Buffer.from([1, 2, 3, 4]));
  assert.deepEqual(upstream.frames.at(-1), {
    event: 'audio_input',
    audio: Buffer.from([1, 2, 3, 4]).toString('base64'),
  });

  upstream.emit({ event: 'transcript.partial', utterance_idx: 0, text: 'two paneer' });
  assert.deepEqual(client.sent.at(-1), {
    event: 'transcript.partial',
    text: 'two paneer',
    utterance_idx: 0,
  });

  upstream.emit({ event: 'vad.speech_start', utterance_idx: 1 });
  assert.deepEqual(client.sent.at(-1), { event: 'vad.speech_start', utterance_idx: 1 });

  upstream.emit({ event: 'session.end' });
  assert.deepEqual(client.sent.at(-1), { event: 'done' });
  assert.equal(client.closed, true);
  assert.equal(upstream.closed, true);
});

test('shared session rejects invalid audio before forwarding it', async () => {
  const client = new FakeClient();
  const upstream = new FakeUpstream();
  upstream.waitForOpen = () => Promise.resolve();
  startVoiceSession(client, sessionOptions('realtime', provider({ async connectStt() { return upstream; } })));
  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();
  upstream.emit({ event: 'session.begin' });
  await tick();

  client.deliver(Buffer.from([1, 2, 3]));
  assert.deepEqual(client.sent.at(-1), { event: 'error', message: 'Recording contains invalid audio' });
  assert.deepEqual(upstream.frames, []);
});

test('shared session reports an unexpected auth lookup as temporarily unavailable', async () => {
  const client = new FakeClient();
  const logged: string[] = [];
  startVoiceSession(
    client,
    sessionOptions(
      'realtime',
      provider({ async connectStt() { throw new Error('should not connect'); } }),
      (context, error) => {
        logged.push(`${context}:${error instanceof Error ? error.message : String(error)}`);
      },
      () => {
        throw new Error('database offline');
      },
    ),
  );

  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();
  assert.deepEqual(client.sent, [
    { event: 'error', message: 'Voice authentication temporarily unavailable' },
  ]);
  assert.deepEqual(logged, ['auth:database offline']);
  assert.equal(client.closed, true);
});

test('shared session drives streaming speech and logs provider error frames', async () => {
  const client = new FakeClient();
  const upstream = new FakeUpstream();
  const logged: string[] = [];
  startVoiceSession(
    client,
    sessionOptions(
      'tts',
      provider({ async connectTts() { return upstream; } }),
      (context, error) => {
        logged.push(`${context}:${String(error)}`);
      },
    ),
  );

  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();
  assert.deepEqual(client.sent, [{ event: 'ready' }]);

  client.deliver(JSON.stringify({ event: 'text', text: 'Hello there.' }));
  assert.deepEqual(upstream.frames, [
    { type: 'text', data: { text: 'Hello there.' } },
    { type: 'flush' },
  ]);

  upstream.emit({ type: 'audio', data: { audio: 'AQID' } });
  assert.deepEqual(client.sent.at(-1), { event: 'audio', audio: 'AQID' });

  upstream.emit({ type: 'event' });
  assert.deepEqual(client.sent.at(-1), { event: 'flushed' });

  upstream.emit({ type: 'error', data: { message: 'boom' } });
  assert.deepEqual(client.sent.at(-1), {
    event: 'error',
    message: 'Speech synthesis is unavailable',
  });
  assert.ok(logged.some(line => line.startsWith('tts:provider error frame')));
  assert.equal(client.closed, true);
});

test('shared session logs fatal recognition error frames before failing', async () => {
  const client = new FakeClient();
  const upstream = new FakeUpstream();
  upstream.waitForOpen = () => Promise.resolve();
  const logged: string[] = [];
  startVoiceSession(
    client,
    sessionOptions(
      'realtime',
      provider({ async connectStt() { return upstream; } }),
      (context, error) => {
        logged.push(`${context}:${String(error)}`);
      },
    ),
  );
  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();
  upstream.emit({ event: 'session.begin' });
  await tick();

  upstream.emit({ event: 'error', is_fatal: true, status_code: 429 });
  assert.deepEqual(client.sent.at(-1), {
    event: 'error',
    message: 'Voice provider rate limit reached',
  });
  assert.ok(logged.some(line => line.startsWith('stt:provider error frame')));
});

test('shared session logs provider socket errors instead of swallowing them', async () => {
  const client = new FakeClient();
  const upstream = new FakeUpstream();
  const logged: string[] = [];
  startVoiceSession(
    client,
    sessionOptions(
      'tts',
      provider({ async connectTts() { return upstream; } }),
      (context, error) => {
        logged.push(`${context}:${error instanceof Error ? error.message : String(error)}`);
      },
    ),
  );
  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();

  const failure = new Error('upstream exploded');
  upstream.emitError(failure);
  assert.deepEqual(client.sent.at(-1), {
    event: 'error',
    message: 'Speech synthesis is unavailable',
  });
  assert.ok(logged.includes('tts:upstream exploded'));
});

test('shared session fails the client when the provider closes the socket', async () => {
  const client = new FakeClient();
  const upstream = new FakeUpstream();
  startVoiceSession(
    client,
    sessionOptions('tts', provider({ async connectTts() { return upstream; } })),
  );
  client.deliver(JSON.stringify({ token: 'valid' }));
  await tick();
  assert.deepEqual(client.sent, [{ event: 'ready' }]);

  upstream.emitClose();
  assert.deepEqual(client.sent.at(-1), {
    event: 'error',
    message: 'Speech connection closed',
  });
  assert.equal(client.closed, true);
  assert.equal(upstream.closed, true);
});
