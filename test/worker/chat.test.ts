import test from 'node:test';
import assert from 'node:assert/strict';
import type { Emit } from '../../src/agent/stream.js';
import { runChatTurn } from '../../src/app-actions.js';
import { callWorker, registerWorkerUser, startWorkerHarness } from './support.js';

test('worker chat runs the shared turn and streams text then done', async () => {
  const harness = await startWorkerHarness({
    runAgent: async (_service, _uid, _message, emit) => {
      emit('text', 'Here are the dosa options.');
    },
  });
  try {
    const token = await registerWorkerUser(harness, 'worker-chat@example.com');

    const invalid = await callWorker(harness, {
      method: 'POST',
      path: '/api/chat',
      token,
      body: {},
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.body, { error: 'Invalid message' });

    const routed = await callWorker(harness, {
      method: 'POST',
      path: '/api/chat',
      token,
      body: { message: 'Find dosa' },
      chatId: 'page-1',
    });
    assert.equal(routed.kind, 'chat');
    assert.equal(routed.outcome.type, 'chat');
    if (routed.outcome.type !== 'chat') return;

    const events: Array<{ type: string; value: unknown }> = [];
    const emit: Emit = (type, value) => {
      events.push({ type, value });
    };
    await runChatTurn(
      harness.runtime,
      routed.outcome.uid,
      routed.outcome.message,
      emit,
      new AbortController().signal,
    );
    assert.deepEqual(events.map(event => event.type), ['text', 'done']);
  } finally {
    await harness.close();
  }
});

test('worker chat rejects a concurrent turn with 409', async () => {
  let releaseTurn: (() => void) | undefined;
  let turnStarted: (() => void) | undefined;
  const started = new Promise<void>(resolve => {
    turnStarted = resolve;
  });
  const blocked = new Promise<void>(resolve => {
    releaseTurn = resolve;
  });

  const harness = await startWorkerHarness({
    runAgent: async (_service, _uid, _message, emit) => {
      turnStarted?.();
      await blocked;
      emit('text', 'Done.');
    },
  });
  try {
    const token = await registerWorkerUser(harness, 'worker-lock@example.com');
    const user = await harness.runtime.service.authenticateToken(token);

    const turn = runChatTurn(harness.runtime, user.id, 'Find dosa', () => undefined, new AbortController().signal);
    await started;

    const concurrent = await callWorker(harness, {
      method: 'POST',
      path: '/api/chat',
      token,
      body: { message: 'Second' },
    });
    assert.equal(concurrent.status, 409);
    assert.deepEqual(concurrent.body, { error: 'A response is already in progress for this order' });

    releaseTurn?.();
    await turn;
  } finally {
    releaseTurn?.();
    await harness.close();
  }
});
