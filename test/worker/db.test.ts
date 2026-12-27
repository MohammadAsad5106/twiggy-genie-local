import test from 'node:test';
import assert from 'node:assert/strict';
import type { Database } from '../../src/db.js';
import { Pool } from '../support/fake-neon-pool.js';
import { stubModule } from '../support/module-stub.js';

/** The Worker adapter is only importable once the Neon pool is stubbed. */
const NEON_MODULE = '@neondatabase/serverless';
const NEON_STUB_URL = new URL('../support/fake-neon-pool.ts', import.meta.url).href;
stubModule(NEON_MODULE, NEON_STUB_URL);

test('createNeonDatabase wraps a Neon pool that shares the BEGIN/COMMIT skeleton', async () => {
  const { createNeonDatabase } = await import('../../src/worker/db.js');
  const connectionString = 'postgresql://user:pass@db.example.test:5432/app';
  const db: Database = createNeonDatabase(connectionString);

  const [pool] = Pool.instances;
  assert.equal(pool.config.connectionString, connectionString);

  const mapped = await db.query<{ id: number }>('SELECT 1');
  assert.deepEqual(mapped.rows, [{ id: 1, label: 'kept' }]);

  const committed = await db.transaction(async tx => {
    const { rows, rowCount } = await tx.query<{ id: number }>('SELECT 1');
    assert.equal(rowCount, 1);
    return rows[0].id;
  });
  assert.equal(committed, 1);
  assert.equal(pool.released, 1);
  assert.deepEqual(pool.log, ['SELECT 1', 'BEGIN', 'SELECT 1', 'COMMIT']);

  pool.log.length = 0;
  await assert.rejects(
    db.transaction(async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.deepEqual(pool.log, ['BEGIN', 'ROLLBACK']);
  assert.equal(pool.released, 2);

  await db.close();
  assert.deepEqual(pool.log, ['BEGIN', 'ROLLBACK', 'END']);
});
