import test from 'node:test';
import assert from 'node:assert/strict';
import { CommerceService } from '../../src/commerce.js';
import { tryHandleOrderCommand } from '../../src/agent/order-requests.js';

test('tryHandleOrderCommand handles history, repeat, tracking, Hindi status, and cancellation', () => {
  const service = new CommerceService(':memory:');
  try {
    const uid = service.register('orders@example.test', 'password123', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    }).id;

    assert.equal(tryHandleOrderCommand(service, uid, 'find me dinner'), undefined);
    assert.match(tryHandleOrderCommand(service, uid, 'show my order history')?.reply ?? '', /no previous orders/);
    assert.match(tryHandleOrderCommand(service, uid, 'track my order')?.reply ?? '', /no previous orders/);

    service.setCartItem(uid, 'D0001', 1);
    const placed = service.place(uid, service.preview(uid).preview_id, 'approve');
    assert.equal(placed.outcome, 'placed');
    if (placed.outcome !== 'placed') return;

    const history = tryHandleOrderCommand(service, uid, 'show my order history');
    assert.match(history?.reply ?? '', /Your recent orders/);
    assert.match(history?.reply ?? '', /Mysore Masala Dosa/);

    const hindiTrack = tryHandleOrderCommand(service, uid, 'mera order kahan hai');
    assert.match(hindiTrack?.reply ?? '', /Order status: placed/);

    const repeated = tryHandleOrderCommand(service, uid, 'repeat my last order');
    assert.ok(repeated?.preview?.preview_id);
    service.setCartItem(uid, 'D0001', 0);

    const cancelled = tryHandleOrderCommand(service, uid, 'cancel my last order');
    assert.equal(cancelled?.cancelled, true);
    assert.equal(service.track(uid, placed.order_id).status, 'CANCELLED');
  } finally {
    service.close();
  }
});
