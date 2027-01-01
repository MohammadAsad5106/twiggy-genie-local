import test from 'node:test';
import assert from 'node:assert/strict';
import { llmConfig } from '../../src/agent/llm-config.js';

import { loopbackHttpUrl } from '../support/constants.js';

/** Local model endpoint used only to check that `LLM_BASE_URL` is trimmed. */
const LOCAL_LLM_BASE = `${loopbackHttpUrl(9999)}/v1`;

test('llmConfig resolves custom LLM_* and fallback NEBIUS_* credentials from env', () => {
  const localBase = LOCAL_LLM_BASE;
  const custom = llmConfig({
    LLM_API_KEY: ' custom-key ',
    LLM_MODEL: ' custom-model ',
    LLM_BASE_URL: ` ${localBase} `,
    NEBIUS_API_KEY: 'ignored-key',
  });
  assert.deepEqual(custom, {
    key: 'custom-key',
    model: 'custom-model',
    base: localBase,
    custom: true,
  });

  const fallback = llmConfig({
    NEBIUS_API_KEY: ' fallback-key ',
    NEBIUS_MODEL: ' fallback-model ',
  });
  assert.deepEqual(fallback, {
    key: 'fallback-key',
    model: 'fallback-model',
    base: undefined,
    custom: false,
  });
});
