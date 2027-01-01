import type { AddressInfo } from 'node:net';
import type { Profile } from '../../src/catalog.js';
import { createApp, type AppOptions, type GenieApp } from '../../src/http/server.js';
import { LOOPBACK_HOST, loopbackHttpUrl } from './constants.js';
import { createMemoryDatabase } from './memory-db.js';

/** Default profile for registered HTTP test users: Bengaluru, vegetarian, no allergies. */
export const TEST_PROFILE: Profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };

/** Password every registered HTTP test user shares. */
export const TEST_PASSWORD = 'test-password';

export type TestServer = {
  instance: GenieApp;
  base: string;
};

/** Options for {@link startTestServer}; the database is always injected. */
export type TestServerOptions = Omit<AppOptions, 'db'>;

const NO_SERVER_OPTIONS: TestServerOptions = {};

/** Start the Express app on an ephemeral loopback port with an in-memory database. */
export async function startTestServer(
  options: TestServerOptions = NO_SERVER_OPTIONS,
): Promise<TestServer> {
  const instance = createApp({ ...options, db: createMemoryDatabase() });
  await new Promise<void>(resolve => instance.server.listen(0, LOOPBACK_HOST, resolve));
  const address = instance.server.address() as AddressInfo;
  return { instance, base: loopbackHttpUrl(address.port) };
}

/** Register `<name>@example.test` with {@link TEST_PASSWORD} and return the bearer token. */
export async function registerAt(
  base: string,
  name: string,
  profile: unknown = TEST_PROFILE,
): Promise<string> {
  const res = await postJson(base, '/api/register', undefined, {
    email: `${name}@example.test`,
    password: TEST_PASSWORD,
    profile,
  });
  return ((await res.json()) as { token: string }).token;
}

/** JSON request headers, optionally authenticated with a bearer token. */
export function jsonHeaders(token?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/** POST a JSON body, optionally authenticated. */
export function postJson(
  base: string,
  path: string,
  token: string | undefined,
  body: unknown,
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: jsonHeaders(token),
    body: JSON.stringify(body),
  });
}

export function getCart<T>(base: string, token: string): Promise<T> {
  return fetch(`${base}/api/cart`, { headers: { authorization: `Bearer ${token}` } }).then(
    response => response.json() as Promise<T>,
  );
}
