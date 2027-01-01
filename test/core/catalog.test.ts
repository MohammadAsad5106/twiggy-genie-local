import test from 'node:test';
import assert from 'node:assert/strict';
import {
  blockReason,
  buildCatalog,
  estimateTravelMinutes,
  normalizeProfile,
  parseJson,
  searchCatalog,
  validateProfile,
  type Dish,
  type Restaurant,
} from '../../src/catalog.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { HttpError } from '../../src/errors.js';

const CATALOG = loadDefaultCatalog();

test('parseJson wraps invalid JSON into HttpError 500', () => {
  assert.deepEqual(parseJson<{ ok: boolean }>('{"ok":true}', 'sample'), { ok: true });
  assert.throws(
    () => parseJson('{bad', 'broken payload'),
    (err: unknown) => err instanceof HttpError && err.status === 500 && /broken payload/.test(err.message),
  );
});

test('buildCatalog indexes restaurants and dishes by id', () => {
  assert.ok(CATALOG.restaurants.length > 0);
  assert.ok(CATALOG.dishes.length > 0);

  const rebuilt = buildCatalog(CATALOG.restaurants.slice(0, 2), CATALOG.dishes.slice(0, 5));
  assert.equal(rebuilt.restaurantsById.size, 2);
  assert.equal(rebuilt.dishesById.size, 5);
});

test('normalizeProfile trims fields, drops blank allergens and validates the shape', () => {
  const normalized = normalizeProfile({
    city: '  Bengaluru ',
    diet: 'jain',
    allergens: [' peanut ', ''],
    budget: 500,
  });
  assert.equal(normalized.city, 'Bengaluru');
  assert.deepEqual(normalized.allergens, ['peanut']);
  assert.throws(() => validateProfile(null), /Invalid profile/);
});

test('blockReason reports a dish that is not Jain-friendly', () => {
  const normalized = normalizeProfile({
    city: '  Bengaluru ',
    diet: 'jain',
    allergens: [' peanut ', ''],
    budget: 500,
  });
  const nonJain = CATALOG.dishes.find(dish => !dish.jain_friendly);
  assert.ok(nonJain);
  assert.equal(blockReason(normalized, nonJain), 'Not Jain-friendly');
});

test('estimateTravelMinutes falls back to 20 minutes without coordinates', () => {
  const normalized = normalizeProfile({
    city: '  Bengaluru ',
    diet: 'jain',
    allergens: [],
    budget: 500,
  });
  assert.equal(estimateTravelMinutes(normalized, CATALOG.restaurants[0]), 20);
});

test('searchCatalog respects city, diet and the requested limit', () => {
  const results = searchCatalog(CATALOG, { city: 'Bengaluru', diet: 'veg', allergens: [] }, { limit: 3 });
  assert.ok(results.length > 0 && results.length <= 3);
});

test('buildCatalog rejects malformed catalogue rows with a clear startup error', () => {
  const restaurant = CATALOG.restaurants[0];
  const dish = CATALOG.dishes[0];

  assert.throws(
    () => buildCatalog([{ ...restaurant, rating: 'high' } as unknown as Restaurant], [dish]),
    (err: unknown) =>
      err instanceof HttpError &&
      err.status === 500 &&
      /Invalid catalog data: restaurants\.0\.rating/.test(err.message),
  );
  assert.throws(
    () => buildCatalog([restaurant], [{ ...dish, allergens: 'peanut' } as unknown as Dish]),
    (err: unknown) =>
      err instanceof HttpError &&
      err.status === 500 &&
      /Invalid catalog data: dishes\.0\.allergens/.test(err.message),
  );
  assert.doesNotThrow(() => buildCatalog([restaurant], [dish]));
});
