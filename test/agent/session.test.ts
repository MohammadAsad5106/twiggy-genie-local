import test from 'node:test';
import assert from 'node:assert/strict';
import { chat, type Emit, type StreamEventMap, type StreamEventType } from '../../src/agent/agent.js';
import { Conversation } from '../../src/agent/conversation.js';
import { IDLE_MS, SessionStore } from '../../src/agent/session.js';
import type { Profile } from '../../src/catalog.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService, type Cart, type Preview } from '../../src/commerce.js';
import { jsonHeaders, registerAt, startTestServer } from '../support/http.js';
import { createMemoryDatabase } from '../support/memory-db.js';

type EventRecord = { type: StreamEventType; value: StreamEventMap[StreamEventType] };
const EXPECTED_IDLE_MS = 15 * 60 * 1_000;
const TEST_LLM_CONFIG = { key: 'fake', model: undefined, base: undefined, custom: false };

async function setup() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const sessions = new SessionStore();
  const uid = (
    await service.register('test@example.com', 'password123', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    })
  ).id;
  const events: EventRecord[] = [];
  const emit: Emit = (type, value) => {
    events.push({ type, value });
  };
  const conversation = new Conversation(() => Promise.reject(new Error('Unexpected model call')), sessions);
  return { db, uid, service, sessions, conversation, emit, events };
}

