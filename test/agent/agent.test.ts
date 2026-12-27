import test from 'node:test';
import assert from 'node:assert/strict';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService, type Preview } from '../../src/commerce.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { Conversation } from '../../src/agent/conversation.js';
import { chat, describeClientError, type Emit, type StreamEventMap, type StreamEventType } from '../../src/agent/agent.js';
import { SessionStore } from '../../src/agent/session.js';
import { HttpError } from '../../src/errors.js';

const TEST_LLM_CONFIG = { key: 'test-secret', model: undefined, base: undefined, custom: false };

type EventRecord = { type: StreamEventType; value: StreamEventMap[StreamEventType] };
type RecordedRequest = {
  url: string;
  body: {
    model: string;
    stream: boolean;
    tools: Array<{ function: { name: string } }>;
    messages: Array<{
      role: string;
      content: string | null;
      reasoning_content?: string;
      tool_call_id?: string;
      tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>;
    }>;
  };
  headers: HeadersInit | undefined;
};

const frame = (chunk: object) => `data: ${JSON.stringify(chunk)}\n\n`;

function createSseResponse(chunks: string[]): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(new TextEncoder().encode(chunk));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );
}

async function setup() {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog());
  const sessions = new SessionStore();
  const user = await service.register('agent@example.test', 'password123', {
    city: 'Bengaluru',
    diet: 'veg',
    allergens: [],
  });
  return { db, service, sessions, uid: user.id };
}

function createRecorder() {
  const out: EventRecord[] = [];
  const emit: Emit = (type, value) => {
    out.push({ type, value });
  };
  return { out, emit };
}

