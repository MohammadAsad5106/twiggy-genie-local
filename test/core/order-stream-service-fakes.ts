import type { OrderStatus } from '../../src/catalog.js';
import type { OrderChangeEvent, OrderChangeListener, OrderSnapshot } from '../../src/commerce.js';
import { HttpError } from '../../src/errors.js';
import type { OrderStreamGroups, OrderStreamService } from '../../src/order-stream-core.js';

/**
 * Commerce and group doubles for the order-stream hub tests. They keep the hub's
 * dependencies to the small `OrderStreamService`/`OrderStreamGroups` contracts so
 * the tests never touch a database or an HTTP server.
 */

export type FakeOrder = {
  uid: string;
  snapshot: OrderSnapshot;
  frozen: boolean;
};

export class FakeOrderStreamService implements OrderStreamService {
  readonly snapshotCalls = { count: 0 };
  private readonly orders = new Map<string, FakeOrder>();
  private readonly failures = new Map<string, { remaining: number; error: Error }>();
  private readonly listeners = new Set<OrderChangeListener>();

  addOrder(uid: string, orderId: string, status: OrderStatus = 'PLACED'): void {
    this.orders.set(orderId, {
      uid,
      frozen: false,
      snapshot: {
        order_id: orderId,
        status,
        cart: { items: [], total: 0, restaurant_id: null },
        created: Date.now(),
        restaurant_name: 'Test Cafe',
        eta_minutes: 20,
      },
    });
  }

  setStatus(orderId: string, status: OrderStatus): void {
    const order = this.requiredOrder(orderId);
    order.snapshot = { ...order.snapshot, status };
  }

  cancel(orderId: string): void {
    const order = this.requiredOrder(orderId);
    order.frozen = true;
    order.snapshot = { ...order.snapshot, status: 'CANCELLED' };
  }

  failOrder(orderId: string, error: Error, times = Number.MAX_SAFE_INTEGER): void {
    this.failures.set(orderId, { remaining: times, error });
  }

  clearFailures(orderId: string): void {
    this.failures.delete(orderId);
  }

  emit(event: OrderChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  async activeOrders(uid: string): Promise<OrderSnapshot[]> {
    return [...this.orders.values()]
      .filter(order => order.uid === uid)
      .map(order => order.snapshot);
  }

  async orderSnapshot(uid: string, orderId: string): Promise<OrderSnapshot> {
    this.snapshotCalls.count += 1;
    const failure = this.failures.get(orderId);
    if (failure && failure.remaining > 0) {
      failure.remaining -= 1;
      throw failure.error;
    }
    const order = this.requiredOrder(orderId);
    if (order.uid !== uid) throw new HttpError(404, 'Order not found');
    return order.snapshot;
  }

  getOrderStageStepMs(): number {
    return 20;
  }

  onOrderChange(listener: OrderChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private requiredOrder(orderId: string): FakeOrder {
    const order = this.orders.get(orderId);
    if (!order) throw new HttpError(404, 'Order not found');
    return order;
  }
}

export class FakeOrderStreamGroups implements OrderStreamGroups {
  constructor(
    private readonly participants: Array<{
      participantId: string;
      ownerId: string;
      groupCode: string;
    }> = [],
  ) {}

  async sharedOrderAccess(
    _participantUid: string,
    _orderId: string,
  ): Promise<{ ownerId: string; groupCode: string } | null> {
    return null;
  }

  async activePlacedOrderRefsForParticipant(
    _participantUid: string,
  ): Promise<Array<{ orderId: string; ownerId: string; groupCode: string }>> {
    return [];
  }

  async participantIdsForOrder(
    _orderId: string,
  ): Promise<Array<{ participantId: string; ownerId: string; groupCode: string }>> {
    return this.participants;
  }
}
