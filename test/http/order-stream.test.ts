import test from 'node:test';
import assert from 'node:assert/strict';
import type { PlaceResult, Preview } from '../../src/commerce.js';
import type { OrderPreferences } from '../../src/order-model.js';
import { jsonHeaders, registerAt, startTestServer, type TestServer } from '../support/http.js';
import { collectOrderEvents } from '../support/sse.js';

type StreamSetup = TestServer & { token: string; headers: Record<string, string> };

/** Start an app with fast stage transitions and one registered customer. */
async function setupStreamTest(stepMs = 250): Promise<StreamSetup> {
  const server = await startTestServer({ orderStageStepMs: stepMs });
  const token = await registerAt(server.base, 'live');
  return { ...server, token, headers: jsonHeaders(token) };
}

/** Add one dosa to the cart, review it and place it with a single approval. */
async function placeOrder(base: string, headers: Record<string, string>): Promise<PlaceResult> {
  await fetch(`${base}/api/tools/set_cart_item`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
  });
  const preview = (await fetch(`${base}/api/tools/preview_order`, {
    method: 'POST',
    headers,
    body: '{}',
  }).then(r => r.json())) as Preview;
  return fetch(`${base}/api/tools/place_order`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ preview_id: preview.preview_id, approval: 'approve' }),
  }).then(r => r.json()) as Promise<PlaceResult>;
}

/** Open an authenticated SSE stream that aborts when the returned controller aborts. */
function openStream(base: string, token: string) {
  const abort = new AbortController();
  const response = fetch(`${base}/api/orders/stream`, {
    headers: { authorization: `Bearer ${token}` },
    signal: abort.signal,
  });
  return { abort, response };
}

test('order stream and preferences require authentication and reject an unknown order filter', async () => {
  const { instance, base, headers } = await setupStreamTest();
  try {
    assert.equal((await fetch(`${base}/api/orders/stream`)).status, 401);
    assert.equal((await fetch(`${base}/api/preferences`)).status, 401);

    // Unknown order_id filter returns 404 before opening the stream.
    assert.equal(
      (await fetch(`${base}/api/orders/stream?order_id=nonexistent`, { headers })).status,
      404,
    );
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('GET /api/orders/stream pushes every live stage transition for a placed order', async () => {
  const { instance, base, token, headers } = await setupStreamTest();
  try {
    const { abort, response } = openStream(base, token);
    const streamRes = await response;
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);

    const eventsPromise = collectOrderEvents(
      streamRes,
      events => events.some(ev => ev.status === 'DELIVERED'),
    );

    // Place an order while the stream is connected.
    const placed = await placeOrder(base, headers);
    assert.equal(placed.outcome, 'placed');

    const events = await eventsPromise;
    abort.abort();
    assert.deepEqual(
      events.map(ev => ev.status),
      ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'],
    );
    assert.ok(events.every(ev => ev.order_id === (placed.outcome === 'placed' ? placed.order_id : '')));
    assert.match(events[4].message, /delivered/i);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('GET /api/preferences exposes a completed order as a usual', async () => {
  const { instance, base, headers } = await setupStreamTest();
  try {
    const placed = await placeOrder(base, headers);
    assert.equal(placed.outcome, 'placed');

    const prefs = (await fetch(`${base}/api/preferences`, { headers }).then(r => r.json())) as OrderPreferences;
    assert.equal(prefs.total_orders, 1);
    assert.equal(prefs.usual_orders.length, 1);
    assert.equal(prefs.usual_orders[0].available_now, true);
    assert.match(prefs.usual_orders[0].suggestion_prompt, /^Your usual from /);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('GET /api/orders/stream pushes a live cancellation', async () => {
  const { instance, base, token, headers } = await setupStreamTest();
  try {
    const { abort, response } = openStream(base, token);
    const cancelEventsPromise = collectOrderEvents(
      await response,
      evs => evs.some(ev => ev.status === 'CANCELLED'),
    );

    const placed = await placeOrder(base, headers);
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome === 'placed') {
      await fetch(`${base}/api/tools/cancel_order`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ order_id: placed.order_id }),
      });
    }

    const cancelEvents = await cancelEventsPromise;
    abort.abort();
    assert.ok(cancelEvents.some(ev => ev.status === 'CANCELLED'));
  } finally {
    await instance.close();
    await instance.db.close();
  }
});
