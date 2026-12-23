import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { estimateTravelMinutes, validateProfile, type Profile } from '../../src/catalog.js';
import { CommerceService } from '../../src/commerce.js';
import { HttpError } from '../../src/http/errors.js';
import { buildModelProfile } from '../../src/agent/safe-text.js';

const BASE_PROFILE: Profile = {
  city: 'Bengaluru',
  diet: 'veg',
  allergens: ['gluten'],
  budget: null,
};

function setup() {
  const db = new DatabaseSync(':memory:');
  const service = new CommerceService(db);
  const a = service.register('a@example.com', 'password123', BASE_PROFILE);
  const b = service.register('b@example.com', 'password123', BASE_PROFILE);
  return { db, service, a: a.id, b: b.id };
}

test('dataset, diet, allergens, city, and budgets are enforced', () => {
  const { service, a, db } = setup();
  try {
    const menu = service.menu(a, 'R001');
    assert.equal(menu.dishes.length, 25);
    const nonVegDish = menu.dishes.find(dish => dish.id === 'D0002');
    assert.ok(nonVegDish?.blocked_for_you);
    assert.match(nonVegDish.blocked_for_you, /vegetarian/);
    assert.throws(() => service.setCartItem(a, 'D0002', 1), /vegetarian/);
    assert.throws(() => service.setCartItem(a, 'D0003', 1), /allergen/);
    assert.ok(service.search(a, {}).every(restaurant => restaurant.city === 'Bengaluru' && restaurant.is_open));
    service.setProfile(a, { ...BASE_PROFILE, budget: 100 });
    service.setCartItem(a, 'D0001', 1);
    assert.equal(service.preview(a).over_budget, true);
  } finally {
    db.close();
  }
});

test('preview requires approval, is owned and single use', () => {
  const { service, a, b, db } = setup();
  try {
    service.setCartItem(a, 'D0001', 1);
    const preview = service.preview(a);
    assert.throws(() => service.place(b, preview.preview_id, 'approve'), /invalid/);
    assert.throws(
      () => service.place(a, preview.preview_id, 'yes' as 'approve'),
      /approval/,
    );
    const result = service.place(a, preview.preview_id, 'approve');
    assert.equal(result.outcome, 'placed');
    if (result.outcome !== 'placed') return;
    assert.throws(() => service.place(a, preview.preview_id, 'approve'), /already used/);
    assert.throws(() => service.track(b, result.order_id), /not found/);
    assert.equal(service.cancel(a, result.order_id).status, 'CANCELLED');
  } finally {
    db.close();
  }
});

test('cart changes, rejection and expiry invalidate previews', () => {
  const { service, a, db } = setup();
  try {
    service.setCartItem(a, 'D0001', 1);
    const first = service.preview(a);
    service.setCartItem(a, 'D0001', 2);
    service.setCartItem(a, 'D0001', 1);
    assert.throws(() => service.place(a, first.preview_id, 'approve'), /already used/);

    const second = service.preview(a);
    service.reject(a, second.preview_id);
    assert.throws(() => service.place(a, second.preview_id, 'approve'), /already used/);

    const third = service.preview(a);
    db.prepare('UPDATE previews SET expires=0 WHERE id=?').run(third.preview_id);
    assert.throws(() => service.place(a, third.preview_id, 'approve'), /expired/);
  } finally {
    db.close();
  }
});

test('high value orders require two separate approvals', () => {
  const { service, a, db } = setup();
  try {
    service.setCartItem(a, 'D0001', 6);
    const preview = service.preview(a);
    assert.equal(preview.second_confirmation_required, true);
    assert.throws(() => service.place(a, preview.preview_id, 'approve again'), /approval/);
    const first = service.place(a, preview.preview_id, 'approve');
    assert.equal(first.outcome, 'second_confirmation_required');
    assert.throws(() => service.place(a, preview.preview_id, 'approve'), /approval/);
    const second = service.place(a, preview.preview_id, 'approve again');
    assert.equal(second.outcome, 'placed');
  } finally {
    db.close();
  }
});

test('successful placement returns validated order details after clearing cart', () => {
  const { service, a, db } = setup();
  try {
    service.setCartItem(a, 'D0001', 2);
    const preview = service.preview(a);
    const result = service.place(a, preview.preview_id, 'approve');
    assert.equal(result.outcome, 'placed');
    if (result.outcome !== 'placed') return;
    assert.deepEqual(result.items, preview.items);
    assert.equal(result.total, preview.total);
    assert.equal(result.eta_minutes, preview.eta_minutes);
    assert.ok(result.restaurant_name);
    assert.equal(service.cart(a).items.length, 0);
  } finally {
    db.close();
  }
});

