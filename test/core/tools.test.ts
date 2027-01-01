import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { HttpError } from '../../src/errors.js';
import { runTool } from '../../src/tools.js';

async function setup() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const user = await service.register('tools@example.test', 'password123', {
    city: 'Bengaluru',
    diet: 'veg',
    allergens: [],
  });
  return { db, service, uid: user.id };
}

test('runTool dispatches all commerce tools asynchronously with typed returns', async () => {
  const { db, service, uid } = await setup();
  try {
    const search = await runTool(service, uid, 'search_restaurants', { query: 'dosa', limit: 3 });
    assert.ok(search.length > 0);

    const menu = await runTool(service, uid, 'get_menu', { restaurant_id: 'R001' });
    assert.equal(menu.restaurant.id, 'R001');

    const added = await runTool(service, uid, 'set_cart_item', { dish_id: 'D0001', quantity: 2 });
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
    await db.close();
  }
});

test('runTool rejects unknown tools with 404 and invalid arguments with 400', async () => {
  const { db, service, uid } = await setup();
  try {
    await assert.rejects(
      () => runTool(service, uid, 'nonexistent_tool', {}),
      (err: unknown) => err instanceof HttpError && err.status === 404,
    );
    await assert.rejects(
      () => runTool(service, uid, 'set_cart_item', { dish_id: 'D0001', quantity: 99 }),
      (err: unknown) => err instanceof HttpError && err.status === 400 && /Invalid arguments/.test(err.message),
    );
    await assert.rejects(
      () => runTool(service, uid, 'search_restaurants', { min_price: -1 }),
      (err: unknown) => err instanceof HttpError && err.status === 400 && /min_price/.test(err.message),
    );
  } finally {
    await db.close();
  }
});
