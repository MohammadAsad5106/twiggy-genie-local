import test from 'node:test';
import assert from 'node:assert/strict';
import { CommerceService } from '../../src/commerce.js';
import { HttpError } from '../../src/http/errors.js';
import { runTool } from '../../src/tools.js';

async function setup() {
  const service = new CommerceService(':memory:');
  const user = await service.register('tools@example.test', 'password123', {
    city: 'Bengaluru',
    diet: 'veg',
    allergens: [],
  });
  return { service, uid: user.id };
}

test('runTool dispatches all commerce tools asynchronously with typed returns', async () => {
  const { service, uid } = await setup();
  try {
    const search = await runTool(service, uid, 'search_restaurants', { query: 'dosa', limit: 3 });
    assert.ok(search.length > 0);

    const menu = await runTool(service, uid, 'get_menu', { restaurant_id: 'R001' });
    assert.equal(menu.restaurant.id, 'R001');

    const added = await runTool(service, uid, 'add_to_cart', { dish_id: 'D0001', quantity: 2 });
    assert.equal(added.items[0].qty, 2);

    const viewed = await runTool(service, uid, 'view_cart', {});
    assert.equal(viewed.total, added.total);

    const preview = await runTool(service, uid, 'preview_order', {});
    assert.ok(preview.preview_id);

    const placed = await runTool(service, uid, 'place_order', {
      preview_id: preview.preview_id,
      approval: 'approve',
    });
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome !== 'placed') return;

    const tracked = await runTool(service, uid, 'track_order', { order_id: placed.order_id });
    assert.equal(tracked.status, 'PLACED');

    const cancelled = await runTool(service, uid, 'cancel_order', { order_id: placed.order_id });
    assert.equal(cancelled.status, 'CANCELLED');

    const timed = await runTool(service, uid, 'suggest_by_time', {});
    assert.ok(timed.suggestions.length > 0);
  } finally {
    await service.close();
  }
});

test('runTool rejects unknown tools with 404 and invalid arguments with 400', async () => {
  const { service, uid } = await setup();
  try {
    await assert.rejects(
      () => runTool(service, uid, 'nonexistent_tool', {}),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
    await assert.rejects(
      () => runTool(service, uid, 'add_to_cart', { dish_id: 'D0001', quantity: 99 }),
      (err: unknown) => err instanceof HttpError && err.status === 400 && /Invalid arguments/.test(err.message),
    );
  } finally {
    await service.close();
  }
});
