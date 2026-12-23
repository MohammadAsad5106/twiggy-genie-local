import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { chat } from '../../src/agent/agent.js';
import { Conversation } from '../../src/agent/conversation.js';
import { SessionStore } from '../../src/agent/session.js';
import { CommerceService, type Cart, type PlaceResult, type Preview } from '../../src/commerce.js';
import { createMemoryDatabase } from '../../src/db.js';
import { GroupOrders } from '../../src/group/group.js';
import { groupService } from '../../src/group/group-service.js';
import { createApp } from '../../src/http/server.js';

const TEST_LLM_CONFIG = { key: 'test-key', model: undefined, base: undefined, custom: false };

async function setup() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db);
  const groups = new GroupOrders(service, db);
  const sessions = new SessionStore();
  const profile = { city: 'Bengaluru', diet: 'veg' as const, allergens: [] };
  const host = (await service.register('host@example.test', 'test-password', profile)).id;
  const guest = (await service.register('guest@example.test', 'test-password', profile)).id;
  return { db, service, groups, sessions, host, guest };
}

async function startTestServer() {
  const instance = createApp({ databaseUrl: ':memory:' });
  await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const address = instance.server.address() as AddressInfo;
  return { instance, base: `http://127.0.0.1:${address.port}` };
}

test('joined participant can search, read menu, edit host cart, and preserves host history', async () => {
  const { db, service, groups, sessions, host, guest } = await setup();
  try {
    await service.setCartItem(host, 'D0001', 1);
    const preview = await service.preview(host);
    sessions.recordExternalTurn(host, 'Hi Genie', 'Hello!');
    sessions.touchSession(host).pending = { preview, awaitingSecondConfirmation: false };

    const { token } = await groups.create(host);
    await groups.join(token, guest);
    const shared = await groupService(service, groups, guest, hostUid => {
      sessions.clearPendingPreview(hostUid);
    });
    assert.equal(shared.groupMode, 'participant');

    const matches = await shared.search(guest, { query: 'dosa' });
    assert.ok(matches.some(restaurant => restaurant.matching_dishes.some(dish => dish.id === 'D0001')));
    await assert.rejects(() => shared.search(guest, { city: 'Mumbai' }), /shared order city/);

    const menu = await shared.menu(guest, 'R001');
    assert.equal(menu.restaurant.id, 'R001');
    await assert.rejects(() => shared.menu(guest, 'R002'), /unavailable for this shared order/);

    assert.equal((await shared.setCartItem(guest, 'D0001', 2)).items[0].qty, 2);
    assert.equal((await service.cart(guest)).items.length, 0);
    // Host pending preview is invalidated while host chat messages remain intact.
    assert.equal(sessions.peekSession(host)?.pending, undefined);
    assert.equal(sessions.peekSession(host)?.messages.length, 2);
    await assert.rejects(() => service.place(host, preview.preview_id, 'approve'), /already used/);

    await groups.revoke(host);
    await assert.rejects(() => shared.cart(guest), /shared order has ended/);
    await assert.rejects(() => groups.requireGroupOwner(token), /Invalid or expired/);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('asymmetric host and participant diets/allergens intersect cleanly across search, menu, and cart', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db);
  const groups = new GroupOrders(service, db);
  try {
    // Host is Jain + peanut-allergic; guest is nonveg + dairy-allergic.
    const host = (
      await service.register('jain-host@example.test', 'test-password', {
        city: 'Bengaluru',
        diet: 'jain',
        allergens: ['peanut'],
      })
    ).id;
    const guest = (
      await service.register('nonveg-guest@example.test', 'test-password', {
        city: 'Bengaluru',
        diet: 'nonveg',
        allergens: ['dairy'],
      })
    ).id;
    const { token } = await groups.create(host);
    await groups.join(token, guest);

    const results = await groups.searchForParticipant(host, guest, { limit: 20 });
    assert.ok(results.length > 0);
    for (const row of results) {
      for (const dish of row.matching_dishes) {
        assert.equal(dish.veg_type, 'veg');
        assert.equal(dish.jain_friendly, true);
        assert.ok(!dish.allergens.includes('peanut'));
        assert.ok(!dish.allergens.includes('dairy'));
      }
    }

    // Menu blocks both host-blocked (non-Jain) and guest-blocked (dairy) dishes.
    const menu = await groups.menuForParticipant(host, guest, 'R001');
    const nonVegDish = menu.dishes.find(dish => dish.veg_type === 'nonveg');
    const dairyDish = menu.dishes.find(dish => dish.allergens.includes('dairy'));
    if (nonVegDish) assert.ok(nonVegDish.blocked_for_you);
    if (dairyDish) assert.ok(dairyDish.blocked_for_you);

    // Adding a dairy dish fails on guest preferences; adding a non-Jain dish fails on host cart enforcement.
    if (dairyDish) {
      await assert.rejects(() => groups.setCartItem(host, guest, dairyDish.id, 1), /unavailable/);
    }
    if (nonVegDish) {
      await assert.rejects(() => groups.setCartItem(host, guest, nonVegDish.id, 1), /Jain/);
    }
  } finally {
    await db.close();
  }
});

test('group additions enforce city and quantity bounds', async () => {
  const { db, service, groups, host, guest } = await setup();
  try {
    const { token } = await groups.create(host);
    await groups.join(token, guest);
    await assert.rejects(() => groups.setCartItem(host, guest, 'D0002', 1), /unavailable/);
    await assert.rejects(() => groups.setCartItem(host, guest, 'D0001', -1), /quantity/);
    await service.setProfile(guest, { city: 'Mumbai', diet: 'veg', allergens: [] });
    await assert.rejects(() => groups.setCartItem(host, guest, 'D0001', 1), /city/);
  } finally {
    await db.close();
  }
});

test('expired links and replacement links invalidate old membership cleanly', async () => {
  const { db, groups, host, guest } = await setup();
  try {
    const oldLink = await groups.create(host);
    await groups.join(oldLink.token, guest);
    const freshLink = await groups.create(host);
    await assert.rejects(() => groups.requireGroupOwner(oldLink.token), /Invalid or expired/);
    assert.equal(await groups.membership(guest), null);
    await db.query('UPDATE group_orders SET expires = 0');
    await assert.rejects(() => groups.requireGroupOwner(freshLink.token), /Invalid or expired/);
  } finally {
    await db.close();
  }
});

test('an existing host is not silently joined and may explicitly switch groups', async () => {
  const { db, service, groups, host, guest } = await setup();
  try {
    await service.setCartItem(guest, 'D0001', 1);
    const first = await groups.create(host);
    const second = await groups.create(guest);
    const decision = await groups.join(first.token, guest);
    assert.equal(decision.role, 'switch_required');
    assert.equal(await groups.membership(guest), null);
    assert.equal(await groups.requireGroupOwner(second.token), guest);

    const joined = await groups.join(first.token, guest, true);
    assert.equal(joined.role, 'participant');
    assert.equal(joined.code, await groups.groupCode(host));
    assert.equal((await groups.membership(guest))?.owner, host);
    await assert.rejects(() => groups.requireGroupOwner(second.token), /Invalid or expired/);
    assert.equal((await service.cart(guest)).items[0].qty, 1);
  } finally {
    await db.close();
  }
});

test('opening your own invite identifies you as host', async () => {
  const { db, groups, host } = await setup();
  try {
    const { token } = await groups.create(host);
    assert.equal((await groups.join(token, host)).role, 'host');
    assert.equal(await groups.membership(host), null);
  } finally {
    await db.close();
  }
});

test('participant Genie uses shared cart, respects preferences, and cannot check out', async () => {
  const { db, service, groups, sessions, host, guest } = await setup();
  try {
    const { token } = await groups.create(host);
    await groups.join(token, guest);
    const shared = await groupService(service, groups, guest, hostUid => {
      sessions.clearPendingPreview(hostUid);
    });
    let invoked = false;
    const conversation = new Conversation(async (svc, uid, _message, emit) => {
      invoked = true;
      const result = await svc.setCartItem(uid, 'D0001', 2);
      emit('tool_result', { name: 'add_to_cart', result });
      emit('text', 'Added.');
    }, sessions);
    await conversation.turn(shared, guest, 'add two dosas', () => {});
    assert.equal(invoked, true);
    assert.equal((await service.cart(host)).items[0].qty, 2);
    assert.deepEqual(await shared.cart(guest), await service.cart(host));
    assert.equal((await service.cart(guest)).items.length, 0);
    await assert.rejects(() => shared.preview(guest), /Only the host/);
    await assert.rejects(() => shared.place(guest, 'fake', 'approve'), /Only the host/);
    await groups.leave(guest);
    assert.equal((await (await groupService(service, groups, guest)).cart(guest)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('participant agent tool calls update the shared cart', async t => {
  const { db, service, groups, sessions, host, guest } = await setup();
  const { token } = await groups.create(host);
  await groups.join(token, guest);

  let requests = 0;
  t.mock.method(globalThis, 'fetch', (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
    assert.match(body.messages[0].content, /participant in a shared cart/);
    requests++;
    const chunk =
      requests === 1
        ? {
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: 'add', function: { name: 'add_to_cart', arguments: JSON.stringify({ dish_id: 'D0001', quantity: 1 }) } },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }
        : { choices: [{ index: 0, delta: { content: 'Added.' }, finish_reason: 'stop' }] };
    return Promise.resolve(new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200 }));
  });

  try {
    const conversation = new Conversation(
      (svc, userId, msg, emit, opts) => chat(svc, userId, msg, emit, { ...opts, config: TEST_LLM_CONFIG }),
      sessions,
    );
    await conversation.turn(
      await groupService(service, groups, guest, hostUid => {
        sessions.clearPendingPreview(hostUid);
      }),
      guest,
      'add a dosa',
      () => {},
    );
    assert.equal((await service.cart(host)).items[0].qty, 1);
    assert.equal((await service.cart(guest)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('shared link requires sign-in, blocks participant revoke, and expires after host checkout', async () => {
  const { instance, base } = await startTestServer();
  const profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
  const register = async (name: string): Promise<string> => {
    const res = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${name}@example.test`, password: 'test-password', profile }),
    });
    return ((await res.json()) as { token: string }).token;
  };
  const post = (path: string, token: string | undefined, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });

  try {
    const host = await register('host');
    const guest = await register('guest');
    const created = (await (await post('/api/group/create', host, {})).json()) as { token: string };
    assert.equal((await post('/api/group/join', undefined, { token: created.token })).status, 401);
    assert.equal((await post('/api/group/join', guest, { token: created.token })).status, 200);
    // Participant cannot revoke the host's group link.
    assert.equal((await post('/api/group/revoke', guest, {})).status, 403);
    assert.equal((await post('/api/tools/add_to_cart', guest, { dish_id: 'D0001', quantity: 1 })).status, 200);

    type CartView = Cart & { shared_role: string | null; group_code: string | null };
    const getCart = (token: string): Promise<CartView> =>
      fetch(`${base}/api/cart`, { headers: { authorization: `Bearer ${token}` } }).then(
        r => r.json() as Promise<CartView>,
      );

    const hostCart = await getCart(host);
    const guestCart = await getCart(guest);
    assert.equal(hostCart.items[0].qty, 1);
    assert.equal(guestCart.items[0].qty, 1);
    assert.equal(guestCart.shared_role, 'participant');
    assert.equal(hostCart.group_code, guestCart.group_code);
    assert.match(hostCart.group_code ?? '', /^[A-F0-9]{8}$/);

    assert.equal((await post('/api/tools/add_to_cart', host, { dish_id: 'D0001', quantity: 2 })).status, 200);
    assert.equal((await getCart(guest)).items[0].qty, 2);
    assert.equal((await post('/api/tools/preview_order', guest, {})).status, 403);

    const preview = (await (await post('/api/tools/preview_order', host, {})).json()) as Preview;
    const order = (await (
      await post('/api/tools/place_order', host, { preview_id: preview.preview_id, approval: 'approve' })
    ).json()) as PlaceResult;
    assert.equal(order.outcome, 'placed');
    assert.equal((await post('/api/group/join', guest, { token: created.token })).status, 400);
    assert.equal((await getCart(guest)).shared_role, null);
  } finally {
    await instance.close();
  }
});

test('two existing hosts explicitly switch to one shared cart', async () => {
  const { instance, base } = await startTestServer();
  const profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
  const register = async (name: string): Promise<string> => {
    const res = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `${name}@example.test`, password: 'test-password', profile }),
    });
    return ((await res.json()) as { token: string }).token;
  };
  const post = (path: string, token: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    const host = await register('switch-host');
    const guest = await register('switch-guest');
    const groupA = (await (await post('/api/group/create', host, {})).json()) as { token: string };
    const groupB = (await (await post('/api/group/create', guest, {})).json()) as { token: string };

    const decision = (await (await post('/api/group/join', guest, { token: groupA.token })).json()) as { role: string };
    assert.equal(decision.role, 'switch_required');
    assert.equal((await post('/api/group/join', guest, { token: groupB.token })).status, 200);

    const switched = (await (
      await post('/api/group/join', guest, { token: groupA.token, switch_host: true })
    ).json()) as { role: string };
    assert.equal(switched.role, 'participant');
    assert.equal((await post('/api/group/join', host, { token: groupB.token })).status, 400);

    type CartView = Cart & { group_code: string | null };
    const getCart = (token: string): Promise<CartView> =>
      fetch(`${base}/api/cart`, { headers: { authorization: `Bearer ${token}` } }).then(
        r => r.json() as Promise<CartView>,
      );

    await post('/api/tools/add_to_cart', host, { dish_id: 'D0001', quantity: 1 });
    assert.equal((await getCart(guest)).items[0].qty, 1);
    await post('/api/tools/add_to_cart', guest, { dish_id: 'D0001', quantity: 2 });
    const hostCart = await getCart(host);
    const guestCart = await getCart(guest);
    assert.equal(hostCart.items[0].qty, 2);
    assert.equal(guestCart.items[0].qty, 2);
    assert.equal(hostCart.group_code, guestCart.group_code);
  } finally {
    await instance.close();
  }
});
