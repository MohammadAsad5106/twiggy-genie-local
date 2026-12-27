import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Preview } from '../../src/commerce.js';
import { LOOPBACK_HOST, loopbackHttpUrl } from '../support/constants.js';
import { jsonHeaders, registerAt, startTestServer, TEST_PASSWORD, TEST_PROFILE } from '../support/http.js';

const frame = (data: object) => `data: ${JSON.stringify(data)}\n\n`;

type FakeLlmBody = { model: string; messages: Array<{ role: string; tool_call_id?: string }> };

type FakeLlmServer = { base: string; calls: () => number; close: () => Promise<void> };

/** Start a stub OpenAI-compatible endpoint that answers the given handler. */
async function startFakeLlm(
  handler: (body: FakeLlmBody, authorization: string | null) => string,
): Promise<FakeLlmServer> {
  let calls = 0;
  const server = createHttpServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(handler(JSON.parse(raw) as FakeLlmBody, req.headers.authorization ?? null));
    calls += 1;
  });
  await new Promise<void>(resolve => server.listen(0, LOOPBACK_HOST, resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `${loopbackHttpUrl(port)}/v1/`,
    calls: () => calls,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

test('HTTP chat streams model tool activity through createApp with shared commerce state', async () => {
  const fakeLlm = await startFakeLlm((body, authorization) => {
    assert.equal(authorization, 'Bearer local-test-key');
    assert.equal(body.model, 'deepseek-ai/DeepSeek-V4.1-Flash-1017');
    if (fakeLlm.calls() === 0) {
      return (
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
        'data: [DONE]\n\n'
      );
    }
    assert.ok(body.messages.some(msg => msg.role === 'tool' && msg.tool_call_id === 'call_1'));
    return (
      frame({ choices: [{ index: 0, delta: { content: 'Here are the dosa options.' } }] }) +
      frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
      'data: [DONE]\n\n'
    );
  });
  const { instance, base } = await startTestServer({
    llm: () => ({
      key: 'local-test-key',
      model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
      base: fakeLlm.base,
      custom: false,
    }),
  });

  try {
    const health = (await fetch(`${base}/api/health`).then(r => r.json())) as {
      provider: string;
      model_configured: boolean;
    };
    assert.equal(health.provider, 'nebius');
    assert.equal(health.model_configured, true);

    const token = await registerAt(base, 'http');

    const text = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify({ message: 'Find dosa' }),
    }).then(r => r.text());

    assert.match(text, /event: tool\n/);
    assert.match(text, /search_restaurants/);
    assert.match(text, /Here are the dosa options/);
    assert.match(text, /event: done/);
    assert.equal(fakeLlm.calls(), 2);
  } finally {
    await instance.close();
    await instance.db.close();
    await fakeLlm.close();
  }
});

