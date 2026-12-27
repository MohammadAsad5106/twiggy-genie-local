import test from 'node:test';
import assert from 'node:assert/strict';
import { chat } from '../../src/agent/agent.js';
import { Conversation } from '../../src/agent/conversation.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { GroupOrderStore } from '../../src/group/group.js';
import { groupService } from '../../src/group/group-service.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { setup } from './support.js';

const TEST_LLM_CONFIG = { key: 'test-key', model: undefined, base: undefined, custom: false };

test('joined participant can search, read menu, edit host cart, and preserves host history', async () => {
  const { db, service, groups, sessions, host, guest } = await setup();
  try {
    await service.setCartItem(host, 'D0001', 1);
    const preview = await service.preview(host);
    sessions.recordExternalTurn(host, 'Hi Genie', 'Hello!');
    sessions.touchSession(host).pending = { preview };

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
  const service = new CommerceService(db, loadDefaultCatalog());
  const groups = new GroupOrderStore(service, db);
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
      emit('tool_result', { name: 'set_cart_item', result });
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
                    { index: 0, id: 'add', function: { name: 'set_cart_item', arguments: JSON.stringify({ dish_id: 'D0001', quantity: 1 }) } },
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
