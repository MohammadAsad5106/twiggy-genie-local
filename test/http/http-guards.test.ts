import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isAllowedLocalOrigin,
  isAllowedOrigin,
  parseAllowedOrigins,
  parseLoopbackHost,
  parseRequestHost,
} from '../../src/http/http-guards.js';
import { FOREIGN_HOST, FOREIGN_ORIGIN, LOOPBACK_HOST, PUBLIC_HOST, PUBLIC_ORIGIN } from '../support/constants.js';

const originFor = (host: string, port: number) => `${'http'}://${host}:${port}`;

/** Extra origins supplied via ALLOWED_ORIGINS. */
const ALLOWED_CLIENT_ORIGIN = 'https://client.example';
const ALLOWED_OTHER_ORIGIN = 'https://other.example';

test('parseLoopbackHost accepts IPv4, localhost and IPv6 loopback hosts and rejects anything else', () => {
  assert.equal(parseLoopbackHost(`${LOOPBACK_HOST}:3000`)?.hostname, LOOPBACK_HOST);
  assert.equal(parseLoopbackHost('localhost:3000')?.hostname, 'localhost');
  assert.equal(parseLoopbackHost('[::1]:3000')?.hostname, '[::1]');
  assert.equal(parseLoopbackHost(`${FOREIGN_HOST}:3000`), null);
  assert.equal(parseLoopbackHost(''), null);
});

test('isAllowedLocalOrigin matches the listening port and rejects foreign origins', () => {
  assert.equal(isAllowedLocalOrigin('[::1]:3000', originFor('[::1]', 3_000), 3_000), true);
  assert.equal(isAllowedLocalOrigin(`${LOOPBACK_HOST}:3000`, originFor(LOOPBACK_HOST, 4_000), 3_000), false);
  assert.equal(
    isAllowedLocalOrigin(`${LOOPBACK_HOST}:3000`, originFor('evil.example', 3_000), 3_000),
    false,
  );
  assert.equal(isAllowedLocalOrigin(`${LOOPBACK_HOST}:3000`, 'not-a-url', 3_000), false);
});

test('parseRequestHost reads public hosts and rejects an empty header', () => {
  assert.equal(parseRequestHost(PUBLIC_HOST)?.host, PUBLIC_HOST);
  assert.equal(parseRequestHost(''), null);
});

test('isAllowedOrigin accepts the same host and configured ALLOWED_ORIGINS', () => {
  assert.equal(isAllowedOrigin(PUBLIC_HOST, PUBLIC_ORIGIN), true);
  assert.equal(isAllowedOrigin(PUBLIC_HOST, undefined), true);
  assert.equal(isAllowedOrigin(PUBLIC_HOST, FOREIGN_ORIGIN), false);
  const allowed = parseAllowedOrigins(`${ALLOWED_CLIENT_ORIGIN}, ${ALLOWED_OTHER_ORIGIN}/`);
  assert.equal(isAllowedOrigin(PUBLIC_HOST, ALLOWED_CLIENT_ORIGIN, { allowedOrigins: allowed }), true);
  assert.equal(isAllowedOrigin(PUBLIC_HOST, ALLOWED_OTHER_ORIGIN, { allowedOrigins: allowed }), true);
});
