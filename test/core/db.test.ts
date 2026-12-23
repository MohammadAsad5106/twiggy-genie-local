import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { runInTransaction } from '../../src/db.js';
import { isMainModule } from '../../src/main-module.js';

test('runInTransaction commits on success and rolls back cleanly on error', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
    const committed = runInTransaction(db, () => {
      db.prepare('INSERT INTO items VALUES(1, ?)').run('kept');
      return 'ok';
    });
    assert.equal(committed, 'ok');

    assert.throws(() => {
      runInTransaction(db, () => {
        db.prepare('INSERT INTO items VALUES(2, ?)').run('rolled-back');
        throw new Error('boom');
      });
    }, /boom/);

    const rows = (db.prepare('SELECT id, label FROM items').all() as Array<{ id: number; label: string }>).map(
      row => ({ id: row.id, label: row.label }),
    );
    assert.deepEqual(rows, [{ id: 1, label: 'kept' }]);
  } finally {
    db.close();
  }
});

test('isMainModule returns false for non-matching module URLs', () => {
  assert.equal(isMainModule(pathToFileURL('nonexistent-entry-point.ts').href), false);
});
