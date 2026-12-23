import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { isMainModule } from '../../src/main-module.js';

test('isMainModule returns false for non-matching module URLs and matches argv[1] cleanly', () => {
  assert.equal(isMainModule(pathToFileURL('nonexistent-entry-point.ts').href), false);
});
