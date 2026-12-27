import test from 'node:test';
import assert from 'node:assert/strict';
import { createDatabaseFromPool, type PoolLike } from '../../src/db.js';
import { createDatabase, resolveSslConfig } from '../../src/db-postgres.js';
import { createMemoryDatabase } from '../support/memory-db.js';

type FakePool = {
  pool: PoolLike;
  log: string[];
  releases: () => number;
};

function createFakePool(): FakePool {
  const log: string[] = [];
  let releases = 0;
  const rows = [{ id: 1, label: 'kept' }];
  const client = {
    async query(sql: string): Promise<{ rows: unknown[]; rowCount: number | null }> {
      log.push(sql);
      return { rows, rowCount: rows.length };
    },
    release(): void {
      releases++;
    },
  };
  const pool: PoolLike = {
    async query(sql: string): Promise<{ rows: unknown[]; rowCount: number | null }> {
      log.push(sql);
      return { rows, rowCount: rows.length };
    },
    async connect() {
      return client;
    },
    async end(): Promise<void> {
      log.push('END');
    },
  };
  return { pool, log, releases: () => releases };
}

test('db.transaction commits on success and rolls back cleanly on error', async () => {
  const db = createMemoryDatabase();
  try {
    await db.query('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
    const committed = await db.transaction(async tx => {
      await tx.query('INSERT INTO items VALUES ($1, $2)', [1, 'kept']);
      return 'ok';
    });
    assert.equal(committed, 'ok');

    await assert.rejects(
      db.transaction(async tx => {
        await tx.query('INSERT INTO items VALUES ($1, $2)', [2, 'rolled-back']);
        throw new Error('boom');
      }),
      /boom/,
    );

    const { rows } = await db.query<{ id: number; label: string }>('SELECT id, label FROM items ORDER BY id');
    assert.deepEqual(rows, [{ id: 1, label: 'kept' }]);
  } finally {
    await db.close();
  }
});

test('createDatabaseFromPool maps query rows and owns the BEGIN/COMMIT/ROLLBACK/release skeleton', async () => {
  const { pool, log, releases } = createFakePool();
  const db = createDatabaseFromPool(pool);
  try {
    const mapped = await db.query<{ id: number }>('SELECT 1');
    assert.deepEqual(mapped.rows, [{ id: 1, label: 'kept' }]);

    const committed = await db.transaction(async tx => {
      const { rows, rowCount } = await tx.query<{ id: number }>('SELECT 1');
      assert.equal(rowCount, 1);
      return rows[0].id;
    });
    assert.equal(committed, 1);
    assert.equal(releases(), 1);
    assert.deepEqual(log, ['SELECT 1', 'BEGIN', 'SELECT 1', 'COMMIT']);

    log.length = 0;
    await assert.rejects(
      db.transaction(async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.deepEqual(log, ['BEGIN', 'ROLLBACK']);
    assert.equal(releases(), 2);
  } finally {
    log.length = 0;
    await db.close();
    assert.deepEqual(log, ['END']);
  }
});

test('createDatabase rejects the retired :memory: target and points at the test helper', () => {
  assert.throws(() => createDatabase(':memory:'), /test\/support\/memory-db\.ts/);
});

test('resolveSslConfig verifies certificates by default and needs an explicit opt-out', () => {
  const remote = 'postgresql://user:pass@db.example.test:5432/app?sslmode=require';
  const savedSslMode = process.env.PGSSLMODE;
  const savedOptOut = process.env.PGSSL_REJECT_UNAUTHORIZED;
  try {
    delete process.env.PGSSLMODE;
    delete process.env.PGSSL_REJECT_UNAUTHORIZED;
    assert.deepEqual(resolveSslConfig(remote), { rejectUnauthorized: true });
    assert.deepEqual(resolveSslConfig('postgresql://user:pass@localhost:5432/app'), false);
    assert.deepEqual(resolveSslConfig('postgresql://user:pass@db.example.test/app?sslmode=disable'), false);

    process.env.PGSSL_REJECT_UNAUTHORIZED = '0';
    assert.deepEqual(resolveSslConfig(remote), { rejectUnauthorized: false });

    delete process.env.PGSSL_REJECT_UNAUTHORIZED;
    process.env.PGSSLMODE = 'disable';
    assert.deepEqual(resolveSslConfig(remote), false);
  } finally {
    if (savedSslMode === undefined) delete process.env.PGSSLMODE;
    else process.env.PGSSLMODE = savedSslMode;
    if (savedOptOut === undefined) delete process.env.PGSSL_REJECT_UNAUTHORIZED;
    else process.env.PGSSL_REJECT_UNAUTHORIZED = savedOptOut;
  }
});
