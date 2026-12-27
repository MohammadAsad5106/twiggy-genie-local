import test from 'node:test';
import assert from 'node:assert/strict';
import { ORDER_STATUSES } from '../../src/catalog.js';
import { HttpError } from '../../src/errors.js';
import { OrderStreamHub, type InitialOrderEntry } from '../../src/order-stream-core.js';
import { FakeOrderStreamGroups, FakeOrderStreamService } from './order-stream-service-fakes.js';
import { FakeSink, FakeTimers, flushAsync, statusesOf } from './order-stream-transport-fakes.js';

test('attachClient registers the transport only once the initial orders loaded', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('u1', 'o1');
  const hub = new OrderStreamHub(service, undefined, 25_000, { timers: new FakeTimers() });
  const sink = new FakeSink();
  const ready: string[] = [];

  try {
    await hub.attachClient('u1', 'o1', sink, () => ready.push('attached'));
    assert.deepEqual(ready, ['attached']);
    assert.equal(sink.chunks[0], ': connected\n\n');
    assert.deepEqual(statusesOf(sink), ['PLACED']);
  } finally {
    hub.close();
  }
});

test('attachClient leaves the transport untouched when the order cannot be loaded', async () => {
  const service = new FakeOrderStreamService();
  const hub = new OrderStreamHub(service, undefined, 25_000, { timers: new FakeTimers() });
  const sink = new FakeSink();
  const ready: string[] = [];

  try {
    await assert.rejects(
      () => hub.attachClient('u1', 'missing', sink, () => ready.push('attached')),
      (error: unknown) => error instanceof HttpError && error.status === 404,
    );
    assert.deepEqual(ready, []);
    assert.deepEqual(sink.chunks, []);
  } finally {
    hub.close();
  }
});


test('order stream hub pushes the initial snapshot, advances stages and stops at DELIVERED', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('u1', 'o1');
  const timers = new FakeTimers();
  const hub = new OrderStreamHub(service, undefined, 25_000, { timers });
  const sink = new FakeSink();

  try {
    const initial = await hub.loadInitialOrders('u1', 'o1');
    const detach = hub.attach('u1', 'o1', sink, initial);

    assert.equal(sink.chunks[0], ': connected\n\n');
    assert.deepEqual(statusesOf(sink), ['PLACED']);
    assert.equal(sink.events()[0].initial, true);
    assert.equal(timers.pendingTimeouts(), 1);

    for (const status of ORDER_STATUSES.slice(1)) {
      service.setStatus('o1', status);
      assert.equal(timers.runNext(), true);
      await flushAsync();
    }

    assert.deepEqual(statusesOf(sink), [...ORDER_STATUSES]);
    assert.deepEqual(
      sink.events().map(event => event.previous_status),
      [null, 'PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY'],
    );
    assert.ok(sink.events().every(event => event.initial === false || event.status === 'PLACED'));
    assert.equal(timers.pendingTimeouts(), 0);

    detach();
    assert.equal(sink.closed, true);
  } finally {
    hub.close();
  }
  assert.equal(service.listenerCount(), 0);
});

test('order stream hub notifies group participants with shared order metadata', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('owner1', 'o1');
  const groups = new FakeOrderStreamGroups([
    { participantId: 'p1', ownerId: 'owner1', groupCode: 'G1' },
  ]);
  const timers = new FakeTimers();
  const hub = new OrderStreamHub(service, groups, 25_000, { timers });
  const ownerSink = new FakeSink();
  const participantSink = new FakeSink();

  try {
    const ownerInitial = await hub.loadInitialOrders('owner1', 'o1');
    hub.attach('owner1', 'o1', ownerSink, ownerInitial);
    hub.attach('p1', undefined, participantSink, []);

    service.setStatus('o1', 'ACCEPTED');
    service.emit({ type: 'placed', uid: 'owner1', orderId: 'o1' });
    await flushAsync();

    const ownerEvent = ownerSink.events().at(-1);
    assert.equal(ownerEvent?.status, 'ACCEPTED');
    assert.equal(ownerEvent?.shared, undefined);

    const participantEvent = participantSink.events().at(-1);
    assert.equal(participantEvent?.status, 'ACCEPTED');
    assert.equal(participantEvent?.shared, true);
    assert.equal(participantEvent?.group_code, 'G1');
    assert.deepEqual(participantEvent?.items, []);
    assert.equal(participantEvent?.total, 0);

    // Direct participant notification uses the same push path.
    service.setStatus('o1', 'PREPARING');
    await hub.notifyParticipants('owner1', 'o1', ['p1'], 'G1');
    assert.equal(participantSink.events().at(-1)?.status, 'PREPARING');
    assert.equal(participantSink.events().at(-1)?.shared, true);
  } finally {
    hub.close();
  }
});

test('order stream hub clears every per-order timer on cancellation', async () => {
  const service = new FakeOrderStreamService();
  service.addOrder('owner1', 'o1');
  const groups = new FakeOrderStreamGroups([
    { participantId: 'p1', ownerId: 'owner1', groupCode: 'G1' },
  ]);
  const timers = new FakeTimers();
  const hub = new OrderStreamHub(service, groups, 25_000, { timers });
  const ownerSink = new FakeSink();
  const participantSink = new FakeSink();

  try {
    const ownerInitial = await hub.loadInitialOrders('owner1', 'o1');
    hub.attach('owner1', 'o1', ownerSink, ownerInitial);
    const participantSnapshot = await service.orderSnapshot('owner1', 'o1');
    const participantInitial: InitialOrderEntry[] = [
      {
        snapshot: participantSnapshot,
        meta: { ownerUid: 'owner1', shared: true, groupCode: 'G1' },
      },
    ];
    hub.attach('p1', undefined, participantSink, participantInitial);
    assert.equal(timers.pendingTimeouts(), 2);

    service.cancel('o1');
    service.emit({ type: 'cancelled', uid: 'owner1', orderId: 'o1' });
    await flushAsync();

    assert.equal(ownerSink.events().at(-1)?.status, 'CANCELLED');
    assert.equal(participantSink.events().at(-1)?.status, 'CANCELLED');
    assert.equal(timers.pendingTimeouts(), 0);
    assert.ok(timers.clearedTimeouts.length >= 2);

    await flushAsync();
    assert.equal(timers.runNext(), false);
    assert.deepEqual(statusesOf(ownerSink), ['PLACED', 'CANCELLED']);
    assert.deepEqual(statusesOf(participantSink), ['PLACED', 'CANCELLED']);
  } finally {
    hub.close();
  }
});
