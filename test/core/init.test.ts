import test from 'node:test';
import assert from 'node:assert/strict';
import { lazyInit } from '../../src/init.js';

test('lazyInit runs the schema work once and reuses the same promise', async () => {
  let runs = 0;
  const init = lazyInit(async () => {
    runs += 1;
    await Promise.resolve();
  });

  const first = init();
  const concurrent = init();
  assert.equal(first, concurrent);
  await Promise.all([first, concurrent, init()]);
  assert.equal(runs, 1);
});

test('lazyInit forgets a failed run so the next caller retries', async () => {
  let runs = 0;
  const init = lazyInit(async () => {
    runs += 1;
    if (runs === 1) throw new Error('database unavailable');
  });

  await assert.rejects(() => init(), /database unavailable/);
  await init();
  assert.equal(runs, 2);
});
