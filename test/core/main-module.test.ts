import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainModule } from '../../src/main-module.js';

test('isMainModule matches the running entry script and rejects any other module URL', () => {
  // Positive branch: the module URL and argv entry resolve to the same file.
  assert.equal(isMainModule(import.meta.url, fileURLToPath(import.meta.url)), true);
  // Negative branch: an unrelated module URL never matches the test runner entry.
  assert.equal(isMainModule(pathToFileURL('nonexistent-entry-point.ts').href), false);
});
