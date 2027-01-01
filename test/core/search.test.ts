import test from 'node:test';
import assert from 'node:assert/strict';
import type { SearchResult } from '../../src/catalog.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { chat, type StreamEventMap } from '../../src/agent/agent.js';
import { SessionStore } from '../../src/agent/session.js';
import { buildBudgetFallbackArgs, normalizeSearchTerm } from '../../src/search-policy.js';

const TEST_LLM_CONFIG = { key: 'test', model: undefined, base: undefined, custom: false };

test('search treats spicy as a filter and respects price, ETA, and profile', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const uid = (
      await service.register('x@example.com', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
      })
    ).id;
    const rows = await service.search(uid, {
      query: 'spicy vegetarian dosa',
      max_price: 400,
      max_eta_minutes: 55,
    });
    assert.ok(rows.length > 0);
    for (const row of rows) {
      for (const dish of row.matching_dishes) {
        assert.ok(dish.name.toLowerCase().includes('dosa'));
        assert.ok(dish.spice_level >= 3);
        assert.ok(dish.price <= 400);
        assert.ok(dish.eta_minutes <= 55);
        assert.equal(dish.veg_type, 'veg');
      }
    }
  } finally {
    await db.close();
  }
});

test('all restaurant descriptions are omitted from search and menus', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const uid = (
      await service.register('x@example.com', 'password123', {
        city: 'Pune',
        diet: 'nonveg',
        allergens: [],
      })
    ).id;
    const rows = await service.search(uid, { query: 'Chaat Point' });
    assert.ok(rows.some(row => row.id === 'R023'));
    for (const row of rows) assert.ok(!('description' in row));
    assert.ok(!('description' in (await service.menu(uid, 'R023')).restaurant));
    const other = await service.search(uid, { limit: 20 });
    assert.ok(other.length > 0);
    for (const row of other) assert.ok(!('description' in row));
  } finally {
    await db.close();
  }
});

test('catalogue aliases handle sweets without hijacking restaurant names or specific dishes', async () => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  try {
    const uid = (
      await service.register('category@example.com', 'password123', {
        city: 'Bengaluru',
        diet: 'veg',
        allergens: [],
      })
    ).id;
    assert.equal(normalizeSearchTerm('  sweet   dishes '), 'Desserts');
    assert.equal(normalizeSearchTerm('Sweet House'), 'Sweet House');

    const expected = await service.search(uid, { cuisine: 'Desserts' });
    assert.ok(expected.length > 0);
    for (const term of [
      'desser dishes',
      'dessert dishes',
      'sweet dishes',
      'sweets',
      'something sweet',
      'mithai',
      '\u092e\u0940\u0920\u093e',
    ]) {
      assert.deepEqual(await service.search(uid, { query: term }), expected);
      assert.deepEqual(await service.search(uid, { cuisine: term }), expected);
    }
    const named = await service.search(uid, { query: 'Sweet House', city: 'Chennai' });
    assert.ok(named.length > 0 && named.every(row => row.name.startsWith('Sweet House')));
    assert.deepEqual(await service.search(uid, { query: 'brownie dishes' }), await service.search(uid, { query: 'brownie' }));
    assert.deepEqual(await service.search(uid, { cuisine: 'Desserts', min_price: 300, max_price: 400 }), []);
  } finally {
    await db.close();
  }
});

test('price fallback respects hard minimums and retains other filters', () => {
  const filters = { max_price: 400, veg_only: true, max_eta_minutes: 40, query: 'brownie' };
  const args = { min_price: 300, ...filters };
  assert.deepEqual(buildBudgetFallbackArgs('buy me something in the 300 to 400 range', args), filters);
  for (const text of [
    'strictly between 300 and 400',
    'nothing below \u20b9300',
    'at least 300',
    'minimum 300',
    '300 se kam nahi',
  ]) {
    assert.equal(buildBudgetFallbackArgs(text, args), undefined);
  }
  assert.equal(buildBudgetFallbackArgs('above 300', { min_price: 300 }), undefined);
});

test('chat recovers from an empty dessert price range in the same model tool turn', async t => {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const sessions = new SessionStore();
  const uid = (
    await service.register('range@example.com', 'password123', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: ['peanut'],
    })
  ).id;

  const requests: Array<{ messages: Array<{ content: string }> }> = [];
  const toolArgs: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)) as { messages: Array<{ content: string }> });
    const first = requests.length === 1;
    const delta = first
      ? {
          tool_calls: [
            {
              index: 0,
              id: 's1',
              function: {
                name: 'search_restaurants',
                arguments: JSON.stringify({ query: 'desser dishes', min_price: 300, max_price: 400 }),
              },
            },
          ],
        }
      : { content: 'Here are cheaper alternatives.' };
    return Promise.resolve(
      new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`,
      ),
    );
  });

  try {
    await chat(
      service,
      uid,
      'buy me something sweet in the 300 to 400 range',
      (type, event) => {
        if (type === 'tool') toolArgs.push((event as StreamEventMap['tool']).args);
      },
      { sessions, config: TEST_LLM_CONFIG },
    );
    assert.deepEqual(toolArgs, [
      { cuisine: 'Desserts', min_price: 300, max_price: 400 },
      { cuisine: 'Desserts', max_price: 400 },
    ]);
    const toolMessage = JSON.parse(requests[1].messages.at(-1)?.content ?? '{}') as {
      result: SearchResult[];
      note: string;
    };
    assert.match(toolMessage.note, /cheaper alternatives/);
    const matches = toolMessage.result.flatMap(row => row.matching_dishes);
    assert.equal(matches[0].price, 223);
    assert.equal(Math.max(...matches.map(dish => dish.price)), 223);
    assert.ok(matches.every(dish => dish.veg_type === 'veg' && !dish.allergens.includes('peanut')));
    assert.equal((await service.cart(uid)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});