test('15 minute idle timeout slides with activity and drops chat and approval together', async t => {
  const { db, service, sessions, conversation, uid } = await setup();
  try {
    await service.setCartItem(uid, 'D0001', 1);
    const preview = await service.preview(uid);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
    assert.equal(IDLE_MS, EXPECTED_IDLE_MS);
    sessions.recordExternalTurn(uid, 'old question', 'old response');
    conversation.notePreview(uid, preview);
    t.mock.timers.tick(EXPECTED_IDLE_MS - 1);
    assert.equal(sessions.touchSession(uid).messages.length, 2);
    t.mock.timers.tick(100);
    assert.ok(sessions.peekSession(uid)?.pending);
    t.mock.timers.tick(EXPECTED_IDLE_MS);
    assert.equal(sessions.peekSession(uid), undefined);
    assert.deepEqual(sessions.touchSession(uid).messages, []);
    assert.equal(sessions.peekSession(uid)?.pending, undefined);
    t.mock.timers.reset();
    assert.equal((await service.cart(uid)).items.length, 1);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('switching to a fresh page isolates memory and never clears another account', async () => {
  const { db, sessions, uid } = await setup();
  try {
    sessions.touchSession(uid, 'first');
    sessions.recordExternalTurn(uid, 'test', 'reply');
    sessions.recordExternalTurn('other', 'independent', 'reply');
    assert.equal(sessions.touchSession(uid, 'first').messages.length, 2);
    assert.deepEqual(sessions.touchSession(uid, 'second').messages, []);
    sessions.clearSession(uid);
    assert.equal(sessions.peekSession('other')?.messages.length, 2);
  } finally {
    sessions.close();
    await db.close();
  }
});

/** Record one external turn, review one dosa and confirm it through the conversation. */
async function placeThroughConversation(
  service: CommerceService,
  uid: string,
  sessions: SessionStore,
  conversation: Conversation,
  emit: Emit,
): Promise<void> {
  sessions.recordExternalTurn(uid, 'Mysore Masala Dosa', 'Added.');
  await service.setCartItem(uid, 'D0001', 1);
  conversation.notePreview(uid, await service.preview(uid));
  await conversation.turn(service, uid, 'yes', emit);
}

test('checkout clears the conversation so a vague request cannot rebuild it', async () => {
  const { db, service, sessions, uid, conversation, emit, events } = await setup();
  try {
    await placeThroughConversation(service, uid, sessions, conversation, emit);
    assert.deepEqual(sessions.peekSession(uid)?.messages, []);
    assert.equal(sessions.peekSession(uid)?.pending, undefined);

    const originalRecentOrders = service.recentOrders.bind(service);
    service.recentOrders = () => {
      throw new Error('History must not be queried');
    };
    await conversation.turn(service, uid, 'Order me something.', emit);
    assert.match(String(events.at(-1)?.value), /What kind/);
    assert.equal((await service.cart(uid)).items.length, 0);
    service.recentOrders = originalRecentOrders;
  } finally {
    sessions.close();
    await db.close();
  }
});

test('history and repeat last order still work after checkout without leaking dish names', async () => {
  const { db, service, sessions, uid, conversation, emit, events } = await setup();
  try {
    await placeThroughConversation(service, uid, sessions, conversation, emit);

    await conversation.turn(service, uid, 'What did I order last time?', emit);
    assert.match(String(events.at(-1)?.value), /Mysore Masala Dosa/);
    assert.doesNotMatch(JSON.stringify(sessions.peekSession(uid)?.messages ?? []), /Dosa/);

    await conversation.turn(service, uid, 'repeat my last order', emit);
    assert.equal((await service.cart(uid)).items[0].dish_id, 'D0001');
    assert.equal((await service.recentOrders(uid, 5)).length, 1);
    assert.ok(sessions.peekSession(uid)?.pending);

    await conversation.turn(service, uid, 'yes', emit);
    assert.equal((await service.recentOrders(uid, 5)).length, 2);
    assert.deepEqual(sessions.peekSession(uid)?.messages, []);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('reorders cannot overwrite a live cart, bypass budgets or skip high-value approval', async () => {
  const { db, service, sessions, conversation, uid, emit, events } = await setup();
  try {
    await service.setCartItem(uid, 'D0001', 6);
    const preview = await service.preview(uid);
    await service.place(uid, preview.preview_id, 'approve');
    const order = await service.place(uid, preview.preview_id, 'approve again');
    sessions.recordExternalTurn(uid, 'secret dish', 'added');
    conversation.syncPendingAfterPlace(uid, preview.preview_id, order);
    assert.deepEqual(sessions.peekSession(uid)?.messages, []);

    await service.setCartItem(uid, 'D0001', 1);
    await conversation.turn(service, uid, 'repeat my last order', emit);
    assert.equal((await service.cart(uid)).items[0].qty, 1);

    await service.setCartItem(uid, 'D0001', 0);
    await service.setProfile(uid, { ...(await service.profile(uid)), budget: 500 });
    await conversation.turn(service, uid, 'repeat my last order', emit);
    assert.match(String(events.at(-1)?.value), /budget/);
    assert.equal((await service.cart(uid)).items.length, 1);

    await conversation.turn(service, uid, 'yes', emit);
    assert.equal((await service.recentOrders(uid)).length, 1);
    await conversation.turn(service, uid, 'yes', emit);
    assert.equal(events.at(-2)?.type, 'confirmation');
    assert.equal((await service.cart(uid)).items.length, 1);
    await conversation.turn(service, uid, 'yes', emit);
    assert.equal((await service.cart(uid)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('authenticated reset revokes approval but keeps cart and profile', async () => {
  const { instance, base } = await startTestServer();
  try {
    const profile: Profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
    const token = await registerAt(base, 'reset', profile);
    const headers = { ...jsonHeaders(token), 'X-Chat-Id': 'test' };
    const post = (path: string, body?: object) =>
      fetch(`${base}/api/${path}`, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });

    assert.equal(
      (await fetch(`${base}/api/chat/reset`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status,
      401,
    );
    await post('tools/set_cart_item', { dish_id: 'D0001', quantity: 1 });
    const preview = (await (await post('tools/preview_order')).json()) as Preview;
    assert.ok(preview.preview_id);
    assert.equal((await post('chat/reset')).status, 200);
    assert.equal((await post('tools/place_order', { preview_id: preview.preview_id, approval: 'approve' })).status, 400);
    const cart = (await fetch(`${base}/api/cart`, { headers }).then(r => r.json())) as Cart;
    assert.equal(cart.items[0].qty, 1);
    assert.deepEqual(await fetch(`${base}/api/profile`, { headers }).then(r => r.json()), profile);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('model requests after agent checkout contain no previous tools, order IDs or dish names', async t => {
  const { db, service, sessions, uid, emit } = await setup();

  type MockBody = {
    messages: Array<{ role: string; content: string }>;
    tools: Array<{ function: { name: string } }>;
  };
  const requests: MockBody[] = [];
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as MockBody;
    requests.push(body);
    const step = requests.length;
    const delta =
      step === 1
        ? { tool_calls: [{ index: 0, id: `tool${step}`, function: { name: 'preview_order', arguments: '{}' } }] }
        : { content: 'What cuisine?' };
    return Promise.resolve(
      new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: step === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
  });

  try {
    const conversation = new Conversation(
      (svc, userId, msg, emitEv, opts) => chat(svc, userId, msg, emitEv, { ...opts, config: TEST_LLM_CONFIG }),
      sessions,
    );
    await service.setCartItem(uid, 'D0001', 1);
    await conversation.turn(service, uid, 'place the dosa order', emit);
    assert.equal((await service.recentOrders(uid)).length, 0);
    await conversation.turn(service, uid, 'yes', emit);
    assert.equal((await service.recentOrders(uid)).length, 1);
    await conversation.turn(service, uid, 'show my last order', emit);
    await conversation.turn(service, uid, 'Find me lunch', emit);
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].messages.slice(1), [{ role: 'user', content: 'Find me lunch' }]);
    assert.ok(!requests[2].tools.some(tool => ['track_order', 'cancel_order'].includes(tool.function.name)));
  } finally {
    sessions.close();
    await db.close();
  }
});

test('natural status follow-up can retrieve the order placed in this conversation', async t => {
  const { db, service, sessions, uid, emit, events } = await setup();

  let calls = 0;
  let capturedResult: { order_id: string; status: string; cart: Cart } | undefined;
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    calls++;
    if (calls === 2) {
      const toolPayload = JSON.parse(body.messages.at(-1)?.content ?? '{}') as {
        result: { order_id: string; status: string; cart: Cart };
      };
      capturedResult = toolPayload.result;
    }
    const delta =
      calls === 1
        ? { tool_calls: [{ index: 0, id: 'status', function: { name: 'get_current_order', arguments: '{}' } }] }
        : { content: `Your order is ${(capturedResult?.status ?? '').toLowerCase()}.` };
    return Promise.resolve(
      new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
  });

  try {
    sessions.touchSession(uid, 'page');
    await service.setCartItem(uid, 'D0001', 1);
    const preview = await service.preview(uid);
    const order = await service.place(uid, preview.preview_id, 'approve');
    assert.equal(order.outcome, 'placed');
    if (order.outcome !== 'placed') return;

    const conversation = new Conversation(
      (svc, userId, msg, emitEv, opts) => chat(svc, userId, msg, emitEv, { ...opts, config: TEST_LLM_CONFIG }),
      sessions,
    );
    conversation.syncPendingAfterPlace(uid, preview.preview_id, order);
    assert.equal(sessions.peekSession(uid)?.lastOrderId, order.order_id);
    await conversation.turn(service, uid, 'whats the status', emit);
    assert.equal(capturedResult?.order_id, order.order_id);
    assert.equal(capturedResult?.cart.items[0].dish_id, 'D0001');
    assert.ok(events.some(event => event.type === 'text' && /order is/i.test(String(event.value))));
    assert.equal(sessions.touchSession(uid, 'new-page').lastOrderId, undefined);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('agent can cancel the current conversation order via cancel_current_order', async t => {
  const { db, service, sessions, uid, emit, events } = await setup();

  let calls = 0;
  let capturedStatus: string | undefined;
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { messages: Array<{ content: string }> };
    calls++;
    if (calls === 2) {
      const toolPayload = JSON.parse(body.messages.at(-1)?.content ?? '{}') as {
        result: { status: string };
      };
      capturedStatus = toolPayload.result.status;
    }
    const delta =
      calls === 1
        ? { tool_calls: [{ index: 0, id: 'cancel_1', function: { name: 'cancel_current_order', arguments: '{}' } }] }
        : { content: 'Your order has been cancelled.' };
    return Promise.resolve(
      new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
  });

  try {
    sessions.touchSession(uid, 'page');
    await service.setCartItem(uid, 'D0001', 1);
    const preview = await service.preview(uid);
    const order = await service.place(uid, preview.preview_id, 'approve');
    assert.equal(order.outcome, 'placed');
    if (order.outcome !== 'placed') return;

    const conversation = new Conversation(
      (svc, userId, msg, emitEv, opts) => chat(svc, userId, msg, emitEv, { ...opts, config: TEST_LLM_CONFIG }),
      sessions,
    );
    conversation.syncPendingAfterPlace(uid, preview.preview_id, order);

    await conversation.turn(service, uid, 'cancel it', emit);
    assert.equal(capturedStatus, 'CANCELLED');
    assert.equal((await service.track(uid, order.order_id)).status, 'CANCELLED');
    assert.ok(events.some(event => event.type === 'text' && /cancelled/i.test(String(event.value))));
  } finally {
    sessions.close();
    await db.close();
  }
});
