import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedLocalOrigin,
  isAllowedOrigin,
  isPlainObject,
  OrderLockCoordinator,
  parseAllowedOrigins,
  parseLoopbackHost,
  parseRequestHost,
} from '../../src/http/http-guards.js';

const originFor = (host: string, port: number) => `${'http'}://${host}:${port}`;

test('parseLoopbackHost and isAllowedLocalOrigin handle IPv4, localhost, and IPv6 [::1]', () => {
  assert.equal(parseLoopbackHost('127.0.0.1:3000')?.hostname, '127.0.0.1');
  assert.equal(parseLoopbackHost('localhost:3000')?.hostname, 'localhost');
  assert.equal(parseLoopbackHost('[::1]:3000')?.hostname, '[::1]');
  assert.equal(parseLoopbackHost('evil.example:3000'), null);
  assert.equal(parseLoopbackHost(''), null);

  assert.equal(isAllowedLocalOrigin('[::1]:3000', originFor('[::1]', 3_000), 3_000), true);
  assert.equal(isAllowedLocalOrigin('127.0.0.1:3000', originFor('127.0.0.1', 4_000), 3_000), false);
  assert.equal(isAllowedLocalOrigin('127.0.0.1:3000', originFor('evil.example', 3_000), 3_000), false);
  assert.equal(isAllowedLocalOrigin('127.0.0.1:3000', 'not-a-url', 3_000), false);
  assert.equal(isPlainObject({ ok: true }), true);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(null), false);
});

test('parseRequestHost and isAllowedOrigin support public Render/HTTPS hosts and ALLOWED_ORIGINS', () => {
  assert.equal(parseRequestHost('twiggy-genie.onrender.com')?.host, 'twiggy-genie.onrender.com');
  assert.equal(parseRequestHost(''), null);
  assert.equal(isAllowedOrigin('twiggy-genie.onrender.com', 'https://twiggy-genie.onrender.com'), true);
  assert.equal(isAllowedOrigin('twiggy-genie.onrender.com', undefined), true);
  assert.equal(isAllowedOrigin('twiggy-genie.onrender.com', 'https://evil.example'), false);
  const allowed = parseAllowedOrigins('https://client.example, https://other.example/');
  assert.equal(isAllowedOrigin('twiggy-genie.onrender.com', 'https://client.example', { allowedOrigins: allowed }), true);
  assert.equal(isAllowedOrigin('twiggy-genie.onrender.com', 'https://other.example', { allowedOrigins: allowed }), true);
});

test('OrderLockCoordinator blocks overlapping solo and group turns and releases on completion', async () => {
  const locks = new OrderLockCoordinator();
  await locks.withLock('host', 'host', () => {
    assert.equal(locks.isBusy('host'), true);
    assert.equal(locks.isBusy('guest', 'host'), true);
    assert.throws(() => locks.assertIdle('guest', 'host'), /already in progress/);
    return Promise.resolve();
  });
  assert.equal(locks.isBusy('host'), false);
  assert.equal(locks.isBusy('guest', 'host'), false);

  // Solo user locking with null groupOwner should not allow a concurrent group lock on the same uid.
  await locks.withLock('host', null, () => {
    assert.equal(locks.isBusy('guest', 'host'), true);
    return Promise.resolve();
  });
  assert.equal(locks.isBusy('guest', 'host'), false);
});
