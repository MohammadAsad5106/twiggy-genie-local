import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_STATUSES } from '../../src/catalog.js';
import type { OrderSnapshot } from '../../src/commerce.js';
import {
  buildStatusEvent,
  formatOrderStatusMessage,
  isTerminalStatus,
} from '../../src/order-stream-core.js';

const SNAPSHOT: OrderSnapshot = {
  order_id: 'o1',
  status: 'PLACED',
  cart: {
    items: [{ dish_id: 'D0001', name: 'Masala Dosa', restaurant_id: 'R001', qty: 2, price: 120 }],
    total: 240,
    restaurant_id: 'R001',
  },
  created: 1_700_000_000_000,
  restaurant_name: 'Dosa Palace',
  eta_minutes: 25,
};

test('order status messages name the restaurant and address the right audience', () => {
  assert.equal(formatOrderStatusMessage('PLACED', 'Dosa Palace'), 'Order placed at Dosa Palace.');
  assert.equal(formatOrderStatusMessage('PLACED', 'Dosa Palace', true), 'Shared order placed at Dosa Palace.');
  assert.equal(formatOrderStatusMessage('PREPARING', 'Dosa Palace'), 'Dosa Palace is preparing your food.');
  assert.equal(
    formatOrderStatusMessage('PREPARING', 'Dosa Palace', true),
    'Dosa Palace is preparing the shared order.',
  );
  assert.equal(
    formatOrderStatusMessage('DELIVERED', 'Dosa Palace'),
    'Your order from Dosa Palace has been delivered.',
  );
  assert.equal(
    formatOrderStatusMessage('CANCELLED', null, true),
    'The shared order from the restaurant was cancelled.',
  );
});

test('only a delivered or cancelled status ends the stream', () => {
  const terminal = ORDER_STATUSES.filter(isTerminalStatus);
  assert.deepEqual(terminal, ['DELIVERED']);
  assert.equal(isTerminalStatus('CANCELLED'), true);
  assert.equal(isTerminalStatus('OUT_FOR_DELIVERY'), false);
});

test('a private status event reports the stage position without order contents', () => {
  const event = buildStatusEvent(SNAPSHOT, null, true, { ownerUid: 'u1', shared: false });
  assert.equal(event.order_id, 'o1');
  assert.equal(event.status, 'PLACED');
  assert.equal(event.previous_status, null);
  assert.equal(event.stage_index, 0);
  assert.equal(event.total_stages, ORDER_STATUSES.length);
  assert.equal(event.initial, true);
  assert.equal(event.message, 'Order placed at Dosa Palace.');
  assert.equal(event.shared, undefined);
  assert.equal(event.items, undefined);
  assert.equal(event.total, undefined);
});

test('a shared status event includes group metadata, items and total', () => {
  const cancelled: OrderSnapshot = { ...SNAPSHOT, status: 'CANCELLED' };
  const event = buildStatusEvent(cancelled, 'PREPARING', false, {
    ownerUid: 'owner1',
    shared: true,
    groupCode: 'G1',
  });
  assert.equal(event.status, 'CANCELLED');
  assert.equal(event.previous_status, 'PREPARING');
  assert.equal(event.stage_index, -1);
  assert.equal(event.shared, true);
  assert.equal(event.group_code, 'G1');
  assert.deepEqual(event.items, SNAPSHOT.cart.items);
  assert.equal(event.total, 240);
  assert.equal(event.message, 'The shared order from Dosa Palace was cancelled.');
});