test('custom chat credentials require a matching endpoint before any request is made', async t => {
  const { service, sessions, uid, db } = await setup();
  const mock = t.mock.method(globalThis, 'fetch', () => {
    throw new Error('no request may be issued');
  });
  try {
    await assert.rejects(
      chat(service, uid, 'Hi', () => {}, {
        sessions,
        config: { key: 'mock-key', model: 'custom-model', base: undefined, custom: true },
      }),
      /LLM_BASE_URL/,
    );
    assert.equal(mock.mock.callCount(), 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('a configured custom endpoint receives the documented chat request', async t => {
  const { service, sessions, uid, db } = await setup();
  const baseUrl = `https://${'example.test'}/v1`;
  const expectedEndpoint = `${baseUrl}/chat/completions`;
  const mock = t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(url, expectedEndpoint);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer mock-key');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    assert.equal(body.model, 'custom-model');
    assert.equal(body.stream, true);
    assert.ok(Array.isArray(body.tools) && body.tools.length > 0);
    assert.ok(!('reasoning_effort' in body));
    return Promise.resolve(
      new Response('data: {"choices":[{"delta":{"content":"Hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
    );
  });
  try {
    await chat(service, uid, 'Hi', () => {}, {
      sessions,
      config: { key: 'mock-key', model: 'custom-model', base: baseUrl, custom: true },
    });
    assert.equal(mock.mock.callCount(), 1);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('streams fragmented tool calls and preserves paired results and reasoning across turns', async t => {
  const { service, sessions, uid, db } = await setup();
  const requests: RecordedRequest[] = [];
  let callIndex = 0;
  t.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) => {
    callIndex++;
    const body = JSON.parse(String(init?.body)) as RecordedRequest['body'];
    requests.push({ url: String(url), body, headers: init?.headers });
    if (callIndex === 1) {
      const payload =
        frame({
          choices: [
            {
              index: 0,
              delta: {
                reasoning_content: 'private reasoning',
                tool_calls: [{ index: 0, id: 'call_1', function: { name: 'search_', arguments: '{"query":"do' } }],
              },
            },
          ],
        }) +
        frame({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { name: 'restaurants', arguments: 'sa"}' } }] },
            },
          ],
        }) +
        frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
        'data: [DONE]\n\n';
      return Promise.resolve(createSseResponse([payload.slice(0, 47), payload.slice(47, 115), payload.slice(115)]));
    }
    return Promise.resolve(
      createSseResponse([
        frame({ choices: [{ index: 0, delta: { content: callIndex === 2 ? 'Found dosa.' : 'Still in Bengaluru.' } }] }) +
          frame({
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 25, completion_tokens: 4, total_tokens: 29 },
          }) +
          'data: [DONE]\n\n',
      ]),
    );
  });

  try {
    const rec = createRecorder();
    await chat(service, uid, 'Find dosa', rec.emit, { sessions, config: TEST_LLM_CONFIG });
    assert.equal(requests[0].body.model, 'deepseek-ai/DeepSeek-V4.1-Flash-1017');
    assert.ok(requests[0].url.endsWith('/v1/chat/completions'));
    assert.equal(new Headers(requests[0].headers).get('Authorization'), 'Bearer test-secret');
    assert.ok(!JSON.stringify(requests[0].body).includes('test-secret'));
    assert.ok(!requests[0].body.tools.some(tool => tool.function.name === 'place_order'));
    assert.deepEqual(
      rec.out.filter(event => event.type === 'tool').map(event => (event.value as StreamEventMap['tool']).name),
      ['search_restaurants'],
    );
    assert.ok(!rec.out.some(event => event.type === 'text' && String(event.value).includes('private reasoning')));
    const assistant = requests[1].body.messages.find(msg => msg.tool_calls);
    assert.equal(assistant?.reasoning_content, 'private reasoning');
    assert.equal(assistant?.tool_calls?.[0].function.arguments, '{"query":"dosa"}');
    assert.ok(requests[1].body.messages.some(msg => msg.role === 'tool' && msg.tool_call_id === 'call_1'));
    await chat(service, uid, 'What city?', rec.emit, { sessions, config: TEST_LLM_CONFIG });
    assert.equal(requests.length, 3);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('never executes an interrupted partial tool call', async t => {
  const { service, sessions, uid, db } = await setup();
  t.mock.method(globalThis, 'fetch', () =>
    Promise.resolve(
      createSseResponse([
        frame({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, id: 'call_1', function: { name: 'set_cart_item', arguments: '{"dish_id":"D0001","quantity":1}' } },
                ],
              },
            },
          ],
        }),
      ]),
    ),
  );
  try {
    await assert.rejects(
      () => chat(service, uid, 'Add dosa', () => {}, { sessions, config: TEST_LLM_CONFIG }),
      /interrupted/,
    );
    assert.equal((await service.cart(uid)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('a fabricated place-order tool call cannot place an order', async t => {
  const { service, sessions, uid, db } = await setup();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => {
    calls++;
    const payload =
      calls === 1
        ? frame({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_place',
                      function: { name: 'place_order', arguments: '{"preview_id":"fake","approval":"approve"}' },
                    },
                  ],
                },
              },
            ],
          }) +
          frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
          'data: [DONE]\n\n'
        : frame({ choices: [{ index: 0, delta: { content: 'Please review first.' } }] }) +
          frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
          'data: [DONE]\n\n';
    return Promise.resolve(createSseResponse([payload]));
  });
  try {
    const rec = createRecorder();
    await chat(service, uid, 'Order now', rec.emit, { sessions, config: TEST_LLM_CONFIG });
    const toolResult = rec.out.find(event => event.type === 'tool_result')?.value as StreamEventMap['tool_result'];
    assert.match(String((toolResult.result as { error?: string }).error), /customer can approve/);
    assert.equal((await service.recentOrders(uid)).length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('agent cannot place even a valid fresh preview; a separate customer confirmation is required', async t => {
  const { service, sessions, uid, db } = await setup();
  await service.setCartItem(uid, 'D0001', 1);
  let calls = 0;
  const requests: RecordedRequest['body'][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as RecordedRequest['body'];
    requests.push(body);
    calls++;
    if (calls === 1) {
      return createSseResponse([
        frame({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: 'preview', function: { name: 'preview_order', arguments: '{}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        }) + 'data: [DONE]\n\n',
      ]);
    }
    if (calls === 2) {
      const { rows } = await db.query<{ id: string }>('SELECT id FROM previews WHERE user_id = $1', [uid]);
      const row = rows[0];
      return createSseResponse([
        frame({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'place',
                    function: { name: 'place_order', arguments: JSON.stringify({ preview_id: row.id, approval: 'approve' }) },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
        }) + 'data: [DONE]\n\n',
      ]);
    }
    return createSseResponse([
      frame({ choices: [{ index: 0, delta: { content: 'Please review.' }, finish_reason: 'stop' }] }) +
        'data: [DONE]\n\n',
    ]);
  });

  try {
    const rec = createRecorder();
    const conversation = new Conversation(
      (svc, userId, msg, emit, opts) => chat(svc, userId, msg, emit, { ...opts, config: TEST_LLM_CONFIG }),
      sessions,
    );
    await conversation.turn(service, uid, 'place kar do order', rec.emit);
    const previewEvent = rec.out.find(
      event => event.type === 'tool_result' && (event.value as StreamEventMap['tool_result']).name === 'preview_order',
    );
    const preview = (previewEvent?.value as StreamEventMap['tool_result']).result as Preview;
    assert.ok(preview.preview_id);
    assert.ok(!JSON.stringify(requests[1]).includes(preview.preview_id));
    const placeEvent = rec.out.find(
      event => event.type === 'tool_result' && (event.value as StreamEventMap['tool_result']).name === 'place_order',
    );
    assert.match(
      String(((placeEvent?.value as StreamEventMap['tool_result']).result as { error?: string }).error),
      /customer can approve/,
    );
    assert.equal((await service.recentOrders(uid)).length, 0);
    assert.equal((await service.cart(uid)).items.length, 1);

    const outcome = await conversation.turn(service, uid, 'yes', rec.emit);
    assert.equal(outcome.placedOrder, true);
    assert.equal((await service.recentOrders(uid)).length, 1);
    assert.equal((await service.cart(uid)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('retries 429 and 503 responses without repeating an earlier cart action', async t => {
  const { service, sessions, uid, db } = await setup();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => {
    calls++;
    if (calls === 1) {
      return Promise.resolve(
        createSseResponse([
          frame({
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    { index: 0, id: 'call_add', function: { name: 'set_cart_item', arguments: '{"dish_id":"D0001","quantity":2}' } },
                  ],
                },
              },
            ],
          }) +
            frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) +
            'data: [DONE]\n\n',
        ]),
      );
    }
    if (calls === 2) {
      return Promise.resolve(new Response('{"error":"busy"}', { status: 429, headers: { 'retry-after': '0' } }));
    }
    if (calls === 3) {
      return Promise.resolve(new Response('{"error":"unavailable"}', { status: 503, headers: { 'retry-after': '0' } }));
    }
    return Promise.resolve(
      createSseResponse([
        frame({ choices: [{ index: 0, delta: { content: 'Added.' } }] }) +
          frame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) +
          'data: [DONE]\n\n',
      ]),
    );
  });
  try {
    const rec = createRecorder();
    await chat(service, uid, 'Add two dosas', rec.emit, { sessions, config: TEST_LLM_CONFIG });
    assert.equal(calls, 4);
    assert.equal(
      rec.out.filter(event => event.type === 'tool' && (event.value as StreamEventMap['tool']).name === 'set_cart_item').length,
      1,
    );
    assert.equal((await service.cart(uid)).items[0].qty, 2);
    assert.equal(rec.out.filter(event => event.type === 'notice').length, 2);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('step limit ends with a helpful response instead of throwing', async t => {
  const { service, sessions, uid, db } = await setup();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => {
    calls++;
    return Promise.resolve(
      createSseResponse([
        frame({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, id: `c_${calls}`, function: { name: 'view_cart', arguments: '{}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        }) + 'data: [DONE]\n\n',
      ]),
    );
  });
  try {
    const rec = createRecorder();
    await chat(service, uid, 'loop', rec.emit, { sessions, config: TEST_LLM_CONFIG });
    assert.equal(calls, 8);
    const lastText = rec.out.filter(event => event.type === 'text').at(-1);
    assert.match(String(lastText?.value), /couldn\u2019t finish/i);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('malformed tool arguments return an error result without dispatching the tool', async t => {
  const { service, sessions, uid, db } = await setup();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => {
    calls++;
    const payload =
      calls === 1
        ? frame({
            choices: [
              {
                index: 0,
                delta: { tool_calls: [{ index: 0, id: 'bad_args', function: { name: 'set_cart_item', arguments: '{not json' } }] },
                finish_reason: 'tool_calls',
              },
            ],
          }) + 'data: [DONE]\n\n'
        : frame({ choices: [{ index: 0, delta: { content: 'Sorry about that.' }, finish_reason: 'stop' }] }) +
          'data: [DONE]\n\n';
    return Promise.resolve(createSseResponse([payload]));
  });
  try {
    const rec = createRecorder();
    await chat(service, uid, 'add something', rec.emit, { sessions, config: TEST_LLM_CONFIG });
    const toolResult = rec.out.find(event => event.type === 'tool_result')?.value as StreamEventMap['tool_result'];
    assert.deepEqual(toolResult.result, { error: 'Invalid tool arguments' });
    assert.equal((await service.cart(uid)).items.length, 0);
  } finally {
    sessions.close();
    await db.close();
  }
});

test('describeClientError keeps HttpError messages but hides unexpected failures', async t => {
  const logged = t.mock.method(console, 'error', () => {});
  assert.equal(describeClientError(new HttpError(400, 'Cart changed; create a new preview'), 'test'), 'Cart changed; create a new preview');
  assert.equal(logged.mock.callCount(), 0);
  assert.equal(describeClientError(new Error('connection reset'), 'test context'), 'Internal server error');
  assert.equal(logged.mock.callCount(), 1);
  assert.match(String(logged.mock.calls[0].arguments[0]), /\[test context\].*connection reset/);
});