test('each dataset city supports searching and ordering from its own restaurants', () => {
  const service = new CommerceService(':memory:');
  try {
    const uid = service.register('cities@example.test', 'password123', {
      city: 'Bengaluru',
      diet: 'nonveg',
      allergens: [],
    }).id;
    for (const city of ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Pune', 'Chennai']) {
      service.setProfile(uid, { city, diet: 'nonveg', allergens: [] });
      assert.equal(buildModelProfile(service.getCatalog(), service.profile(uid)).city, city);
      const results = service.search(uid, { limit: 20 });
      assert.ok(results.length, `no restaurants in ${city}`);
      assert.ok(results.every(restaurant => restaurant.city === city));
      const dish = results[0].matching_dishes[0];
      service.setCartItem(uid, dish.id, 1);
      const review = service.preview(uid);
      assert.equal(review.items[0].dish_id, dish.id);
      assert.equal(service.place(uid, review.preview_id, 'approve').outcome, 'placed');
    }
  } finally {
    service.close();
  }
});

test('changing city prevents adding or previewing dishes from previous city', () => {
  const { service, a, db } = setup();
  try {
    service.setCartItem(a, 'D0001', 1);
    const previous = service.preview(a);
    service.setProfile(a, { ...BASE_PROFILE, city: 'Mumbai' });
    assert.throws(() => service.place(a, previous.preview_id, 'approve'), /already used/);
    assert.throws(() => service.preview(a), /current city/);
    assert.throws(() => service.setCartItem(a, 'D0001', 2), /current city/);
    service.setCartItem(a, 'D0001', 0);
    const dish = service.search(a, { limit: 20 })[0].matching_dishes[0];
    assert.equal(service.setCartItem(a, dish.id, 1).items[0].dish_id, dish.id);
  } finally {
    db.close();
  }
});

test('over-budget approval is scoped to reviewed cart and requires separate order confirmation', () => {
  const { service, a, db } = setup();
  try {
    service.setProfile(a, { ...BASE_PROFILE, budget: 600 });
    service.setCartItem(a, 'D0001', 2);
    const preview = service.preview(a);
    assert.equal(preview.over_budget, true);
    assert.equal(preview.budget, 600);
    assert.throws(() => service.place(a, preview.preview_id, 'approve again'), /budget approval/);
    const budgetStep = service.place(a, preview.preview_id, 'approve');
    assert.equal(budgetStep.outcome, 'budget_approved');
    assert.equal(service.recentOrders(a).length, 0);
    assert.equal(service.place(a, preview.preview_id, 'approve').outcome, 'placed');
    assert.equal(service.profile(a).budget, 600);

    service.setCartItem(a, 'D0001', 2);
    const next = service.preview(a);
    assert.equal(service.place(a, next.preview_id, 'approve').outcome, 'budget_approved');
    service.setCartItem(a, 'D0001', 3);
    assert.throws(() => service.place(a, next.preview_id, 'approve'), /already used/);
  } finally {
    db.close();
  }
});

test('over-budget high-value order needs budget consent plus two order confirmations', () => {
  const { service, a, db } = setup();
  try {
    service.setProfile(a, { ...BASE_PROFILE, budget: 600 });
    service.setCartItem(a, 'D0001', 6);
    const preview = service.preview(a);
    assert.equal(service.place(a, preview.preview_id, 'approve').outcome, 'budget_approved');
    assert.equal(service.place(a, preview.preview_id, 'approve').outcome, 'second_confirmation_required');
    assert.equal(service.recentOrders(a).length, 0);
    assert.equal(service.place(a, preview.preview_id, 'approve again').outcome, 'placed');
  } finally {
    db.close();
  }
});

test('login rotates tokens, duplicate registration returns 409, and cancellation window + travel ETA work', () => {
  const { service, db } = setup();
  try {
    assert.throws(
      () => service.register('a@example.com', 'password123', BASE_PROFILE),
      (err: unknown) => err instanceof HttpError && err.status === 409,
    );
    assert.throws(
      () => service.login('a@example.com', 'wrong-pass'),
      (err: unknown) => err instanceof HttpError && err.status === 401,
    );
    const firstLogin = service.login('a@example.com', 'password123');
    const secondLogin = service.login('a@example.com', 'password123');
    assert.throws(() => service.authenticateToken(firstLogin.token), /Unauthorized/);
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
    service.setCartItem(uid, 'D0001', 1);
    const placed = service.place(uid, service.preview(uid).preview_id, 'approve');
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome !== 'placed') return;
    db.prepare('UPDATE orders SET created=? WHERE id=?').run(Date.now() - 60_000, placed.order_id);
    assert.equal(service.track(uid, placed.order_id).status, 'OUT_FOR_DELIVERY');
    assert.throws(() => service.cancel(uid, placed.order_id), /no longer eligible/);

    // Untrimmed city on write is trimmed so repeatLast succeeds cleanly.
    service.setProfile(uid, { city: '  Bengaluru  ', diet: 'veg', allergens: [] });
    const rebuilt = service.repeatLast(uid);
    assert.equal(rebuilt.items[0].dish_id, 'D0001');
  } finally {
    db.close();
  }
});
