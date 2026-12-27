import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { timeSuggestions, weatherSuggestions } from '../../src/suggestions.js';

test('suggestions use India local time and respect saved city, diet and budget', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const account = await service.register('suggestions@example.test', 'test-password', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['dairy'],
      budget: 250,
    });
    const uid = (await service.authenticateToken(account.token)).id;
    const breakfast = await timeSuggestions(service, uid, { now: new Date('2026-01-01T02:00:00Z') });
    assert.equal(breakfast.period, 'breakfast');
    assert.ok(breakfast.suggestions.length > 0);
    for (const option of breakfast.suggestions) {
      assert.ok(option.price <= 250);
      const menu = await service.menu(uid, option.restaurant_id);
      assert.equal(menu.restaurant.city, 'Bengaluru');
      assert.equal(menu.dishes.find(dish => dish.id === option.dish_id)?.blocked_for_you, null);
    }
    assert.equal((await timeSuggestions(service, uid, { now: new Date('2026-01-01T15:00:00Z') })).period, 'dinner');
  } finally {
    await db.close();
  }
});

test('weather suggestions use city centre and fall back when weather is unavailable', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const account = await service.register('weather@example.test', 'test-password', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    });
    const uid = (await service.authenticateToken(account.token)).id;
    const fake: typeof fetch = input => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.open-meteo.com');
      assert.equal(url.searchParams.get('latitude'), '12.9716');
      return Promise.resolve(Response.json({ current: { temperature_2m: 20, weather_code: 61 } }));
    };
    const result = await weatherSuggestions(service, uid, { fetcher: fake });
    assert.equal(result.weather?.condition, 'rainy');
    assert.ok(result.suggestions.length > 0);

    const fallback = await weatherSuggestions(service, uid, {
      fetcher: () => Promise.reject(new Error('offline')),
    });
    assert.equal(fallback.weather, null);
    assert.match(fallback.weather_unavailable ?? '', /unavailable/);
    assert.ok(fallback.suggestions.length > 0);
  } finally {
    await db.close();
  }
});

test('after midnight the local time and period are late night, including weather results', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const account = await service.register('night@example.test', 'test-password', {
      city: 'Hyderabad',
      diet: 'nonveg',
      allergens: [],
    });
    const uid = (await service.authenticateToken(account.token)).id;
    const now = new Date('2026-12-22T19:41:00Z');
    const fake: typeof fetch = () =>
      Promise.resolve(Response.json({ current: { temperature_2m: 21, weather_code: 0 } }));
    const result = await weatherSuggestions(service, uid, { fetcher: fake, now });
    assert.equal(result.local_time, '01:11');
    assert.equal(result.period, 'late night');
    assert.equal(result.time_zone, 'Asia/Kolkata');
    assert.equal(result.weather?.condition, 'cool');
    assert.ok(result.suggestions.length > 0);

    const transitions = [
      ['2026-01-01T16:29:00Z', 'dinner'],
      ['2026-01-01T16:30:00Z', 'late night'],
      ['2026-01-01T23:29:00Z', 'late night'],
      ['2026-01-01T23:30:00Z', 'breakfast'],
    ] as const;
    for (const [time, period] of transitions) {
      assert.equal((await timeSuggestions(service, uid, { now: new Date(time) })).period, period);
    }
  } finally {
    await db.close();
  }
});
