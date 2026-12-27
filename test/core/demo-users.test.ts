import test from 'node:test';
import assert from 'node:assert/strict';
import type { Profile } from '../../src/catalog.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { DEMO_PASSWORD, DEMO_USERS, seedDemoUsers } from '../../src/demo-users.js';
import { createMemoryDatabase } from '../support/memory-db.js';

const TWO_HOURS_MS = 2 * 60 * 60 * 1_000;

async function ordersFor(db: ReturnType<typeof createMemoryDatabase>, uid: string) {
  const { rows } = await db.query<{ id: string; created: number | string }>(
    'SELECT id, created FROM orders WHERE user_id = $1 ORDER BY created',
    [uid],
  );
  return rows;
}

async function userCount(db: ReturnType<typeof createMemoryDatabase>): Promise<number> {
  const { rows } = await db.query<{ count: number | string }>('SELECT COUNT(*) AS count FROM users');
  return Number(rows[0].count);
}

test('seedDemoUsers creates the demo accounts, backdates their orders and is idempotent', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    await seedDemoUsers(service, db);

    assert.equal(await userCount(db), DEMO_USERS.length);
    assert.ok(DEMO_USERS.every(spec => spec.demoPassword === DEMO_PASSWORD));

    const seededAt = Date.now();
    for (const spec of DEMO_USERS) {
      // The documented demo credentials work, so the accounts really were created once.
      const login = await service.login(spec.email, spec.demoPassword);
      assert.deepEqual(await service.authenticateToken(login.token), {
        id: login.id,
        profile: spec.profile as Profile,
      });

      const orders = await ordersFor(db, login.id);
      assert.equal(orders.length, spec.usual.repeatCount, `${spec.email} historical order count`);
      for (const order of orders) {
        // Backdated well before "now" so they read as completed history, not live deliveries.
        assert.ok(
          Number(order.created) <= seededAt - TWO_HOURS_MS,
          `${spec.email} order must be backdated`,
        );
      }
      const tracked = await service.recentOrders(login.id, spec.usual.repeatCount);
      assert.ok(tracked.every(order => order.status === 'DELIVERED'));
    }

    // Rerunning must neither duplicate accounts nor place more orders.
    await seedDemoUsers(service, db);
    assert.equal(await userCount(db), DEMO_USERS.length);
    for (const spec of DEMO_USERS) {
      const login = await service.login(spec.email, spec.demoPassword);
      assert.equal((await ordersFor(db, login.id)).length, spec.usual.repeatCount);
    }
  } finally {
    await db.close();
  }
});

test('seedDemoUsers provisions demo profiles whose usual orders can be rebuilt immediately', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    await seedDemoUsers(service, db);
    // Calling a second time must be a safe no-op.
    await seedDemoUsers(service, db);

    assert.equal(DEMO_USERS.length, 3);

    // 1. Veg, peanut allergy, budget 400, Bengaluru -> Fruit Custard (Large) INR 223
    const veg = await service.login('veg-demo@twiggy.test', DEMO_PASSWORD);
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
    const jain = await service.login('jain-demo@twiggy.test', DEMO_PASSWORD);
    assert.deepEqual(jain.profile, { city: 'Mumbai', diet: 'jain', allergens: [], budget: 500 });
    const jainPrefs = await service.orderPreferences(jain.id);
    assert.equal(jainPrefs.total_orders, 2);
    assert.equal(jainPrefs.usual_orders[0].items[0].dish_id, 'D0030');
    assert.equal(jainPrefs.usual_orders[0].available_now, true);
    assert.equal((await service.activeOrders(jain.id)).length, 0);
    const jainUsualPreview = await service.orderUsual(jain.id);
    assert.equal(jainUsualPreview.preview.total, 272);

    // 3. Non-veg, no allergies, budget 500, Bengaluru -> Chettinad Chicken INR 286
    const nonveg = await service.login('nonveg-demo@twiggy.test', DEMO_PASSWORD);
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
