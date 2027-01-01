import test from 'node:test';
import assert from 'node:assert/strict';
import { callWorker, registerWorkerUser, startWorkerHarness } from './support.js';

test('bodyless worker POST routes never read or validate the request body', async () => {
  const harness = await startWorkerHarness();
  try {
    const token = await registerWorkerUser(harness, 'bodyless@example.com');
    const routes = [
      ['/api/group/create', 200],
      ['/api/group/leave', 200],
      ['/api/group/revoke', 200],
      ['/api/group/approve-budget', 400],
      ['/api/chat/reset', 200],
    ] as const;

    for (const [path, expected] of routes) {
      const res = await callWorker(harness, {
        method: 'POST',
        path,
        token,
        rawBody: '',
        forbidBody: true,
      });
      assert.equal(res.status, expected, path);
      assert.equal(res.reads, 0, `${path} must not parse a body`);
    }
  } finally {
    await harness.close();
  }
});

test('worker group routes answer 403 for members and 400 when no group is active', async () => {
  const harness = await startWorkerHarness();
  try {
    const hostToken = await registerWorkerUser(harness, 'perm-host@example.com');
    const guestToken = await registerWorkerUser(harness, 'perm-guest@example.com');
    const outsiderToken = await registerWorkerUser(harness, 'perm-outsider@example.com');

    const created = await callWorker(harness, {
      method: 'POST',
      path: '/api/group/create',
      token: hostToken,
      forbidBody: true,
    });
    assert.equal(created.status, 200);
    const groupToken = (created.body as { token: string }).token;

    const joined = await callWorker(harness, {
      method: 'POST',
      path: '/api/group/join',
      token: guestToken,
      body: { token: groupToken },
    });
    assert.equal(joined.status, 200);
    assert.equal((joined.body as { shared_role: string | null }).shared_role, 'participant');

    // A participant may not perform host-only actions.
    const memberCreate = await callWorker(harness, {
      method: 'POST',
      path: '/api/group/create',
      token: guestToken,
      forbidBody: true,
    });
    assert.equal(memberCreate.status, 403);
    const memberRevoke = await callWorker(harness, {
      method: 'POST',
      path: '/api/group/revoke',
      token: guestToken,
      forbidBody: true,
    });
    assert.equal(memberRevoke.status, 403);

    // No active group at all is a bad-request, not a permission failure.
    for (const path of ['/api/group/leave', '/api/group/revoke', '/api/group/approve-budget']) {
      const res = await callWorker(harness, {
        method: 'POST',
        path,
        token: outsiderToken,
        forbidBody: true,
      });
      assert.equal(res.status, 400, path);
      assert.deepEqual(res.body, { error: 'You are not in an active shared order.' });
    }
  } finally {
    await harness.close();
  }
});
