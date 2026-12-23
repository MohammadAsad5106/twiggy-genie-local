import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBudgetFallbackArgs, normalizeSearchTerm } from '../../src/search-policy.js';

test('normalizeSearchTerm rewrites category aliases while preserving named restaurants and dishes', () => {
  assert.equal(normalizeSearchTerm('  sweet   dishes '), 'Desserts');
  assert.equal(normalizeSearchTerm('mithai'), 'Desserts');
  assert.equal(normalizeSearchTerm('something north indian cuisine'), 'north indian');
  assert.equal(normalizeSearchTerm('Sweet House'), 'Sweet House');
  assert.equal(normalizeSearchTerm('brownie'), 'brownie');
});

test('buildBudgetFallbackArgs drops flexible min_price while respecting strict minimums', () => {
  const filters = { max_price: 400, veg_only: true, query: 'brownie' };
  assert.deepEqual(
    buildBudgetFallbackArgs('something between 300 and 400', { min_price: 300, ...filters }),
    filters,
  );
  assert.equal(
    buildBudgetFallbackArgs('strictly at least 300', { min_price: 300, ...filters }),
    undefined,
  );
  assert.equal(buildBudgetFallbackArgs('under 400', filters), undefined);
});
