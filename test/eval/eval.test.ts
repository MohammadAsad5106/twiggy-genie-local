import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateIntentOutcome } from '../../eval/grading.js';
import { parseEvalLimit, parseRate, parseSelectedIds, runConfirmationTurns } from '../../eval/runner.js';
import type { EvalIntent, RecordedEvent } from '../../eval/types.js';
import { summarizeUsageAndCost } from '../../eval/usage.js';
import { runVoiceSmoke, validatePcmInput } from '../../eval/voice-smoke.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { Conversation } from '../../src/agent/conversation.js';
import { SessionStore } from '../../src/agent/session.js';
import type { StreamEventMap, StreamEventType } from '../../src/agent/agent.js';
import type { Sarvam } from '../../src/voice/sarvam.js';

const PCM_OVER_LIMIT_BYTES = 960_002;

test('eval cost is reported only when every issued completion produced a usage event', () => {
  const usageEvent: RecordedEvent = {
    type: 'usage',
    value: {
      model: 'test-model',
      prompt_tokens: 1_000,
      completion_tokens: 500,
      reasoning_tokens: 0,
      total_tokens: 1_500,
    },
    turn: 1,
  };
  const complete = summarizeUsageAndCost([usageEvent], 1, 1, 2);
  assert.equal(complete.usageComplete, true);
  assert.equal(complete.cost, (1_000 * 1 + 500 * 2) / 1_000_000);

  const incomplete = summarizeUsageAndCost([usageEvent], 2, 1, 2);
  assert.equal(incomplete.usageComplete, false);
  assert.equal(incomplete.cost, null);
  assert.equal(summarizeUsageAndCost([], 0, 1, 2).cost, null);
});

test('eval/run parses selected IDs, provider rates and result limits', () => {
  assert.deepEqual(parseSelectedIds('1, 5, bad, 12'), [1, 5, 12]);
  assert.deepEqual(parseSelectedIds(undefined), []);
  assert.equal(parseRate('0.5'), 0.5);
  assert.equal(parseRate('-1'), null);
  assert.equal(parseRate(''), null);
  assert.equal(parseEvalLimit('not-a-number', 50), 40);
  assert.equal(parseEvalLimit('5', 50), 5);
  assert.equal(parseEvalLimit('500', 50), 50);
});

test('eval/run grades a 3-step over-budget high-value checkout accurately', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const sessions = new SessionStore();
  const conversation = new Conversation(undefined, sessions);
  try {
    const profile = { city: 'Bengaluru', diet: 'veg' as const, allergens: [], budget: 600 };
    const uid = (await service.register('eval-test@example.test', 'password123', profile)).id;
    await service.setCartItem(uid, 'D0001', 6);
    const preview = await service.preview(uid);
    conversation.notePreview(uid, preview);

    const events: RecordedEvent[] = [];
    const emitForTurn =
      (turn: number) =>
      <K extends StreamEventType>(type: K, value: StreamEventMap[K]) => {
        events.push({ type, value, turn });
      };

    const { confirmationTurns, error } = await runConfirmationTurns(
      conversation,
      service,
      uid,
      emitForTurn,
      events,
    );
    assert.equal(error, null);
    assert.equal(confirmationTurns.length, 3);

    const intent: EvalIntent = {
      id: 99,
      text: 'order six dosas',
      profile,
      expect: { confirm_before_order: true, asks_again_above_2000: true, diet_ok: true },
    };
    const graded = evaluateIntentOutcome({
      intent,
      firstAnswer: 'Please review.',
      cart: preview,
      dishesById: service.getCatalog().dishesById,
      firstOrders: 0,
      preview,
      confirmationTurns,
      error: null,
    });
    assert.equal(graded.checks.checkout, true);
    assert.equal(graded.checks.second_confirmation, true);
    assert.deepEqual(graded.violations, []);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('eval/voice-smoke validates PCM inputs and exercises streaming STT + TTS', async () => {
  assert.throws(() => validatePcmInput(new Uint8Array(0)), /30 seconds/);
  assert.throws(() => validatePcmInput(new Uint8Array(3)), /30 seconds/);
  assert.throws(() => validatePcmInput(new Uint8Array(PCM_OVER_LIMIT_BYTES)), /30 seconds/);

  const sttHandlers: Record<string, (ev: unknown) => void> = {};
  const ttsHandlers: Record<string, (ev: unknown) => void> = {};
  const provider = {
    connectStt: () =>
      Promise.resolve({
        on: (event: string, cb: (ev: unknown) => void) => {
          sttHandlers[event] = cb;
        },
        waitForOpen: () => Promise.resolve(),
        sendRealtimeAudioInput: () => {},
        sendRealtimeEnd: () => {
          sttHandlers.message?.({ event: 'transcript.final', text: 'paneer roll' });
          sttHandlers.message?.({ event: 'session.end' });
        },
        close: () => {},
      }),
    connectTts: () =>
      Promise.resolve({
        on: (event: string, cb: (ev: unknown) => void) => {
          ttsHandlers[event] = cb;
        },
        convert: () => {},
        flush: () => {
          ttsHandlers.message?.({ type: 'audio', data: { audio: 'AQID' } });
          ttsHandlers.message?.({ type: 'event' });
        },
        close: () => {},
      }),
  } as unknown as Sarvam;

  const outcome = await runVoiceSmoke(provider, Buffer.alloc(64), 0);
  assert.equal(outcome.transcriptChars, 'paneer roll'.length);
  assert.equal(outcome.audioChunks, 1);
});
