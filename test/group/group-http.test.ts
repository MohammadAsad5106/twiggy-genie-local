import test from 'node:test';
import assert from 'node:assert/strict';
import type { Cart, PlaceResult, Preview } from '../../src/commerce.js';
import { getCart, postJson, registerAt, startTestServer } from '../support/http.js';
import { collectOrderEvents } from '../support/sse.js';

type GroupCartView = Cart & { shared_role: string | null; group_code: string | null };

type SharedOrderCartView = Cart & {
  shared_role: string | null;
  shared_order: {
    order_id: string;
    group_code: string;
    status: string;
    restaurant_name: string | null;
    total: number;
    items: Cart['items'];
  } | null;
};

/** Start an app with a host, a joined participant and one dosa in the shared cart. */
async function setupSharedCart(stepMs?: number) {
  const server = await startTestServer(stepMs === undefined ? {} : { orderStageStepMs: stepMs });
  const host = await registerAt(server.base, 'track-host');
  const guest = await registerAt(server.base, 'track-guest');
  const created = (await (await postJson(server.base, '/api/group/create', host, {})).json()) as {
    token: string;
  };
  await postJson(server.base, '/api/group/join', guest, { token: created.token });
  await postJson(server.base, '/api/tools/set_cart_item', guest, { dish_id: 'D0001', quantity: 1 });
  return { ...server, host, guest, groupToken: created.token };
}

/** Review and place the host's shared cart with a single approval. */
async function placeHostOrder(base: string, host: string): Promise<PlaceResult> {
  const preview = (await (await postJson(base, '/api/tools/preview_order', host, {})).json()) as Preview;
  return (await (
    await postJson(base, '/api/tools/place_order', host, { preview_id: preview.preview_id, approval: 'approve' })
  ).json()) as PlaceResult;
}

/** Open an authenticated SSE stream that aborts when the returned controller aborts. */
function openStream(base: string, token: string, orderId?: string) {
  const abort = new AbortController();
  const url = orderId ? `${base}/api/orders/stream?order_id=${orderId}` : `${base}/api/orders/stream`;
  const response = fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: abort.signal });
  return { abort, response };
}

