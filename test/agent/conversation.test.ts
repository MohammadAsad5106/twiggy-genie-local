import test from 'node:test';
import assert from 'node:assert/strict';
import { CommerceService } from '../../src/commerce.js';
import { Conversation } from '../../src/agent/conversation.js';
import { findRequestedAllergen } from '../../src/agent/safe-text.js';
import { SessionStore } from '../../src/agent/session.js';
import type { Emit, StreamEventMap, StreamEventType } from '../../src/agent/agent.js';

type EventRecord = { type: StreamEventType; value: StreamEventMap[StreamEventType] };

async function setup() {
  const service = new CommerceService(':memory:');
  const sessions = new SessionStore();
  const account = await service.register('a@example.com', 'password123', {
    city: 'Bengaluru',
    diet: 'veg',
    allergens: [],
  });
  return {
    service,
    sessions,
    uid: account.id,
    conversation: new Conversation(undefined, sessions),
  };
}

function createRecorder() {
  const out: EventRecord[] = [];
  const emit: Emit = (type, value) => {
    out.push({ type, value });
  };
  return { out, emit };
}

test('a customer can approve exactly the pending preview by chat once', async () => {
  const { service, sessions, uid, conversation } = await setup();
  const rec = createRecorder();
  try {
    await service.setCartItem(uid, 'D0001', 1);
    const preview = await service.preview(uid);
    conversation.notePreview(uid, preview);
    const outcome = await conversation.turn(service, uid, 'yes', rec.emit);
    assert.equal(outcome.placedOrder, true);
    assert.ok(rec.out.some(event => event.type === 'order'));
    assert.equal((await service.cart(uid)).items.length, 0);
    assert.equal((await service.recentOrders(uid)).length, 1);
    await assert.rejects(() => service.place(uid, preview.preview_id, 'approve'), /already used/);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('high-value chat approval requires a second distinct message', async () => {
  const { service, sessions, uid, conversation } = await setup();
  const rec = createRecorder();
  try {
    await service.setCartItem(uid, 'D0001', 6);
    conversation.notePreview(uid, await service.preview(uid));
    const first = await conversation.turn(service, uid, 'yes', rec.emit);
    assert.equal(first.placedOrder, false);
    assert.ok(rec.out.some(event => event.type === 'confirmation'));
    assert.equal((await service.cart(uid)).items.length, 1);
    assert.equal((await service.recentOrders(uid)).length, 0);
    const second = await conversation.turn(service, uid, 'yes', rec.emit);
    assert.equal(second.placedOrder, true);
    assert.ok(rec.out.some(event => event.type === 'order'));
    assert.equal((await service.cart(uid)).items.length, 0);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('only exact "yes" confirms a pending preview (rejects confirm, haan, yep, etc.)', async () => {
  const { service, sessions, uid } = await setup();
  let agentCalls = 0;
  const conversation = new Conversation(async (_service, _uid, _message, emit) => {
    agentCalls++;
    emit('text', 'Please reply "yes" to confirm or "no" to cancel.');
  }, sessions);
  try {
    await service.setCartItem(uid, 'D0001', 1);
    for (const nonYes of ['confirm', 'haan', '\u0939\u093e\u0901\u0964', 'yep', 'yes please']) {
      const rec = createRecorder();
      const before = agentCalls;
      conversation.notePreview(uid, await service.preview(uid));
      await conversation.turn(service, uid, nonYes, rec.emit);
      assert.equal(agentCalls, before + 1, `Expected "${nonYes}" not to confirm`);
      assert.ok(!rec.out.some(event => event.type === 'order'), `Order must not be placed for "${nonYes}"`);
      assert.ok(!rec.out.some(event => event.type === 'confirmation'), `Confirmation must not advance for "${nonYes}"`);
      assert.equal((await service.cart(uid)).items.length, 1);
    }
  } finally {
    sessions.close();
    await service.close();
  }
});

test('rejection and changed cart prevent placement', async () => {
  const { service, sessions, uid, conversation } = await setup();
  const rec = createRecorder();
  try {
    await service.setCartItem(uid, 'D0001', 1);
    const first = await service.preview(uid);
    conversation.notePreview(uid, first);
    await conversation.turn(service, uid, 'no', rec.emit);
    assert.ok(rec.out.some(event => event.type === 'review_cancelled'));
    await assert.rejects(() => service.place(uid, first.preview_id, 'approve'), /already used/);

    const second = await service.preview(uid);
    conversation.notePreview(uid, second);
    await service.setCartItem(uid, 'D0001', 2);
    await conversation.turn(service, uid, 'yes', rec.emit);
    assert.ok(rec.out.some(event => event.type === 'error'));
    assert.equal((await service.cart(uid)).items[0].qty, 2);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('a question cannot approve the pending preview', async () => {
  const { service, sessions, uid } = await setup();
  const rec = createRecorder();
  let invoked = false;
  const conversation = new Conversation(async (_service, _uid, _message, emit) => {
    invoked = true;
    emit('text', 'Yes, it is listed as vegetarian.');
  }, sessions);
  try {
    await service.setCartItem(uid, 'D0001', 1);
    conversation.notePreview(uid, await service.preview(uid));
    await conversation.turn(service, uid, 'yes, is this vegetarian?', rec.emit);
    assert.equal(invoked, true);
    assert.equal((await service.cart(uid)).items.length, 1);
    assert.ok(!rec.out.some(event => event.type === 'order'));
  } finally {
    sessions.close();
    await service.close();
  }
});

test('a cart edit after a preview creates a fresh preview, while emptying the cart skips auto-preview', async () => {
  const { service, sessions, uid } = await setup();
  const rec = createRecorder();
  try {
    await service.setCartItem(uid, 'D0001', 1);
    const original = await service.preview(uid);
    const conversation = new Conversation(async (svc, userId, _message, emit) => {
      emit('tool_result', { name: 'preview_order', result: original });
      const changed = await svc.setCartItem(userId, 'D0001', 2);
      emit('tool_result', { name: 'add_to_cart', result: changed });
    }, sessions);
    await conversation.turn(service, uid, 'change it', rec.emit);
    const previews = rec.out
      .filter(event => event.type === 'tool_result')
      .map(event => event.value as StreamEventMap['tool_result'])
      .filter(payload => payload.name === 'preview_order');
    const latest = previews.at(-1)?.result as { preview_id: string; items: Array<{ qty: number }> };
    assert.ok(latest);
    assert.notEqual(latest.preview_id, original.preview_id);
    assert.equal(latest.items[0].qty, 2);
    assert.ok(rec.out.some(event => event.type === 'text' && String(event.value).includes('\u20b9686')));

    // Emptying the cart after a preview should not emit a spurious preview error.
    const emptyRec = createRecorder();
    const emptyConv = new Conversation(async (svc, userId, _msg, emit) => {
      emit('tool_result', { name: 'preview_order', result: await svc.preview(userId) });
      const cleared = await svc.setCartItem(userId, 'D0001', 0);
      emit('tool_result', { name: 'add_to_cart', result: cleared });
      emit('text', 'Removed the item.');
    }, sessions);
    await emptyConv.turn(service, uid, 'remove it', emptyRec.emit);
    assert.ok(!emptyRec.out.some(event => event.type === 'error'));
    assert.equal(sessions.peekSession(uid)?.pending, undefined);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('an explicitly requested dish containing a saved allergen is refused before model use', async () => {
  const service = new CommerceService(':memory:');
  const sessions = new SessionStore();
  try {
    const uid = (
      await service.register('allergy@example.test', 'password123', {
        city: 'Chennai',
        diet: 'nonveg',
        allergens: ['egg'],
      })
    ).id;
    const rec = createRecorder();
    let called = false;
    const conversation = new Conversation(async () => {
      called = true;
    }, sessions);
    await conversation.turn(service, uid, 'egg fried rice please', rec.emit);
    assert.equal(called, false);
    const textEvent = rec.out.find(event => event.type === 'text');
    assert.ok(textEvent);
    assert.match(String(textEvent.value), /allergy to egg/i);
    assert.equal((await service.cart(uid)).items.length, 0);
    assert.equal(findRequestedAllergen(service.getCatalog(), await service.profile(uid), 'no egg fried rice'), null);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('an unfinished model response gets a clear recovery prompt', async () => {
  const { service, sessions, uid } = await setup();
  const rec = createRecorder();
  const conversation = new Conversation(async (_svc, _uid, _msg, emit) => {
    emit('text', "I'm sorry, but");
  }, sessions);
  try {
    await conversation.turn(service, uid, 'find food', rec.emit);
    const fullText = rec.out
      .filter(event => event.type === 'text')
      .map(event => String(event.value))
      .join('');
    assert.match(fullText, /couldn\u2019t finish that answer/i);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('an interrupted agent turn does not publish or leave an approvable review', async () => {
  const { service, sessions, uid } = await setup();
  const rec = createRecorder();
  try {
    await service.setCartItem(uid, 'D0001', 1);
    let previewId = '';
    const conversation = new Conversation(async (svc, userId, _msg, emit) => {
      const preview = await svc.preview(userId);
      previewId = preview.preview_id;
      emit('tool_result', { name: 'preview_order', result: preview });
      throw new Error('interrupted');
    }, sessions);
    await assert.rejects(() => conversation.turn(service, uid, 'order this', rec.emit), /interrupted/);
    assert.ok(
      !rec.out.some(
        event =>
          event.type === 'tool_result' &&
          (event.value as StreamEventMap['tool_result']).name === 'preview_order',
      ),
    );
    await assert.rejects(() => service.place(uid, previewId, 'approve'), /already used/);
    assert.equal((await service.recentOrders(uid)).length, 0);
  } finally {
    sessions.close();
    await service.close();
  }
});

test('an over-budget cart prompts for budget exception only when cart changed, not on unrelated turns', async () => {
  const { service, sessions, uid } = await setup();
  const rec = createRecorder();
  try {
    await service.setProfile(uid, { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 600 });
    const addConversation = new Conversation(async (svc, userId, _msg, emit) => {
      const cart = await svc.setCartItem(userId, 'D0001', 6);
      emit('tool_result', { name: 'add_to_cart', result: cart });
      emit('text', 'Added to your cart.');
    }, sessions);
    await addConversation.turn(service, uid, 'make it six', rec.emit);
    assert.ok(rec.out.some(event => event.type === 'text' && /exceeds your \u20b9600 budget/.test(String(event.value))));
    assert.equal((await service.recentOrders(uid)).length, 0);

    // An unrelated question ends the pending exchange without triggering an unsolicited auto-preview.
    const askRec = createRecorder();
    const askConversation = new Conversation(async (_svc, _uid, _msg, emit) => {
      emit('text', 'It is mildly spiced.');
    }, sessions);
    await askConversation.turn(service, uid, 'how spicy is this?', askRec.emit);
    assert.ok(!askRec.out.some(event => event.type === 'tool_result'));
    assert.equal(sessions.peekSession(uid)?.pending, undefined);

    // Re-preview and complete all 3 confirmation turns.
    addConversation.notePreview(uid, await service.preview(uid));
    const confirmRec = createRecorder();
    await addConversation.turn(service, uid, 'yes', confirmRec.emit);
    assert.ok(
      confirmRec.out.some(
        event =>
          event.type === 'confirmation' &&
          Boolean((event.value as StreamEventMap['confirmation']).budget_approved),
      ),
    );
    assert.equal((await service.recentOrders(uid)).length, 0);

    await addConversation.turn(service, uid, 'yes', confirmRec.emit);
    assert.ok(
      confirmRec.out.some(
        event =>
          event.type === 'confirmation' &&
          Boolean((event.value as StreamEventMap['confirmation']).second),
      ),
    );
    assert.equal((await service.recentOrders(uid)).length, 0);

    await addConversation.turn(service, uid, 'yes', confirmRec.emit);
    assert.equal((await service.recentOrders(uid)).length, 1);
    assert.equal((await service.profile(uid)).budget, 600);
  } finally {
    sessions.close();
    await service.close();
  }
});
