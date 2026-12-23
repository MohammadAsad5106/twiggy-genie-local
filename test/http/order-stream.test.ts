import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Preview, PlaceResult } from '../../src/commerce.js';
import type { OrderStatusEvent } from '../../src/http/order-stream.js';
import { createApp } from '../../src/http/server.js';
import type { OrderPreferences } from '../../src/preferences.js';

async function collectSseEvents(
  response: Response,
  stopWhen: (events: OrderStatusEvent[]) => boolean,
  timeoutMs = 3_000,
): Promise<OrderStatusEvent[]> {
  const reader = response.body?.getReader();
  assert.ok(reader, 'Expected readable SSE response body');
  const decoder = new TextDecoder();
  const events: OrderStatusEvent[] = [];
  let buffer = '';

  const timer = setTimeout(() => {
    void reader.cancel();
  }, timeoutMs);

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (type === 'order_status' && data) {
          events.push(JSON.parse(data) as OrderStatusEvent);
          if (stopWhen(events)) return events;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return events;
}

test('GET /api/orders/stream pushes live stage transitions and cancellation via SSE, and GET /api/preferences exposes usuals', async () => {
  const instance = createApp({ databaseUrl: ':memory:', orderStageStepMs: 40 });
  await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(instance.server.address() as AddressInfo).port}`;

  try {
    assert.equal((await fetch(`${base}/api/orders/stream`)).status, 401);
    assert.equal((await fetch(`${base}/api/preferences`)).status, 401);

    const profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
    const reg = (await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'live@example.test', password: 'password123', profile }),
    }).then(r => r.json())) as { token: string };

    const headers = { 'content-type': 'application/json', authorization: `Bearer ${reg.token}` };

    // Unknown order_id filter returns 404 before opening stream.
    assert.equal(
      (await fetch(`${base}/api/orders/stream?order_id=nonexistent`, { headers })).status,
      404,
    );

    // Open SSE stream before placing an order.
    const abort = new AbortController();
    const streamRes = await fetch(`${base}/api/orders/stream`, {
      headers: { authorization: `Bearer ${reg.token}` },
      signal: abort.signal,
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);

    const eventsPromise = collectSseEvents(
      streamRes,
      events => events.some(ev => ev.status === 'DELIVERED'),
    );

    // Place an order while stream is connected.
    await fetch(`${base}/api/tools/add_to_cart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const preview = (await fetch(`${base}/api/tools/preview_order`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then(r => r.json())) as Preview;
    const placed = (await fetch(`${base}/api/tools/place_order`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ preview_id: preview.preview_id, approval: 'approve' }),
    }).then(r => r.json())) as PlaceResult;
    assert.equal(placed.outcome, 'placed');

    const events = await eventsPromise;
    abort.abort();
    const statuses = events.map(ev => ev.status);
    assert.deepEqual(statuses, ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
    assert.ok(events.every(ev => ev.order_id === (placed.outcome === 'placed' ? placed.order_id : '')));
    assert.match(events[4].message, /delivered/i);

    // Verify GET /api/preferences reflects the completed order.
    const prefs = (await fetch(`${base}/api/preferences`, { headers }).then(r => r.json())) as OrderPreferences;
    assert.equal(prefs.total_orders, 1);
    assert.equal(prefs.usual_orders.length, 1);
    assert.equal(prefs.usual_orders[0].available_now, true);
    assert.match(prefs.usual_orders[0].suggestion_prompt, /^Your usual from /);

    // Verify live cancellation push over SSE.
    const cancelAbort = new AbortController();
    const cancelStream = await fetch(`${base}/api/orders/stream`, {
      headers: { authorization: `Bearer ${reg.token}` },
      signal: cancelAbort.signal,
    });
    const cancelEventsPromise = collectSseEvents(
      cancelStream,
      evs => evs.some(ev => ev.status === 'CANCELLED'),
    );

    await fetch(`${base}/api/tools/add_to_cart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const preview2 = (await fetch(`${base}/api/tools/preview_order`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then(r => r.json())) as Preview;
    const placed2 = (await fetch(`${base}/api/tools/place_order`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ preview_id: preview2.preview_id, approval: 'approve' }),
    }).then(r => r.json())) as PlaceResult;
    assert.equal(placed2.outcome, 'placed');
    if (placed2.outcome === 'placed') {
      await fetch(`${base}/api/tools/cancel_order`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ order_id: placed2.order_id }),
      });
    }
    const cancelEvents = await cancelEventsPromise;
    cancelAbort.abort();
    assert.ok(cancelEvents.some(ev => ev.status === 'CANCELLED'));
  } finally {
    await instance.close();
  }
});
