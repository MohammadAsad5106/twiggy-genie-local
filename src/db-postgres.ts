import pg from 'pg';
import { createDatabaseFromPool, type Database } from './db.js';

/**
 * Node-only PostgreSQL adapter. The Workers bundle must never import this file
 * because it depends on the `pg` TCP driver.
 */

export type PostgresSslConfig = false | { rejectUnauthorized: boolean };

const DISABLE_VERIFICATION_ENV = 'PGSSL_REJECT_UNAUTHORIZED';
const INSECURE_VALUES = new Set(['0', 'false', 'no', 'off']);
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function verificationDisabled(): boolean {
  const value = process.env[DISABLE_VERIFICATION_ENV]?.trim().toLowerCase();
  return value != null && INSECURE_VALUES.has(value);
}

/**
 * PostgreSQL TLS policy. Certificate validation is ON by default for every
 * encrypted connection, including remote hosts and `sslmode=require`.
 *
 * Opt out only when the provider's CA is not in the Node trust store by setting
 * `PGSSL_REJECT_UNAUTHORIZED=0` (also accepts `false`, `no`, `off`). That is an
 * explicit, documented choice and never the default. `sslmode=disable` (env or
 * URL) and loopback hosts without an explicit mode stay unencrypted.
 */
export function resolveSslConfig(connectionString: string): PostgresSslConfig {
  const envSslMode = process.env.PGSSLMODE?.trim().toLowerCase();
  let host = '';
  let urlSslMode = '';
  try {
    const parsed = new URL(connectionString);
    host = parsed.hostname.toLowerCase();
    urlSslMode = parsed.searchParams.get('sslmode')?.toLowerCase() ?? '';
  } catch {
    return false;
  }

  const requestedMode = envSslMode || urlSslMode;
  if (requestedMode === 'disable') return false;
  const sslMode = requestedMode === 'prefer' ? '' : requestedMode;
  if (!sslMode && LOOPBACK_HOSTNAMES.has(host)) return false;

  return { rejectUnauthorized: !verificationDisabled() };
}

export function createPostgresDatabase(connectionString: string): Database {
  const pool = new pg.Pool({
    connectionString,
    ssl: resolveSslConfig(connectionString),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  return createDatabaseFromPool(pool);
}

export function createDatabase(target: string): Database {
  if (target === ':memory:') {
    throw new Error(
      'The in-memory database is test-only now: import createMemoryDatabase from test/support/memory-db.ts and pass it as the `db` option instead of a :memory: databaseUrl.',
    );
  }
  return createPostgresDatabase(target);
}
