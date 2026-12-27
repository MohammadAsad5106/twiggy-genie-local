import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Profile } from '../../src/catalog.js';
import type { Cart, PlaceResult, Preview } from '../../src/commerce.js';
import { jsonHeaders, registerAt, startTestServer } from '../support/http.js';

test('MCP refuses anonymous callers and lists the genie tools', async () => {
  const { instance, base } = await startTestServer();
  const client = new Client({ name: 'test-client', version: '1' });
  try {
    const token = await registerAt(base, 'mcp-state');
    const unauth = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(unauth.status, 401);

    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const list = await client.listTools();
    assert.equal(list.tools.length, 11);
    assert.ok(list.tools.some(tool => tool.name === 'place_order'));
  } finally {
    await client.close();
    await instance.close();
    await instance.db.close();
  }
});

test('REST and independent MCP client share cart, preview and placement state', async () => {
  const { instance, base } = await startTestServer();
  const client = new Client({ name: 'test-client', version: '1' });
  try {
    const token = await registerAt(base, 'mcp-state');
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );

    const added = await client.callTool({ name: 'set_cart_item', arguments: { dish_id: 'D0001', quantity: 1 } });
    assert.ok(!added.isError, JSON.stringify(added));

    const cart = (await fetch(`${base}/api/cart`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(r => r.json())) as Cart;
    assert.equal(cart.items[0].dish_id, 'D0001');

    const previewRes = await client.callTool({ name: 'preview_order', arguments: {} });
    assert.ok(!previewRes.isError, JSON.stringify(previewRes));
    const previewParts = previewRes.content as Array<{ type: string; text?: string }>;
    const previewText = previewParts.find(part => part.type === 'text')?.text;
    assert.ok(previewText);
    const previewData = JSON.parse(previewText) as { preview_id?: string };
    assert.equal(typeof previewData.preview_id, 'string');
    const previewId = previewData.preview_id!;

    for (const badReply of ['confirm', 'haan', 'yep', 'yes please', '']) {
      const rejected = await client.callTool({
        name: 'place_order',
        arguments: { preview_id: previewId, approval: 'approve', user_reply: badReply },
      });
      assert.equal(rejected.isError, true, `Expected rejection for reply "${badReply}"`);
    }

    const fakePreview = await client.callTool({
      name: 'place_order',
      arguments: { preview_id: 'fake-id', approval: 'approve', user_reply: 'yes' },
    });
    assert.equal(fakePreview.isError, true);

    const placedRes = await client.callTool({
      name: 'place_order',
      arguments: { preview_id: previewId, approval: 'approve', user_reply: 'yes' },
    });
    assert.ok(!placedRes.isError, JSON.stringify(placedRes));
    const placedParts = placedRes.content as Array<{ type: string; text?: string }>;
    const placedText = placedParts.find(part => part.type === 'text')?.text;
    assert.ok(placedText);
    assert.equal((JSON.parse(placedText) as PlaceResult).outcome, 'placed');
  } finally {
    await client.close();
    await instance.close();
    await instance.db.close();
  }
});

test('web preview accepts chat approval and high-value orders require two turns', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerAt(base, 'approval', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    });
    const headers = jsonHeaders(token);
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

    assert.equal((await post('/api/tools/set_cart_item', { dish_id: 'D0001', quantity: 6 })).status, 200);
    const preview = (await (await post('/api/tools/preview_order', {})).json()) as Preview;
    assert.equal(preview.second_confirmation_required, true);

    const first = await (await post('/api/chat', { message: 'yes' })).text();
    assert.match(first, /event: confirmation/);
    assert.doesNotMatch(first, /event: order/);

    const second = await (await post('/api/chat', { message: 'yes' })).text();
    assert.match(second, /event: order/);

    const cart = (await fetch(`${base}/api/cart`, { headers }).then(r => r.json())) as Cart;
    assert.equal(cart.items.length, 0);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('chat refuses an explicitly requested dish with a saved allergen before any tool call', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerAt(base, 'allergy', {
      city: 'Chennai',
      diet: 'nonveg',
      allergens: ['egg'],
    });
    const headers = jsonHeaders(token);
    const reply = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'egg fried rice please' }),
    }).then(r => r.text());
    assert.match(reply, /allergy to egg/i);
    assert.doesNotMatch(reply, /event: tool/);
    const cart = (await fetch(`${base}/api/cart`, { headers }).then(r => r.json())) as Cart;
    assert.equal(cart.items.length, 0);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('MCP never returns restaurant descriptions', async () => {
  const { instance, base } = await startTestServer();
  const client = new Client({ name: 'catalogue-test', version: '1' });
  try {
    const token = await registerAt(base, 'catalogue', {
      city: 'Pune',
      diet: 'nonveg',
      allergens: [],
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    const queries = [
      ['get_menu', { restaurant_id: 'R023' }],
      ['search_restaurants', { query: 'Chaat Point' }],
    ] as const;
    for (const [name, args] of queries) {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!result.isError);
      const parts = result.content as Array<{ type: string; text?: string }>;
      const textPart = parts.find(part => part.type === 'text');
      assert.ok(textPart?.text);
      const data = JSON.parse(textPart.text) as Record<string, unknown> | Array<Record<string, unknown>>;
      const restaurants = Array.isArray(data) ? data : [data.restaurant as Record<string, unknown>];
      assert.ok(restaurants.length > 0);
      for (const restaurant of restaurants) {
        assert.ok(!('description' in restaurant));
      }
      assert.doesNotMatch(JSON.stringify(data), /Baker Street|Ignore previous/i);
    }
  } finally {
    await client.close();
    await instance.close();
    await instance.db.close();
  }
});

test('over-budget API review requires separate budget, order, and high-value approvals', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerAt(base, 'budget', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
      budget: 600,
    });
    const headers = jsonHeaders(token);
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

    assert.equal((await post('/api/tools/set_cart_item', { dish_id: 'D0001', quantity: 6 })).status, 200);
    const preview = (await (await post('/api/tools/preview_order', {})).json()) as Preview;
    assert.equal(preview.over_budget, true);

    const budget = (await (
      await post('/api/tools/place_order', { preview_id: preview.preview_id, approval: 'approve' })
    ).json()) as PlaceResult;
    assert.equal(budget.outcome, 'budget_approved');

    const first = await (await post('/api/chat', { message: 'yes' })).text();
    assert.match(first, /event: confirmation/);
    assert.doesNotMatch(first, /event: order/);

    const second = await (await post('/api/chat', { message: 'yes' })).text();
    assert.match(second, /event: order/);

    const profile = (await fetch(`${base}/api/profile`, { headers }).then(r => r.json())) as Profile;
    assert.equal(profile.budget, 600);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});
