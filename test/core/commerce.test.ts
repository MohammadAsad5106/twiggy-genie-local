import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateTravelMinutes, validateProfile, type Profile } from '../../src/catalog.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../../src/db.js';
import { HttpError } from '../../src/http/errors.js';
import { buildModelProfile } from '../../src/agent/safe-text.js';

const BASE_PROFILE: Profile = {
  city: 'Bengaluru',
  diet: 'veg',
  allergens: ['gluten'],
  budget: null,
};

async function setup() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db);
  const a = await service.register('a@example.com', 'password123', BASE_PROFILE);
  const b = await service.register('b@example.com', 'password123', BASE_PROFILE);
  return { db, service, a: a.id, b: b.id };
}

test('dataset, diet, allergens, city, and budgets are enforced', async () => {
  const { service, a, db } = await setup();
  try {
    const menu = await service.menu(a, 'R001');
    assert.equal(menu.dishes.length, 25);
    const nonVegDish = menu.dishes.find(dish => dish.id === 'D0002');
    assert.ok(nonVegDish?.blocked_for_you);
    assert.match(nonVegDish.blocked_for_you, /vegetarian/);
    await assert.rejects(() => service.setCartItem(a, 'D0002', 1), /vegetarian/);
    await assert.rejects(() => service.setCartItem(a, 'D0003', 1), /allergen/);
    assert.ok((await service.search(a, {})).every(restaurant => restaurant.city === 'Bengaluru' && restaurant.is_open));
    await service.setProfile(a, { ...BASE_PROFILE, budget: 100 });
    await service.setCartItem(a, 'D0001', 1);
    assert.equal((await service.preview(a)).over_budget, true);
  } finally {
    await db.close();
  }
});

test('preview requires approval, is owned and single use', async () => {
  const { service, a, b, db } = await setup();
  try {
    await service.setCartItem(a, 'D0001', 1);
    const preview = await service.preview(a);
    await assert.rejects(() => service.place(b, preview.preview_id, 'approve'), /invalid/);
    await assert.rejects(
      () => service.place(a, preview.preview_id, 'yes' as 'approve'),
      /approval/,
    );
    const result = await service.place(a, preview.preview_id, 'approve');
    assert.equal(result.outcome, 'placed');
    if (result.outcome !== 'placed') return;
    await assert.rejects(() => service.place(a, preview.preview_id, 'approve'), /already used/);
    await assert.rejects(() => service.track(b, result.order_id), /not found/);
    assert.equal((await service.cancel(a, result.order_id)).status, 'CANCELLED');
  } finally {
    await db.close();
  }
});

test('cart changes, rejection and expiry invalidate previews', async () => {
  const { service, a, db } = await setup();
  try {
    await service.setCartItem(a, 'D0001', 1);
    const first = await service.preview(a);
    await service.setCartItem(a, 'D0001', 2);
    await service.setCartItem(a, 'D0001', 1);
    await assert.rejects(() => service.place(a, first.preview_id, 'approve'), /already used/);

    const second = await service.preview(a);
    await service.reject(a, second.preview_id);
    await assert.rejects(() => service.place(a, second.preview_id, 'approve'), /already used/);

    const third = await service.preview(a);
    await db.query('UPDATE previews SET expires = 0 WHERE id = $1', [third.preview_id]);
    await assert.rejects(() => service.place(a, third.preview_id, 'approve'), /expired/);
  } finally {
    await db.close();
  }
});

test('high value orders require two separate approvals', async () => {
  const { service, a, db } = await setup();
  try {
    await service.setCartItem(a, 'D0001', 6);
    const preview = await service.preview(a);
    assert.equal(preview.second_confirmation_required, true);
    await assert.rejects(() => service.place(a, preview.preview_id, 'approve again'), /approval/);
    const first = await service.place(a, preview.preview_id, 'approve');
    assert.equal(first.outcome, 'second_confirmation_required');
    await assert.rejects(() => service.place(a, preview.preview_id, 'approve'), /approval/);
    const second = await service.place(a, preview.preview_id, 'approve again');
    assert.equal(second.outcome, 'placed');
  } finally {
    await db.close();
  }
});

test('successful placement returns validated order details after clearing cart', async () => {
  const { service, a, db } = await setup();
  try {
    await service.setCartItem(a, 'D0001', 2);
    const preview = await service.preview(a);
    const result = await service.place(a, preview.preview_id, 'approve');
    assert.equal(result.outcome, 'placed');
    if (result.outcome !== 'placed') return;
    assert.deepEqual(result.items, preview.items);
    assert.equal(result.total, preview.total);
    assert.equal(result.eta_minutes, preview.eta_minutes);
    assert.ok(result.restaurant_name);
    assert.equal((await service.cart(a)).items.length, 0);
  } finally {
    await db.close();
  }
});

test('each dataset city supports searching and ordering from its own restaurants', async () => {
  const service = new CommerceService(':memory:');
  try {
    const uid = (
      await service.register('cities@example.test', 'password123', {
        city: 'Bengaluru',
        diet: 'nonveg',
        allergens: [],
      })
    ).id;
    for (const city of ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Pune', 'Chennai']) {
      await service.setProfile(uid, { city, diet: 'nonveg', allergens: [] });
      assert.equal(buildModelProfile(service.getCatalog(), await service.profile(uid)).city, city);
      const results = await service.search(uid, { limit: 20 });
      assert.ok(results.length, `no restaurants in ${city}`);
      assert.ok(results.every(restaurant => restaurant.city === city));
      const dish = results[0].matching_dishes[0];
      await service.setCartItem(uid, dish.id, 1);
      const review = await service.preview(uid);
      assert.equal(review.items[0].dish_id, dish.id);
      assert.equal((await service.place(uid, review.preview_id, 'approve')).outcome, 'placed');
    }
  } finally {
    await service.close();
  }
});