test('shared link requires sign-in, blocks participant revoke, and expires after host checkout', async () => {
  const { instance, base } = await startTestServer();
  try {
    const host = await registerAt(base, 'host');
    const guest = await registerAt(base, 'guest');
    const created = (await (await postJson(base, '/api/group/create', host, {})).json()) as { token: string };
    assert.equal((await postJson(base, '/api/group/join', undefined, { token: created.token })).status, 401);
    assert.equal((await postJson(base, '/api/group/join', guest, { token: created.token })).status, 200);
    // Participant cannot revoke the host's group link.
    assert.equal((await postJson(base, '/api/group/revoke', guest, {})).status, 403);
    assert.equal((await postJson(base, '/api/tools/set_cart_item', guest, { dish_id: 'D0001', quantity: 1 })).status, 200);

    const hostCart = await getCart<GroupCartView>(base, host);
    const guestCart = await getCart<GroupCartView>(base, guest);
    assert.equal(hostCart.items[0].qty, 1);
    assert.equal(guestCart.items[0].qty, 1);
    assert.equal(guestCart.shared_role, 'participant');
    assert.equal(hostCart.group_code, guestCart.group_code);
    assert.match(hostCart.group_code ?? '', /^[A-F0-9]{8}$/);

    assert.equal((await postJson(base, '/api/tools/set_cart_item', host, { dish_id: 'D0001', quantity: 2 })).status, 200);
    assert.equal((await getCart<GroupCartView>(base, guest)).items[0].qty, 2);
    assert.equal((await postJson(base, '/api/tools/preview_order', guest, {})).status, 403);

    const order = await placeHostOrder(base, host);
    assert.equal(order.outcome, 'placed');
    assert.equal((await postJson(base, '/api/group/join', guest, { token: created.token })).status, 400);
    assert.equal((await getCart<GroupCartView>(base, guest)).shared_role, null);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('two existing hosts explicitly switch to one shared cart', async () => {
  const { instance, base } = await startTestServer();
  try {
    const host = await registerAt(base, 'switch-host');
    const guest = await registerAt(base, 'switch-guest');
    const groupA = (await (await postJson(base, '/api/group/create', host, {})).json()) as { token: string };
    const groupB = (await (await postJson(base, '/api/group/create', guest, {})).json()) as { token: string };

    const decision = (await (
      await postJson(base, '/api/group/join', guest, { token: groupA.token })
    ).json()) as { shared_role: string | null; switch_required: boolean };
    assert.equal(decision.shared_role, null);
    assert.equal(decision.switch_required, true);
    assert.equal((await postJson(base, '/api/group/join', guest, { token: groupB.token })).status, 200);

    const switched = (await (
      await postJson(base, '/api/group/join', guest, { token: groupA.token, switch_host: true })
    ).json()) as { shared_role: string | null; switch_required: boolean };
    assert.equal(switched.shared_role, 'participant');
    assert.equal(switched.switch_required, false);
    assert.equal((await postJson(base, '/api/group/join', host, { token: groupB.token })).status, 400);

    await postJson(base, '/api/tools/set_cart_item', host, { dish_id: 'D0001', quantity: 1 });
    assert.equal((await getCart<GroupCartView>(base, guest)).items[0].qty, 1);
    await postJson(base, '/api/tools/set_cart_item', guest, { dish_id: 'D0001', quantity: 2 });
    const hostCart = await getCart<GroupCartView>(base, host);
    const guestCart = await getCart<GroupCartView>(base, guest);
    assert.equal(hostCart.items[0].qty, 2);
    assert.equal(guestCart.items[0].qty, 2);
    assert.equal(hostCart.group_code, guestCart.group_code);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('participant cart exposes shared order context after the host checks out', async () => {
  const { instance, base, host, guest } = await setupSharedCart();
  try {
    const placed = await placeHostOrder(base, host);
    assert.equal(placed.outcome, 'placed');
    const orderId = placed.outcome === 'placed' ? placed.order_id : '';

    // Participant cart now includes shared_order context instead of looking mysteriously empty.
    const guestCart = await getCart<SharedOrderCartView>(base, guest);
    assert.equal(guestCart.shared_role, null);
    assert.ok(guestCart.shared_order);
    assert.equal(guestCart.shared_order.order_id, orderId);
    assert.equal(guestCart.shared_order.total, 343);
    assert.equal(guestCart.shared_order.items.length, 1);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('participant receives live SSE stage transitions with shared context', async () => {
  const { instance, base, host, guest } = await setupSharedCart(250);
  try {
    // Open the participant SSE stream before the host places the order.
    const { abort, response } = openStream(base, guest);
    const eventsPromise = collectOrderEvents(await response, evs => evs.some(ev => ev.status === 'DELIVERED'));

    const placed = await placeHostOrder(base, host);
    assert.equal(placed.outcome, 'placed');
    const orderId = placed.outcome === 'placed' ? placed.order_id : '';

    const events = await eventsPromise;
    abort.abort();
    assert.deepEqual(
      events.map(ev => ev.status),
      ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'],
    );
    assert.ok(events.every(ev => ev.shared === true && ev.order_id === orderId && ev.group_code));
    assert.match(events[0].message, /Shared order placed/i);
    assert.match(events[4].message, /delivered/i);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('participant can subscribe by order_id while an outsider gets 404', async () => {
  const { instance, base, host, guest } = await setupSharedCart();
  try {
    const placed = await placeHostOrder(base, host);
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome !== 'placed') return;
    const outsider = await registerAt(base, 'track-outsider');

    const { abort, response } = openStream(base, guest, placed.order_id);
    const directRes = await response;
    assert.equal(directRes.status, 200);
    abort.abort();
    const outsiderRes = await fetch(`${base}/api/orders/stream?order_id=${placed.order_id}`, {
      headers: { authorization: `Bearer ${outsider}` },
    });
    assert.equal(outsiderRes.status, 404);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('cancellation by the host pushes CANCELLED to the participant', async () => {
  const { instance, base, host, guest } = await setupSharedCart(250);
  try {
    const { abort, response } = openStream(base, guest);
    const cancelPromise = collectOrderEvents(await response, evs => evs.some(ev => ev.status === 'CANCELLED'));

    const placed = await placeHostOrder(base, host);
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome === 'placed') {
      await postJson(base, '/api/tools/cancel_order', host, { order_id: placed.order_id });
    }
    const cancelEvents = await cancelPromise;
    abort.abort();
    assert.ok(cancelEvents.some(ev => ev.status === 'CANCELLED' && ev.shared === true));
  } finally {
    await instance.close();
    await instance.db.close();
  }
});
