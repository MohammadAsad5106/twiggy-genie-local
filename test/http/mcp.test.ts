import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Profile } from '../../src/catalog.js';
import type { Cart, PlaceResult, Preview } from '../../src/commerce.js';
import { createApp } from '../../src/http/server.js';

async function startTestServer() {
  const instance = createApp({ databaseUrl: ':memory:' });
  await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const address = instance.server.address() as AddressInfo;
  return { instance, base: `http://127.0.0.1:${address.port}` };
}

async function registerUser(base: string, email: string, profile: Profile): Promise<string> {
  const res = await fetch(`${base}/api/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'test-password', profile }),
  });
  assert.equal(res.status, 200);
  return ((await res.json()) as { token: string }).token;
}

test('REST and independent MCP client share authenticated commerce state', async () => {
  const { instance, base } = await startTestServer();
  const client = new Client({ name: 'test-client', version: '1' });
  try {
    const token = await registerUser(base, 'mcp-state@example.com', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    });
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

    const added = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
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
  }
});

test('web preview accepts chat approval and high-value orders require two turns', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerUser(base, 'approval@example.com', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
    });
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

    assert.equal((await post('/api/tools/add_to_cart', { dish_id: 'D0001', quantity: 6 })).status, 200);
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
  }
});

test('chat refuses an explicitly requested dish with a saved allergen before any tool call', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerUser(base, 'allergy@example.com', {
      city: 'Chennai',
      diet: 'nonveg',
      allergens: ['egg'],
    });
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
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
  }
});

test('MCP never returns restaurant descriptions', async () => {
  const { instance, base } = await startTestServer();
  const client = new Client({ name: 'catalogue-test', version: '1' });
  try {
    const token = await registerUser(base, 'catalogue@example.com', {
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
  }
});

test('over-budget API review requires separate budget, order, and high-value approvals', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerUser(base, 'budget@example.com', {
      city: 'Bengaluru',
      diet: 'veg',
      allergens: [],
      budget: 600,
    });
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });

    assert.equal((await post('/api/tools/add_to_cart', { dish_id: 'D0001', quantity: 6 })).status, 200);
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
  }
});
