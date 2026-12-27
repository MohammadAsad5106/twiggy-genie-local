import test from 'node:test';
import assert from 'node:assert/strict';
import type { Profile } from '../../src/catalog.js';
import { createApp } from '../../src/http/server.js';
import { LOOPBACK_HOST, loopbackHttpUrl } from '../support/constants.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { PASSWORD, PROFILE, type RequestSpec, type WorkerHarness, startWorkerHarness, callWorker } from './support.js';

type DriverResult = { status: number; body: unknown };

type Driver = {
  request(spec: RequestSpec): Promise<DriverResult>;
};

type ExpressDriver = { driver: Driver; close: () => Promise<void> };

function workerDriver(harness: WorkerHarness): Driver {
  return {
    async request(spec) {
      const result = await callWorker(harness, spec);
      return { status: result.status, body: result.body };
    },
  };
}

async function startExpressDriver(): Promise<ExpressDriver> {
  const instance = createApp({ db: createMemoryDatabase() });
  await new Promise<void>(resolve => instance.server.listen(0, LOOPBACK_HOST, resolve));
  const address = instance.server.address();
  if (!address || typeof address === 'string') throw new Error('missing address');
  const base = loopbackHttpUrl(address.port);
  return {
    driver: {
      async request(spec) {
        const headers: Record<string, string> = {};
        if (spec.token) headers.authorization = `Bearer ${spec.token}`;
        if (spec.chatId) headers['x-chat-id'] = spec.chatId;
        const init: RequestInit = { method: spec.method ?? 'GET', headers };
        if ((spec.method ?? 'GET') !== 'GET') {
          headers['content-type'] = 'application/json';
          init.body = spec.rawBody !== undefined ? spec.rawBody : JSON.stringify(spec.body ?? {});
        }
        const response = await fetch(`${base}${spec.path}`, init);
        const text = await response.text();
        let body: unknown = null;
        if (text) {
          try {
            body = JSON.parse(text);
          } catch {
            body = text;
          }
        }
        return { status: response.status, body };
      },
    },
    close: async () => {
      await instance.close();
      await instance.db.close();
    },
  };
}

type ParityStep = { label: string; status: number; body: unknown };

async function runParityScenario(driver: Driver, email: string): Promise<ParityStep[]> {
  const steps: ParityStep[] = [];
  const record = async (label: string, spec: RequestSpec): Promise<DriverResult> => {
    const result = await driver.request(spec);
    steps.push({ label, status: result.status, body: result.body });
    return result;
  };

  await record('health', { path: '/api/health' });
  await record('profile unauthenticated', { path: '/api/profile' });

  const registered = await record('register', {
    method: 'POST',
    path: '/api/register',
    body: { email, password: PASSWORD, profile: PROFILE },
  });
  // Tokens are random per runtime, so compare only the echoed profile.
  steps[steps.length - 1].body = (registered.body as { profile: Profile }).profile;

  const login = await record('login', {
    method: 'POST',
    path: '/api/login',
    body: { email, password: PASSWORD },
  });
  const token = (login.body as { token: string }).token;
  // Tokens are random per runtime, so compare only the status.
  steps[steps.length - 1].body = null;

  await record('profile', { path: '/api/profile', token });
  await record('cart', { path: '/api/cart', token });
  await record('preferences', { path: '/api/preferences', token });

  const created = await record('group create (empty body)', {
    method: 'POST',
    path: '/api/group/create',
    token,
    rawBody: '',
  });
  assert.equal(created.status, 200);
  steps[steps.length - 1].body = null;

  await record('group leave (empty body)', {
    method: 'POST',
    path: '/api/group/leave',
    token,
    rawBody: '',
  });
  await record('group revoke (empty body)', {
    method: 'POST',
    path: '/api/group/revoke',
    token,
    rawBody: '',
  });
  await record('group revoke without a group', {
    method: 'POST',
    path: '/api/group/revoke',
    token,
    rawBody: '',
  });
  await record('group approve-budget without a group', {
    method: 'POST',
    path: '/api/group/approve-budget',
    token,
    rawBody: '',
  });
  await record('chat reset (empty body)', {
    method: 'POST',
    path: '/api/chat/reset',
    token,
    rawBody: '',
  });
  await record('tools view_cart', {
    method: 'POST',
    path: '/api/tools/view_cart',
    token,
    body: {},
  });
  await record('reject-preview unknown id', {
    method: 'POST',
    path: '/api/reject-preview',
    token,
    body: { preview_id: '000000000000000000000000' },
  });
  await record('mcp wrong method', { method: 'GET', path: '/mcp', token });

  return steps;
}

test('Express adapter and worker route table agree on status codes and JSON bodies', async () => {
  const expressRuntime = await startExpressDriver();
  const harness = await startWorkerHarness();
  try {
    const expressSteps = await runParityScenario(expressRuntime.driver, 'parity@example.com');
    const workerSteps = await runParityScenario(workerDriver(harness), 'parity@example.com');
    assert.deepEqual(workerSteps, expressSteps);
  } finally {
    await expressRuntime.close();
    await harness.close();
  }
});