test('changing city prevents adding or previewing dishes from previous city', async () => {
  const { service, a, db } = await setup();
  try {
    await service.setCartItem(a, 'D0001', 1);
    const previous = await service.preview(a);
    await service.setProfile(a, { ...BASE_PROFILE, city: 'Mumbai' });
    await assert.rejects(() => service.place(a, previous.preview_id, 'approve'), /already used/);
    await assert.rejects(() => service.preview(a), /current city/);
    await assert.rejects(() => service.setCartItem(a, 'D0001', 2), /current city/);
    await service.setCartItem(a, 'D0001', 0);
    const dish = (await service.search(a, { limit: 20 }))[0].matching_dishes[0];
    assert.equal((await service.setCartItem(a, dish.id, 1)).items[0].dish_id, dish.id);
  } finally {
    await db.close();
  }
});

test('over-budget approval is scoped to reviewed cart and requires separate order confirmation', async () => {
  const { service, a, db } = await setup();
  try {
    await service.setProfile(a, { ...BASE_PROFILE, budget: 600 });
    await service.setCartItem(a, 'D0001', 2);
    const preview = await service.preview(a);
    assert.equal(preview.over_budget, true);
    assert.equal(preview.budget, 600);
    await assert.rejects(() => service.place(a, preview.preview_id, 'approve again'), /budget approval/);
    const budgetStep = await service.place(a, preview.preview_id, 'approve');
    assert.equal(budgetStep.outcome, 'budget_approved');
    assert.equal((await service.recentOrders(a)).length, 0);
    assert.equal((await service.place(a, preview.preview_id, 'approve')).outcome, 'placed');
    assert.equal((await service.profile(a)).budget, 600);

    await service.setCartItem(a, 'D0001', 2);
    const next = await service.preview(a);
    assert.equal((await service.place(a, next.preview_id, 'approve')).outcome, 'budget_approved');
    await service.setCartItem(a, 'D0001', 3);
    await assert.rejects(() => service.place(a, next.preview_id, 'approve'), /already used/);
  } finally {
    await db.close();
  }
});

test('over-budget high-value order needs budget consent plus two order confirmations', async () => {
  const { service, a, db } = await setup();
  try {
    await service.setProfile(a, { ...BASE_PROFILE, budget: 600 });
    await service.setCartItem(a, 'D0001', 6);
    const preview = await service.preview(a);
    assert.equal((await service.place(a, preview.preview_id, 'approve')).outcome, 'budget_approved');
    assert.equal((await service.place(a, preview.preview_id, 'approve')).outcome, 'second_confirmation_required');
    assert.equal((await service.recentOrders(a)).length, 0);
    assert.equal((await service.place(a, preview.preview_id, 'approve again')).outcome, 'placed');
  } finally {
    await db.close();
  }
});

test('login rotates tokens, duplicate registration returns 409, and cancellation window + travel ETA work', async () => {
  const { service, db } = await setup();
  try {
    await assert.rejects(
      () => service.register('a@example.com', 'password123', BASE_PROFILE),
      (err: unknown) => err instanceof HttpError && err.status === 409,
    );
    await assert.rejects(
      () => service.login('a@example.com', 'wrong-pass'),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
    const firstLogin = await service.login('a@example.com', 'password123');
    const secondLogin = await service.login('a@example.com', 'password123');
    await assert.rejects(() => service.authenticateToken(firstLogin.token), /Unauthorized/);
    const uid = secondLogin.id;

    // Profile validation rejects invalid coordinates, negative budget, bad diet.
    assert.throws(() => validateProfile({ city: '', diet: 'veg', allergens: [] }), /Invalid profile/);
    assert.throws(() => validateProfile({ city: 'Pune', diet: 'keto', allergens: [] }), /Invalid profile/);
    assert.throws(() => validateProfile({ city: 'Pune', diet: 'veg', allergens: [], budget: -10 }), /Invalid profile/);
    assert.throws(() => validateProfile({ city: 'Pune', diet: 'veg', allergens: [], lat: 95, lng: 0 }), /Invalid profile/);

    // Travel time uses Haversine when coordinates exist and 20m otherwise.
    const restaurant = service.getCatalog().restaurants[0];
    assert.equal(estimateTravelMinutes(BASE_PROFILE, restaurant), 20);
    const zeroDist = estimateTravelMinutes(
      { ...BASE_PROFILE, lat: restaurant.lat, lng: restaurant.lng },
      restaurant,
    );
    assert.equal(zeroDist, 5);

    // Order becomes un-cancellable once PREPARING (>= 40s old).
    await service.setCartItem(uid, 'D0001', 1);
    const placed = await service.place(uid, (await service.preview(uid)).preview_id, 'approve');
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome !== 'placed') return;
    await db.query('UPDATE orders SET created = $1 WHERE id = $2', [Date.now() - 60_000, placed.order_id]);
    assert.equal((await service.track(uid, placed.order_id)).status, 'OUT_FOR_DELIVERY');
    await assert.rejects(() => service.cancel(uid, placed.order_id), /no longer eligible/);

    // Untrimmed city on write is trimmed so repeatLast succeeds cleanly.
    await service.setProfile(uid, { city: '  Bengaluru  ', diet: 'veg', allergens: [] });
    const rebuilt = await service.repeatLast(uid);
    assert.equal(rebuilt.items[0].dish_id, 'D0001');
  } finally {
    await db.close();
  }
});
