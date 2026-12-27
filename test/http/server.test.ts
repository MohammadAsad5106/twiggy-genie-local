import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../src/http/server.js';
import type { Preview } from '../../src/commerce.js';

const frame = (data: object) => `data: ${JSON.stringify(data)}\n\n`;

test('HTTP chat streams model tool activity through createApp with shared commerce state', async () => {
  let calls = 0;
  const fakeLlm = createHttpServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as {
      model: string;
      messages: Array<{ role: string; tool_call_id?: string }>;
    };
    assert.equal(req.headers.authorization, 'Bearer local-test-key');
    assert.equal(body.model, 'deepseek-ai/DeepSeek-V4.1-Flash-1017');
    calls++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (calls === 1) {
      res.end(
        frame({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_restaurants', arguments: '{"query":"dosa"}' } }],
              },
            },
          ],
        }) +
          frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
          'data: [DONE]\n\n',
      );
    } else {
      assert.ok(body.messages.some(msg => msg.role === 'tool' && msg.tool_call_id === 'call_1'));
      res.end(
        frame({ choices: [{ index: 0, delta: { content: 'Here are the dosa options.' } }] }) +
          frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
          'data: [DONE]\n\n',
      );
    }
  });

  await new Promise<void>(resolve => fakeLlm.listen(0, '127.0.0.1', resolve));
  const fakePort = (fakeLlm.address() as AddressInfo).port;
  const instance = createApp({
    databaseUrl: ':memory:',
    llm: () => ({
      key: 'local-test-key',
      model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      base: `http://127.0.0.1:${fakePort}/v1/`,
      custom: false,
    }),
  });
  await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const appPort = (instance.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${appPort}`;

  try {
    const health = (await fetch(`${base}/api/health`).then(r => r.json())) as {
      provider: string;
      model_configured: boolean;
    };
    assert.equal(health.provider, 'nebius');
    assert.equal(health.model_configured, true);

    const profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
    const user = (await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'http@example.test', password: 'password123', profile }),
    }).then(r => r.json())) as { token: string };

    const text = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${user.token}` },
      body: JSON.stringify({ message: 'Find dosa' }),
    }).then(r => r.text());

    assert.match(text, /event: tool\n/);
    assert.match(text, /search_restaurants/);
    assert.match(text, /Here are the dosa options/);
    assert.match(text, /event: done/);
    assert.equal(calls, 2);
  } finally {
    await instance.close();
    await new Promise<void>(resolve => fakeLlm.close(() => resolve()));
  }
});

test('server enforces auth, malformed JSON 400, 405 on GET /mcp, reject-preview, group leave/revoke, and 409 locks', async () => {
  let releaseChat: (() => void) | undefined;
  let chatStarted: (() => void) | undefined;
  const startedPromise = new Promise<void>(resolve => {
    chatStarted = resolve;
  });
  const blockPromise = new Promise<void>(resolve => {
    releaseChat = resolve;
  });

  const instance = createApp({
    databaseUrl: ':memory:',
    runAgent: async (_svc, _uid, _msg, emit) => {
      chatStarted?.();
      await blockPromise;
      emit('text', 'Done.');
    },
  });
  await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const port = (instance.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // Reject malformed JSON and non-object JSON bodies with 400 JSON errors.
    const malformed = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(malformed.status, 400);
    assert.match(await malformed.text(), /Invalid JSON/);

    const badBody = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    assert.equal(badBody.status, 400);

    // Reject foreign origin.
    const badOrigin = await fetch(`${base}/api/health`, {
      headers: { origin: `http://127.0.0.1:${port + 1}` },
    });
    assert.equal(badOrigin.status, 403);

    const profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
    const reg = (await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'sec@example.test', password: 'password123', profile }),
    }).then(r => r.json())) as { token: string };

    // Duplicate email returns 409 without raw SQLite error text.
    const dup = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'sec@example.test', password: 'password123', profile }),
    });
    assert.equal(dup.status, 409);
    assert.doesNotMatch(await dup.text(), /SQLITE/i);

    // Login rotates token and invalidates old token.
    const login = (await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'sec@example.test', password: 'password123' }),
    }).then(r => r.json())) as { token: string };
    assert.equal((await fetch(`${base}/api/profile`, { headers: { authorization: `Bearer ${reg.token}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/profile`, { headers: { authorization: `Bearer ${login.token}` } })).status, 200);

    // GET /mcp returns 405 when authenticated.
    assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${login.token}` } })).status, 405);

    const headers = { 'content-type': 'application/json', authorization: `Bearer ${login.token}` };

    // Exercise /api/reject-preview, /api/group/revoke, and /api/group/leave routes.
    await fetch(`${base}/api/tools/add_to_cart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dish_id: 'D0001', quantity: 1 }),
    });
    const preview = (await fetch(`${base}/api/tools/preview_order`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then(r => r.json())) as Preview;
    const rejected = await fetch(`${base}/api/reject-preview`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ preview_id: preview.preview_id }),
    });
    assert.equal(rejected.status, 200);
    assert.deepEqual(await rejected.json(), { rejected: true });

    const createdGroup = (await fetch(`${base}/api/group/create`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then(r => r.json())) as { token: string };
    assert.ok(createdGroup.token);
    assert.equal((await fetch(`${base}/api/group/revoke`, { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/api/group/leave`, { method: 'POST', headers, body: '{}' })).status, 200);

    // Active chat locks PUT /api/profile, /api/chat/reset, and concurrent /api/chat with 409.
    const inflight = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Find dosa' }),
    });
    await startedPromise;
    assert.equal(
      (await fetch(`${base}/api/profile`, { method: 'PUT', headers, body: JSON.stringify(profile) })).status,
      409,
    );
    assert.equal(
      (await fetch(`${base}/api/chat/reset`, { method: 'POST', headers, body: '{}' })).status,
      409,
    );
    assert.equal(
      (await fetch(`${base}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'Second' }) })).status,
      409,
    );

    releaseChat?.();
    const res = await inflight;
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Done/);
  } finally {
    releaseChat?.();
    await instance.close();
  }
});

test('POST /api/eval/token creates isolated fresh users usable as MCP bearer tokens', async () => {
  const instance = createApp({ databaseUrl: ':memory:' });
  await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const port = (instance.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const first = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        diet: 'jain',
        allergens: ['peanuts'],
        city: 'Bengaluru',
        budget: 500,
      }),
    });
    assert.equal(first.status, 200);
    const firstBody = (await first.json()) as { token: string; profile: { diet: string; allergens: string[]; city: string; budget: number } };
    assert.ok(firstBody.token);
    assert.deepEqual(firstBody.profile, {
      diet: 'jain',
      allergens: ['peanuts'],
      city: 'Bengaluru',
      budget: 500,
    });

    // Omitted allergens defaults to []
    const second = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'veg', city: 'Mumbai', budget: 400 }),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { token: string; profile: { allergens: string[] } };
    assert.ok(secondBody.token);
    assert.notEqual(secondBody.token, firstBody.token);
    assert.deepEqual(secondBody.profile.allergens, []);

    // Token works for authenticated /api/profile and /mcp calls
    const profileRes = await fetch(`${base}/api/profile`, {
      headers: { Authorization: `Bearer ${firstBody.token}` },
    });
    assert.equal(profileRes.status, 200);
    assert.deepEqual(await profileRes.json(), firstBody.profile);

    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${firstBody.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpText = await mcpRes.text();
    assert.match(mcpText, /search_restaurants/);
    assert.match(mcpText, /place_order/);

    // Invalid profile returns 400
    const bad = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ diet: 'invalid', city: 'Bengaluru' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await instance.close();
  }
});
