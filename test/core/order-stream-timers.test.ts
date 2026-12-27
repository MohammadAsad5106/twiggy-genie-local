import test from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../../src/errors.js';
import { OrderStreamHub } from '../../src/order-stream-core.js';
import { FakeOrderStreamService } from './order-stream-service-fakes.js';
import { FakeSink, FakeTimers, flushAsync, statusesOf } from './order-stream-transport-fakes.js';

test('order stream hub retries a failed stage refresh with backoff and stops after the retry bound', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('u1', 'o1');
  const timers = new FakeTimers();
  const hub = new OrderStreamHub(service, undefined, 25_000, {
    timers,
    retryDelayMs: 10,
    maxRefreshAttempts: 3,
  });
  const sink = new FakeSink();

  try {
    const initial = await hub.loadInitialOrders('u1', 'o1');
    hub.attach('u1', 'o1', sink, initial);
    assert.equal(service.snapshotCalls.count, 1);

    service.failOrder('o1', new Error('transient read failure'));

    // First refresh plus two bounded retries, then the order is left alone.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal(timers.runNext(), true);
      await flushAsync();
      if (attempt < 2) assert.equal(timers.pendingTimeouts(), 1);
    }

    assert.equal(timers.pendingTimeouts(), 0);
    assert.equal(service.snapshotCalls.count, 4);
    assert.deepEqual(statusesOf(sink), ['PLACED']);
  } finally {
    hub.close();
  }
});

test('order stream hub stops immediately on a missing order and recovers from one transient failure', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('u1', 'gone');
  service.addOrder('u1', 'flaky');
  const timers = new FakeTimers();
  const hub = new OrderStreamHub(service, undefined, 25_000, {
    timers,
    retryDelayMs: 10,
  });
  const goneSink = new FakeSink();
  const flakySink = new FakeSink();

  try {
    hub.attach('u1', 'gone', goneSink, await hub.loadInitialOrders('u1', 'gone'));
    service.failOrder('gone', new HttpError(404, 'Order not found'));
    const callsBefore = service.snapshotCalls.count;
    assert.equal(timers.runNext(), true);
    await flushAsync();
    assert.equal(timers.pendingTimeouts(), 0);
    assert.equal(service.snapshotCalls.count, callsBefore + 1);

    hub.attach('u1', 'flaky', flakySink, await hub.loadInitialOrders('u1', 'flaky'));
    service.failOrder('flaky', new Error('transient read failure'), 1);
    assert.equal(timers.runNext(), true);
    await flushAsync();
    assert.equal(timers.pendingTimeouts(), 1);

    service.setStatus('flaky', 'ACCEPTED');
    assert.equal(timers.runNext(), true);
    await flushAsync();
    assert.deepEqual(statusesOf(flakySink), ['PLACED', 'ACCEPTED']);
    assert.equal(timers.pendingTimeouts(), 1);
  } finally {
    hub.close();
  }
});

test('order stream hub detaches clients when the sink reports a transport close', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('u1', 'o1');
  const timers = new FakeTimers();
  const hub = new OrderStreamHub(service, undefined, 25_000, { timers });
  const sink = new FakeSink();

  try {
    hub.attach('u1', 'o1', sink, await hub.loadInitialOrders('u1', 'o1'));
    assert.equal(timers.pendingTimeouts(), 1);

    sink.simulateTransportClose();
    assert.equal(sink.closed, true);
    assert.equal(timers.pendingTimeouts(), 0);
    assert.equal(timers.clearedTimeouts.length, 1);
  } finally {
    hub.close();
  }
});
