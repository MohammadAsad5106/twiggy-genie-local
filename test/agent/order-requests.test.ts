import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { tryHandleOrderCommand } from '../../src/agent/order-requests.js';

async function setupOrders() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const uid = (
    await service.register('orders@example.test', 'password123', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    })
  ).id;
  return { db, service, uid };
}

/** Place one Mysore Masala Dosa and return the order id. */
async function placeDosa(service: CommerceService, uid: string): Promise<string> {
  await service.setCartItem(uid, 'D0001', 1);
  const preview = await service.preview(uid);
  const placed = await service.place(uid, preview.preview_id, 'approve');
  assert.equal(placed.outcome, 'placed');
  if (placed.outcome !== 'placed') throw new Error('Expected placed outcome');
  return placed.order_id;
}

test('tryHandleOrderCommand leaves unrelated messages to the model', async () => {
  const { db, service, uid } = await setupOrders();
  try {
    assert.equal(await tryHandleOrderCommand(service, uid, 'find me dinner'), undefined);
  } finally {
    await db.close();
  }
});

test('history and tracking report no previous orders before the first order', async () => {
  const { db, service, uid } = await setupOrders();
  try {
    assert.match((await tryHandleOrderCommand(service, uid, 'show my order history'))?.reply ?? '', /no previous orders/);
    assert.match((await tryHandleOrderCommand(service, uid, 'track my order'))?.reply ?? '', /no previous orders/);
  } finally {
    await db.close();
  }
});

test('order history lists the placed order', async () => {
  const { db, service, uid } = await setupOrders();
  try {
    await placeDosa(service, uid);
    const history = await tryHandleOrderCommand(service, uid, 'show my order history');
    assert.match(history?.reply ?? '', /Your recent orders/);
    assert.match(history?.reply ?? '', /Mysore Masala Dosa/);
  } finally {
    await db.close();
  }
});

test('a Hindi status question answers with the current order status', async () => {
  const { db, service, uid } = await setupOrders();
  try {
    await placeDosa(service, uid);
    const hindiTrack = await tryHandleOrderCommand(service, uid, 'mera order kahan hai');
    assert.match(hindiTrack?.reply ?? '', /Order status: placed/);
  } finally {
    await db.close();
  }
});

test('"repeat my last order" rebuilds a preview from history', async () => {
  const { db, service, uid } = await setupOrders();
  try {
    await placeDosa(service, uid);
    const repeated = await tryHandleOrderCommand(service, uid, 'repeat my last order');
    assert.ok(repeated?.preview?.preview_id);
  } finally {
    await db.close();
  }
});

test('"cancel my last order" cancels the order placed in this conversation', async () => {
  const { db, service, uid } = await setupOrders();
  try {
    const orderId = await placeDosa(service, uid);
    const cancelled = await tryHandleOrderCommand(service, uid, 'cancel my last order');
    assert.equal(cancelled?.cancelled, true);
    assert.equal((await service.track(uid, orderId)).status, 'CANCELLED');
  } finally {
    await db.close();
  }
});
