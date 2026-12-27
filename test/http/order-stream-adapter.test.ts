import test from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';
import type { OrderStatus } from '../../src/catalog.js';
import type { CommerceService, OrderChangeListener, OrderSnapshot } from '../../src/commerce.js';
import { HttpError } from '../../src/errors.js';
import { OrderStreamManager } from '../../src/http/order-stream.js';

/**
 * `OrderStreamManager` is the Express transport for the shared stream hub, so
 * these tests drive it with fake Express request/response objects and a fake
 * commerce service: no HTTP server and no database are involved.
 */

const SNAPSHOT: OrderSnapshot = {
  order_id: 'o1',
  status: 'PLACED',
  cart: { items: [], total: 0, restaurant_id: null },
  created: Date.now(),
  restaurant_name: 'Test Cafe',
  eta_minutes: 20,
};

type FakeOrder = { status: OrderStatus };

function fakeService(): { service: CommerceService; order: FakeOrder } {
  const order: FakeOrder = { status: 'PLACED' };
  const snapshot = (): OrderSnapshot => ({ ...SNAPSHOT, status: order.status });
  const service = {
    async activeOrders() {
      return [snapshot()];
    },
    async orderSnapshot(_uid: string, orderId: string) {
      if (orderId !== SNAPSHOT.order_id) throw new HttpError(404, 'Order not found');
      return snapshot();
    },
    // A long stage step keeps the hub's refresh timers out of these assertions.
    getOrderStageStepMs() {
      return 60_000;
    },
    onOrderChange(_listener: OrderChangeListener) {
      return () => {};
    },
  } as unknown as CommerceService;
  return { service, order };
}

class FakeRequest {
  private readonly closeHandlers: Array<() => void> = [];

  on(event: string, handler: () => void): void {
    if (event === 'close') this.closeHandlers.push(handler);
  }

  emitClose(): void {
    for (const handler of this.closeHandlers) handler();
  }
}

class FakeResponse {
  readonly headers: Record<string, string> = {};
  readonly chunks: string[] = [];
  writableEnded = false;
  destroyed = false;
  flushed = false;
  private readonly closeHandlers: Array<() => void> = [];

  setHeader(name: string, value: string): void {
    this.headers[name] = value;
  }

  flushHeaders(): void {
    this.flushed = true;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): void {
    this.writableEnded = true;
  }

  on(event: string, handler: () => void): void {
    if (event === 'close') this.closeHandlers.push(handler);
  }

  emitClose(): void {
    this.destroyed = true;
    for (const handler of this.closeHandlers) handler();
  }

  events(): Array<Record<string, unknown>> {
    return this.chunks.flatMap(chunk => {
      const data = /^event: order_status\ndata: (.+)\n\n$/.exec(chunk)?.[1];
      return data ? [JSON.parse(data) as Record<string, unknown>] : [];
    });
  }
}

function pair(): { req: FakeRequest; res: FakeResponse } {
  return { req: new FakeRequest(), res: new FakeResponse() };
}

test('attach writes SSE headers, replays the tracked order and detaches on close', async () => {
  const manager = new OrderStreamManager(fakeService().service);
  const { req, res } = pair();
  try {
    await manager.attach(req as unknown as Request, res as unknown as Response, 'u1');

    assert.equal(res.headers['Content-Type'], 'text/event-stream');
    assert.equal(res.headers['Cache-Control'], 'no-cache');
    assert.equal(res.headers.Connection, 'keep-alive');
    assert.equal(res.headers['X-Accel-Buffering'], 'no');
    assert.equal(res.flushed, true);

    assert.equal(res.chunks[0], ': connected\n\n');
    assert.equal(res.events()[0].status, 'PLACED');

    res.emitClose();
    assert.equal(res.destroyed, true);

    // A detached client is never written to again.
    const written = res.chunks.length;
    await manager.notifyParticipants('u1', 'o1', ['u1'], 'G1');
    assert.equal(res.chunks.length, written);
  } finally {
    manager.close();
  }
});

test('attach validates an explicit order filter before switching to SSE', async () => {
  const manager = new OrderStreamManager(fakeService().service);
  const { req, res } = pair();
  try {
    await assert.rejects(
      manager.attach(req as unknown as Request, res as unknown as Response, 'u1', 'missing'),
      (error: unknown) => error instanceof HttpError && error.status === 404,
    );
    assert.deepEqual(res.headers, {});
    assert.deepEqual(res.chunks, []);
    assert.equal(res.flushed, false);
  } finally {
    manager.close();
  }
});

test('notifyParticipants pushes a shared snapshot to a participant stream', async () => {
  const { service, order } = fakeService();
  const manager = new OrderStreamManager(service);
  const host = pair();
  const participant = pair();
  try {
    await manager.attach(participant.req as unknown as Request, participant.res as unknown as Response, 'p1');
    await manager.attach(
      host.req as unknown as Request,
      host.res as unknown as Response,
      'u1',
      SNAPSHOT.order_id,
    );
    participant.res.chunks.length = 0;
    host.res.chunks.length = 0;

    // Nothing to do without participants.
    await manager.notifyParticipants('u1', SNAPSHOT.order_id, [], 'G1');
    assert.deepEqual(participant.res.chunks, []);

    order.status = 'ACCEPTED';
    await manager.notifyParticipants('u1', SNAPSHOT.order_id, ['p1'], 'G1');
    const shared = participant.res.events().at(-1);
    assert.equal(shared?.status, 'ACCEPTED');
    assert.equal(shared?.shared, true);
    assert.equal(shared?.group_code, 'G1');
    // The host keeps its private view of the same order.
    assert.deepEqual(host.res.chunks, []);
  } finally {
    manager.close();
  }
});

test('close ends every attached response', async () => {
  const manager = new OrderStreamManager(fakeService().service);
  const client = pair();
  await manager.attach(client.req as unknown as Request, client.res as unknown as Response, 'u1');

  manager.close();

  assert.equal(client.res.writableEnded, true);
});
