import test from 'node:test';
import assert from 'node:assert/strict';
import { tryHandleOrderCommand } from '../../src/agent/order-requests.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../../src/db.js';
import { DEMO_USERS, seedDemoUsers } from '../../src/demo-users.js';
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

test('restaurant query matching handles possessives and partial names', () => {
  assert.equal(normalizeRestaurantQuery("Meghana's"), 'meghana');
  assert.equal(restaurantMatchesQuery('Meghana Foods', "Meghana's"), true);
  assert.equal(restaurantMatchesQuery('Chaat Hub 1', "Chaat Hub's"), true);
  assert.equal(restaurantMatchesQuery('Chaat Hub 1', 'Dosa Express'), false);
});

test('preference memory derives usual orders, respects profile changes, and rebuilds previews safely', async () => {
  const service = new CommerceService(':memory:');
  try {
    const uid = (
      await service.register('prefs@example.test', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
      })
    ).id;

    // Empty history starts clean.
    const initial = await service.orderPreferences(uid);
    assert.equal(initial.total_orders, 0);
    assert.deepEqual(initial.usual_orders, []);

    // Place D0001 (qty 2) twice, plus one cancelled order (qty 1) that must be excluded.
    await placeDish(service, uid, 'D0001', 2);
    await placeDish(service, uid, 'D0001', 2);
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

    // Filter by possessive restaurant name.
    const restaurantName = prefs.usual_orders[0].restaurant_name;
    const shortQuery = `${restaurantName.split(' ').slice(0, 2).join(' ')}'s`;
    const filtered = await runTool(service, uid, 'get_usual_orders', { restaurant_name: shortQuery });
    assert.equal(filtered.usual_orders.length, 1);
    assert.equal(filtered.usual_orders[0].restaurant_name, restaurantName);

    // Direct chat command "order my usual from <restaurant>" creates a preview without placing.
    const command = await tryHandleOrderCommand(service, uid, `order my usual from ${shortQuery}`);
    assert.ok(command?.preview?.preview_id);
    assert.equal(command?.usualRestaurant, restaurantName);
    assert.equal(command?.preview?.items[0].dish_id, 'D0001');
    assert.equal(command?.preview?.items[0].qty, 2);

    // Non-empty cart blocks ordering usual.
    await assert.rejects(() => service.orderUsual(uid), /cart already has items/i);
    await service.setCartItem(uid, 'D0001', 0);

    // Changing city marks usual unavailable and blocks orderUsual.
    await service.setProfile(uid, { city: 'Mumbai', diet: 'veg', allergens: [] });
    const moved = await service.orderPreferences(uid);
    assert.equal(moved.usual_orders[0].available_now, false);
    assert.match(moved.usual_orders[0].unavailable_reason ?? '', /not your current city/i);
    await assert.rejects(() => service.orderUsual(uid), /not your current city/i);
  } finally {
    await service.close();
  }
});

test('seedDemoUsers idempotently provisions the three test users with historical usual orders', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db);
  try {
    await seedDemoUsers(service, db);
    // Calling a second time must be a safe no-op.
    await seedDemoUsers(service, db);

    assert.equal(DEMO_USERS.length, 3);

    // 1. Veg, peanut allergy, budget 400, Bengaluru -> Fruit Custard (Large) INR 223
    const veg = await service.login('veg-demo@twiggy.test', 'TwiggyDemo123!');
    assert.deepEqual(veg.profile, { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 400 });
    const vegPrefs = await service.orderPreferences(veg.id);
    assert.equal(vegPrefs.total_orders, 2);
    assert.equal(vegPrefs.usual_orders[0].items[0].dish_id, 'D1960');
    assert.equal(vegPrefs.usual_orders[0].items[0].name, 'Fruit Custard (Large)');
    assert.equal(vegPrefs.usual_orders[0].items[0].price, 223);
    assert.equal(vegPrefs.usual_orders[0].available_now, true);
    assert.equal((await service.activeOrders(veg.id)).length, 0);
    const vegUsualPreview = await service.orderUsual(veg.id);
    assert.equal(vegUsualPreview.preview.total, 223);

    // 2. Jain, no allergies, budget 500, Mumbai -> Idli Sambar INR 272
    const jain = await service.login('jain-demo@twiggy.test', 'TwiggyDemo123!');
    assert.deepEqual(jain.profile, { city: 'Mumbai', diet: 'jain', allergens: [], budget: 500 });
    const jainPrefs = await service.orderPreferences(jain.id);
    assert.equal(jainPrefs.total_orders, 2);
    assert.equal(jainPrefs.usual_orders[0].items[0].dish_id, 'D0030');
    assert.equal(jainPrefs.usual_orders[0].available_now, true);
    assert.equal((await service.activeOrders(jain.id)).length, 0);
    const jainUsualPreview = await service.orderUsual(jain.id);
    assert.equal(jainUsualPreview.preview.total, 272);

    // 3. Non-veg, no allergies, budget 500, Bengaluru -> Chettinad Chicken INR 286
    const nonveg = await service.login('nonveg-demo@twiggy.test', 'TwiggyDemo123!');
    assert.deepEqual(nonveg.profile, { city: 'Bengaluru', diet: 'nonveg', allergens: [], budget: 500 });
    const nonvegPrefs = await service.orderPreferences(nonveg.id);
    assert.equal(nonvegPrefs.total_orders, 2);
    assert.equal(nonvegPrefs.usual_orders[0].items[0].dish_id, 'D0002');
    assert.equal(nonvegPrefs.usual_orders[0].available_now, true);
    assert.equal((await service.activeOrders(nonveg.id)).length, 0);
    const nonvegUsualPreview = await service.orderUsual(nonveg.id);
    assert.equal(nonvegUsualPreview.preview.total, 286);
  } finally {
    await db.close();
  }
});
