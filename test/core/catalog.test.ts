import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blockReason,
  buildCatalog,
  estimateTravelMinutes,
  loadDefaultCatalog,
  normalizeProfile,
  parseJson,
  searchCatalog,
  validateProfile,
} from '../../src/catalog.js';
import { HttpError } from '../../src/http/errors.js';

test('parseJson wraps invalid JSON into HttpError 500', () => {
  assert.deepEqual(parseJson<{ ok: boolean }>('{"ok":true}', 'sample'), { ok: true });
  assert.throws(
    () => parseJson('{bad', 'broken payload'),
    (err: unknown) => err instanceof HttpError && err.status === 500 && /broken payload/.test(err.message),
  );
});

test('buildCatalog, normalizeProfile, blockReason, estimateTravelMinutes, and searchCatalog work purely', () => {
  const catalog = loadDefaultCatalog();
  assert.ok(catalog.restaurants.length > 0);
  assert.ok(catalog.dishes.length > 0);

  const rebuilt = buildCatalog(catalog.restaurants.slice(0, 2), catalog.dishes.slice(0, 5));
  assert.equal(rebuilt.restaurantsById.size, 2);
  assert.equal(rebuilt.dishesById.size, 5);

  const normalized = normalizeProfile({
    city: '  Bengaluru ',
    address: '  42 Indiranagar 100ft Rd  ',
    diet: 'jain',
    allergens: [' peanut ', ''],
    budget: 500,
  });
  assert.equal(normalized.city, 'Bengaluru');
  assert.equal(normalized.address, '42 Indiranagar 100ft Rd');
  assert.deepEqual(normalized.allergens, ['peanut']);
  assert.equal(
    normalizeProfile({ city: 'Bengaluru', address: '   ', diet: 'veg', allergens: [] }).address,
    null,
  );
  assert.throws(
    () => validateProfile({ city: 'Bengaluru', address: 'a'.repeat(301), diet: 'veg', allergens: [] }),
    /Invalid profile/,
  );
  assert.throws(() => validateProfile(null), /Invalid profile/);

  const nonJain = catalog.dishes.find(dish => !dish.jain_friendly);
  assert.ok(nonJain);
  assert.equal(blockReason(normalized, nonJain), 'Not Jain-friendly');

  const restaurant = catalog.restaurants[0];
  assert.equal(estimateTravelMinutes(normalized, restaurant), 20);
  const results = searchCatalog(catalog, { city: 'Bengaluru', diet: 'veg', allergens: [] }, { limit: 3 });
  assert.ok(results.length > 0 && results.length <= 3);
});
