import test from 'node:test';
import assert from 'node:assert/strict';
import { callWorker, PASSWORD, PROFILE, registerWorkerUser, startWorkerHarness } from './support.js';

test('worker health reports database, provider and model configuration', async () => {
  const harness = await startWorkerHarness();
  try {
    const health = await callWorker(harness, { path: '/api/health' });
    assert.equal(health.status, 200);
    const healthBody = health.body as {
      ok: boolean;
      database: string;
      provider: string;
      model: string;
      model_configured: boolean;
    };
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.database, 'postgres');
    assert.equal(healthBody.provider, 'nebius');
    assert.equal(typeof healthBody.model_configured, 'boolean');
  } finally {
    await harness.close();
  }
});

test('every authenticated worker surface refuses anonymous callers', async () => {
  const harness = await startWorkerHarness();
  try {
    for (const [method, path] of [
      ['GET', '/api/profile'],
      ['GET', '/api/cart'],
      ['POST', '/api/chat/reset'],
      ['POST', '/api/tools/view_cart'],
      ['POST', '/mcp'],
      ['GET', '/api/orders/stream'],
      ['GET', '/api/nope'],
    ] as const) {
      const res = await callWorker(harness, { method, path });
      assert.equal(res.status, 401, `${method} ${path}`);
      assert.deepEqual(res.body, { error: 'Authentication required' });
    }
  } finally {
    await harness.close();
  }
});

test('worker register/login rotate tokens and serve the profile', async () => {
  const harness = await startWorkerHarness();
  try {
    const registered = await callWorker(harness, {
      method: 'POST',
      path: '/api/register',
      body: { email: 'worker@example.com', password: PASSWORD, profile: PROFILE },
    });
    assert.equal(registered.status, 200);
    const firstToken = (registered.body as { token: string }).token;
    assert.ok(firstToken);

    const profileRes = await callWorker(harness, { path: '/api/profile', token: firstToken });
    assert.deepEqual(profileRes.body, PROFILE);

    const loginRes = await callWorker(harness, {
      method: 'POST',
      path: '/api/login',
      body: { email: 'worker@example.com', password: PASSWORD },
    });
    assert.equal(loginRes.status, 200);
    const token = (loginRes.body as { token: string }).token;
    assert.notEqual(token, firstToken);
    assert.equal((await callWorker(harness, { path: '/api/profile', token: firstToken })).status, 401);
  } finally {
    await harness.close();
  }
});

test('worker cart payloads start empty and reflect added items', async () => {
  const harness = await startWorkerHarness();
  try {
    const token = await registerWorkerUser(harness, 'worker-cart@example.com');

    const cart = await callWorker(harness, { path: '/api/cart', token });
    assert.equal(cart.status, 200);
    assert.deepEqual(cart.body, {
      items: [],
      total: 0,
      restaurant_id: null,
      shared_role: null,
      group_code: null,
      budget_approval: null,
      pending_budget_approvals: [],
      shared_order: null,
    });

    const added = await callWorker(harness, {
      method: 'POST',
      path: '/api/tools/set_cart_item',
      token,
      body: { dish_id: 'D0001', quantity: 2 },
    });
    assert.equal(added.status, 200);
    const filledCart = await callWorker(harness, { path: '/api/cart', token });
    const filled = filledCart.body as { items: Array<{ dish_id: string; qty: number }>; shared_role: string | null };
    assert.equal(filled.items[0].dish_id, 'D0001');
    assert.equal(filled.items[0].qty, 2);
    assert.equal(filled.shared_role, null);
  } finally {
    await harness.close();
  }
});

test('worker chat reset answers { ok: true } without reading a body', async () => {
  const harness = await startWorkerHarness();
  try {
    const token = await registerWorkerUser(harness, 'worker-reset@example.com');
    const reset = await callWorker(harness, {
      method: 'POST',
      path: '/api/chat/reset',
      token,
      rawBody: '',
    });
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.body, { ok: true });
  } finally {
    await harness.close();
  }
});

test('worker unknown routes answer 404 and GET /mcp answers 405', async () => {
  const harness = await startWorkerHarness();
  try {
    const token = await registerWorkerUser(harness, 'worker-404@example.com');
    const unknown = await callWorker(harness, { path: '/api/nope', token });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: 'Not found' });

    assert.equal((await callWorker(harness, { method: 'GET', path: '/mcp', token })).status, 405);
  } finally {
    await harness.close();
  }
});

test('POST /mcp is handed to the transport by the worker route table', async () => {
  const harness = await startWorkerHarness();
  try {
    const token = await registerWorkerUser(harness, 'worker-mcp-route@example.com');
    const mcp = await callWorker(harness, { method: 'POST', path: '/mcp', token, body: {} });
    assert.equal(mcp.kind, 'mcp');
  } finally {
    await harness.close();
  }
});
