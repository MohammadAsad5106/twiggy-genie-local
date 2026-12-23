import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { createMemoryDatabase, runInTransaction } from '../../src/db.js';
import { isMainModule } from '../../src/main-module.js';

test('runInTransaction commits on success and rolls back cleanly on error', async () => {
  const db = createMemoryDatabase();
  try {
    await db.query('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
    const committed = await runInTransaction(db, async tx => {
      await tx.query('INSERT INTO items VALUES ($1, $2)', [1, 'kept']);
      return 'ok';
    });
    assert.equal(committed, 'ok');

    await assert.rejects(
      runInTransaction(db, async tx => {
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

test('isMainModule returns false for non-matching module URLs', () => {
  assert.equal(isMainModule(pathToFileURL('nonexistent-entry-point.ts').href), false);
});
