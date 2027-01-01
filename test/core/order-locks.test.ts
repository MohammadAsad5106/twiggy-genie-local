import test from 'node:test';
import assert from 'node:assert/strict';
import { OrderLockCoordinator } from '../../src/order-locks.js';

test('OrderLockCoordinator blocks overlapping solo and group turns and releases on completion', async () => {
  const locks = new OrderLockCoordinator();
  await locks.withLock('host', ['host'], () => {
    assert.equal(locks.isBusy('host'), true);
    assert.equal(locks.isBusy('guest', ['host']), true);
    assert.throws(() => locks.assertIdle('guest', ['host']), /already in progress/);
    return Promise.resolve();
  });
  assert.equal(locks.isBusy('host'), false);
  assert.equal(locks.isBusy('guest', ['host']), false);

  // Solo user locking with no group owners must not allow a concurrent group lock on the same uid.
  await locks.withLock('host', [], () => {
    assert.equal(locks.isBusy('guest', ['host']), true);
    return Promise.resolve();
  });
  assert.equal(locks.isBusy('guest', ['host']), false);
});

test('OrderLockCoordinator claims and releases every group owner in one lock', async () => {
  const locks = new OrderLockCoordinator();
  await locks.withLock('guest', ['old-host', null, 'new-host'], async () => {
    assert.equal(locks.isBusy('guest'), true);
    assert.equal(locks.isBusy('outsider', ['old-host']), true);
    assert.equal(locks.isBusy('outsider', ['new-host']), true);
    assert.equal(locks.isBusy('outsider', ['other-host']), false);
    await Promise.resolve();
  });
  assert.equal(locks.isBusy('outsider', ['old-host']), false);
  assert.equal(locks.isBusy('outsider', ['new-host']), false);
  assert.equal(locks.isBusy('guest'), false);
});
