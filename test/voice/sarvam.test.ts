import test from 'node:test';
import assert from 'node:assert/strict';
import { createSarvam } from '../../src/voice/sarvam.js';

test('createSarvam exposes connectStt and connectTts methods', () => {
  const client = createSarvam('test-api-key');
  assert.equal(typeof client.connectStt, 'function');
  assert.equal(typeof client.connectTts, 'function');
});