test('malformed and non-object JSON request bodies answer 400', async () => {
  const { instance, base } = await startTestServer();
  try {
    const malformed = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: '{invalid-json',
    });
    assert.equal(malformed.status, 400);
    assert.match(await malformed.text(), /Invalid JSON/);

    const badBody = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: '[]',
    });
    assert.equal(badBody.status, 400);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('requests from a foreign origin are rejected with 403', async () => {
  const { instance, base } = await startTestServer();
  try {
    const port = new URL(base).port;
    const badOrigin = await fetch(`${base}/api/health`, {
      headers: { origin: loopbackHttpUrl(Number(port) + 1) },
    });
    assert.equal(badOrigin.status, 403);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('duplicate registration returns 409 without raw SQL error text', async () => {
  const { instance, base } = await startTestServer();
  try {
    await registerAt(base, 'sec');
    const dup = await fetch(`${base}/api/register`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ email: 'sec@example.test', password: TEST_PASSWORD, profile: TEST_PROFILE }),
    });
    assert.equal(dup.status, 409);
    assert.doesNotMatch(await dup.text(), /SQLITE/i);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('login rotates the token and invalidates the previous one', async () => {
  const { instance, base } = await startTestServer();
  try {
    const firstToken = await registerAt(base, 'sec');
    const login = (await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ email: 'sec@example.test', password: TEST_PASSWORD }),
    }).then(r => r.json())) as { token: string };
    assert.equal((await fetch(`${base}/api/profile`, { headers: { authorization: `Bearer ${firstToken}` } })).status, 401);
    assert.equal((await fetch(`${base}/api/profile`, { headers: { authorization: `Bearer ${login.token}` } })).status, 200);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('GET /mcp answers 405 for an authenticated caller', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerAt(base, 'sec');
    assert.equal((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status, 405);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('reject-preview answers { rejected: true } for the reviewed preview', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerAt(base, 'sec');
    const headers = jsonHeaders(token);
    await fetch(`${base}/api/tools/set_cart_item`, {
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
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('group leave/revoke/approve-budget answer 400 without an active group and 200 with one', async () => {
  const { instance, base } = await startTestServer();
  try {
    const token = await registerAt(base, 'sec');
    const headers = jsonHeaders(token);

    // Group actions need an active group: 400 when the caller hosts none.
    assert.equal((await fetch(`${base}/api/group/revoke`, { method: 'POST', headers, body: '{}' })).status, 400);
    assert.equal((await fetch(`${base}/api/group/leave`, { method: 'POST', headers, body: '{}' })).status, 400);
    assert.equal(
      (await fetch(`${base}/api/group/approve-budget`, { method: 'POST', headers, body: '{}' })).status,
      400,
    );

    const createdGroup = (await fetch(`${base}/api/group/create`, {
      method: 'POST',
      headers,
      body: '{}',
    }).then(r => r.json())) as { token: string };
    assert.ok(createdGroup.token);
    // Bodyless group routes accept an empty JSON body in both runtimes.
    assert.equal((await fetch(`${base}/api/group/leave`, { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/api/group/revoke`, { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(`${base}/api/group/revoke`, { method: 'POST', headers, body: '{}' })).status, 400);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('an in-flight chat locks profile, chat reset and new chats with 409', async () => {
  let releaseChat: (() => void) | undefined;
  let chatStarted: (() => void) | undefined;
  const startedPromise = new Promise<void>(resolve => {
    chatStarted = resolve;
  });
  const blockPromise = new Promise<void>(resolve => {
    releaseChat = resolve;
  });

  const { instance, base } = await startTestServer({
    runAgent: async (_svc, _uid, _msg, emit) => {
      chatStarted?.();
      await blockPromise;
      emit('text', 'Done.');
    },
  });

  try {
    const token = await registerAt(base, 'sec');
    const headers = jsonHeaders(token);

    const inflight = fetch(`${base}/api/chat`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'Find dosa' }),
    });
    await startedPromise;
    assert.equal(
      (await fetch(`${base}/api/profile`, { method: 'PUT', headers, body: JSON.stringify(TEST_PROFILE) })).status,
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
    await instance.db.close();
  }
});

test('POST /api/eval/token returns a token with the requested profile and defaults allergens to []', async () => {
  const { instance, base } = await startTestServer();
  try {
    const first = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: jsonHeaders(),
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
      headers: jsonHeaders(),
      body: JSON.stringify({ diet: 'veg', city: 'Mumbai', budget: 400 }),
    });
    assert.equal(second.status, 200);
    const secondBody = (await second.json()) as { token: string; profile: { allergens: string[] } };
    assert.ok(secondBody.token);
    assert.notEqual(secondBody.token, firstBody.token);
    assert.deepEqual(secondBody.profile.allergens, []);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('POST /api/eval/token rejects an invalid profile with 400', async () => {
  const { instance, base } = await startTestServer();
  try {
    const bad = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ diet: 'invalid', city: 'Bengaluru' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});

test('POST /api/eval/token tokens authenticate /api/profile and /mcp', async () => {
  const { instance, base } = await startTestServer();
  try {
    const first = await fetch(`${base}/api/eval/token`, {
      method: 'POST',
      headers: jsonHeaders(),
      body: JSON.stringify({ diet: 'jain', allergens: ['peanuts'], city: 'Bengaluru', budget: 500 }),
    });
    const { token, profile } = (await first.json()) as {
      token: string;
      profile: { diet: string; allergens: string[]; city: string; budget: number };
    };

    const profileRes = await fetch(`${base}/api/profile`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(profileRes.status, 200);
    assert.deepEqual(await profileRes.json(), profile);

    const mcpRes = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        ...jsonHeaders(token),
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpText = await mcpRes.text();
    assert.match(mcpText, /search_restaurants/);
    assert.match(mcpText, /place_order/);
  } finally {
    await instance.close();
    await instance.db.close();
  }
});
