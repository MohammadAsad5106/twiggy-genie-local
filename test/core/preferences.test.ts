import test from 'node:test';
import assert from 'node:assert/strict';
import { tryHandleOrderCommand } from '../../src/agent/order-requests.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { normalizeRestaurantQuery, restaurantMatchesQuery } from '../../src/preferences.js';
import { runTool } from '../../src/tools.js';

async function placeDish(service: CommerceService, uid: string, dishId: string, qty = 1): Promise<string> {
  await service.setCartItem(uid, dishId, qty);
  const preview = await service.preview(uid);
  const placed = await service.place(uid, preview.preview_id, 'approve');
  assert.equal(placed.outcome, 'placed');
  if (placed.outcome !== 'placed') throw new Error('Expected placed outcome');
  return placed.order_id;
}

async function setupPrefs() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const uid = (
    await service.register('prefs@example.test', 'password123', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    })
  ).id;
  return { db, service, uid };
}

/** Place the same two-dosa order twice so it becomes the user's usual. */
async function placeUsualTwice(service: CommerceService, uid: string): Promise<void> {
  await placeDish(service, uid, 'D0001', 2);
  await placeDish(service, uid, 'D0001', 2);
}

test('restaurant query matching handles possessives and partial names', () => {
  assert.equal(normalizeRestaurantQuery("Meghana's"), 'meghana');
  assert.equal(restaurantMatchesQuery('Meghana Foods', "Meghana's"), true);
  assert.equal(restaurantMatchesQuery('Chaat Hub 1', "Chaat Hub's"), true);
  assert.equal(restaurantMatchesQuery('Chaat Hub 1', 'Dosa Express'), false);
});

test('preference memory derives one usual from repeated orders and excludes cancelled ones', async () => {
  const { db, service, uid } = await setupPrefs();
  try {
    // Empty history starts clean.
    const initial = await service.orderPreferences(uid);
    assert.equal(initial.total_orders, 0);
    assert.deepEqual(initial.usual_orders, []);

    // Place D0001 (qty 2) twice, plus one cancelled order (qty 1) that must be excluded.
    await placeUsualTwice(service, uid);
    const cancelledId = await placeDish(service, uid, 'D0001', 1);
    await service.cancel(uid, cancelledId);

    const prefs = await runTool(service, uid, 'get_usual_orders', {});
    assert.equal(prefs.total_orders, 2);
    assert.equal(prefs.usual_orders.length, 1);
    assert.equal(prefs.usual_orders[0].order_count, 2);
    assert.equal(prefs.usual_orders[0].available_now, true);
    assert.equal(prefs.usual_orders[0].items[0].dish_id, 'D0001');
    assert.equal(prefs.usual_orders[0].items[0].qty, 2);
    assert.match(prefs.usual_orders[0].suggestion_prompt, /^Your usual from /);
    // Ensure no order IDs are exposed in preference memory.
    assert.equal('order_id' in prefs.usual_orders[0], false);
  } finally {
    await db.close();
  }
});

test('usual orders can be filtered by a possessive restaurant name', async () => {
  const { db, service, uid } = await setupPrefs();
  try {
    await placeUsualTwice(service, uid);
    const prefs = await service.orderPreferences(uid);
    const restaurantName = prefs.usual_orders[0].restaurant_name;
    const shortQuery = `${restaurantName.split(' ').slice(0, 2).join(' ')}'s`;

    const filtered = await runTool(service, uid, 'get_usual_orders', { restaurant_name: shortQuery });
    assert.equal(filtered.usual_orders.length, 1);
    assert.equal(filtered.usual_orders[0].restaurant_name, restaurantName);
  } finally {
    await db.close();
  }
});

test('"order my usual from <restaurant>" creates a preview without placing an order', async () => {
  const { db, service, uid } = await setupPrefs();
  try {
    await placeUsualTwice(service, uid);
    const restaurantName = (await service.orderPreferences(uid)).usual_orders[0].restaurant_name;
    const shortQuery = `${restaurantName.split(' ').slice(0, 2).join(' ')}'s`;

    const command = await tryHandleOrderCommand(service, uid, `order my usual from ${shortQuery}`);
    assert.ok(command?.preview?.preview_id);
    assert.equal(command?.usualRestaurant, restaurantName);
    assert.equal(command?.preview?.items[0].dish_id, 'D0001');
    assert.equal(command?.preview?.items[0].qty, 2);
  } finally {
    await db.close();
  }
});

test('orderUsual refuses to replace a cart that already has items', async () => {
  const { db, service, uid } = await setupPrefs();
  try {
    await placeUsualTwice(service, uid);
    await service.setCartItem(uid, 'D0001', 1);
    await assert.rejects(() => service.orderUsual(uid), /cart already has items/i);
  } finally {
    await db.close();
  }
});

test('changing city marks the usual unavailable and blocks orderUsual', async () => {
  const { db, service, uid } = await setupPrefs();
  try {
    await placeUsualTwice(service, uid);
    await service.setProfile(uid, { city: 'Mumbai', diet: 'veg', allergens: [] });
    const moved = await service.orderPreferences(uid);
    assert.equal(moved.usual_orders[0].available_now, false);
    assert.match(moved.usual_orders[0].unavailable_reason ?? '', /not your current city/i);
    await assert.rejects(() => service.orderUsual(uid), /not your current city/i);
  } finally {
    await db.close();
  }
});
