import type { Request, Response } from 'express';
import { ORDER_STATUSES, type OrderStatus } from '../catalog.js';
import type { CommerceService, OrderChangeEvent, OrderSnapshot } from '../commerce.js';

export type OrderStatusEvent = {
  order_id: string;
  status: OrderStatus;
  previous_status: OrderStatus | null;
  restaurant_name: string | null;
  eta_minutes: number | null;
  stage_index: number;
  total_stages: number;
  message: string;
  initial: boolean;
  timestamp: number;
};

type StreamClient = {
  uid: string;
  res: Response;
  orderIdFilter?: string;
  lastStatus: Map<string, OrderStatus>;
  timers: Map<string, NodeJS.Timeout>;
  heartbeat: NodeJS.Timeout;
  closed: boolean;
};

const DEFAULT_HEARTBEAT_MS = 25_000;
const MIN_STEP_DELAY_MS = 10;

export function formatOrderStatusMessage(status: OrderStatus, restaurantName: string | null): string {
  const place = restaurantName || 'the restaurant';
  switch (status) {
    case 'PLACED':
      return `Order placed at ${place}.`;
    case 'ACCEPTED':
      return `${place} accepted your order.`;
    case 'PREPARING':
      return `${place} is preparing your food.`;
    case 'OUT_FOR_DELIVERY':
      return `Your order from ${place} is out for delivery.`;
    case 'DELIVERED':
      return `Your order from ${place} has been delivered.`;
    case 'CANCELLED':
      return `Your order from ${place} was cancelled.`;
  }
}

function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

function buildStatusEvent(
  snapshot: OrderSnapshot,
  previousStatus: OrderStatus | null,
  initial: boolean,
): OrderStatusEvent {
  const stageIndex = snapshot.status === 'CANCELLED' ? -1 : ORDER_STATUSES.indexOf(snapshot.status);
  return {
    order_id: snapshot.order_id,
    status: snapshot.status,
    previous_status: previousStatus,
    restaurant_name: snapshot.restaurant_name,
    eta_minutes: snapshot.eta_minutes,
    stage_index: stageIndex,
    total_stages: ORDER_STATUSES.length,
    message: formatOrderStatusMessage(snapshot.status, snapshot.restaurant_name),
    initial,
    timestamp: Date.now(),
  };
}

export class OrderStreamManager {
  private readonly clients = new Map<string, Set<StreamClient>>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly service: CommerceService,
    private readonly heartbeatMs = DEFAULT_HEARTBEAT_MS,
  ) {
    this.unsubscribe = service.onOrderChange(event => {
      void this.handleOrderChange(event);
    });
  }

  async attach(req: Request, res: Response, uid: string, orderIdFilter?: string): Promise<void> {
    // Validate explicit order_id before switching the response to text/event-stream.
    const initialOrders = orderIdFilter
      ? [await this.service.orderSnapshot(uid, orderIdFilter)]
      : await this.service.activeOrders(uid);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write(': connected\n\n');

    const client: StreamClient = {
      uid,
      res,
      orderIdFilter,
      lastStatus: new Map(),
      timers: new Map(),
      heartbeat: setInterval(() => {
        if (!client.closed && !res.writableEnded) res.write(': heartbeat\n\n');
      }, this.heartbeatMs).unref(),
      closed: false,
    };

    let bucket = this.clients.get(uid);
    if (!bucket) {
      bucket = new Set();
      this.clients.set(uid, bucket);
    }
    bucket.add(client);

    const cleanup = () => this.removeClient(client);
    req.on('close', cleanup);
    res.on('close', cleanup);

    for (const snapshot of initialOrders) {
      this.pushSnapshot(client, snapshot, true);
    }
  }

  private writeEvent(client: StreamClient, event: OrderStatusEvent): void {
    if (client.closed || client.res.writableEnded) return;
    client.res.write(`event: order_status\ndata: ${JSON.stringify(event)}\n\n`);
  }

  private pushSnapshot(client: StreamClient, snapshot: OrderSnapshot, initial: boolean): void {
    if (client.closed) return;
    const previous = client.lastStatus.get(snapshot.order_id) ?? null;
    if (previous === snapshot.status) return;
    client.lastStatus.set(snapshot.order_id, snapshot.status);
    this.writeEvent(client, buildStatusEvent(snapshot, previous, initial));

    if (isTerminalStatus(snapshot.status)) {
      this.clearOrderTimer(client, snapshot.order_id);
      return;
    }
    this.scheduleNextStage(client, snapshot);
  }

  private scheduleNextStage(client: StreamClient, snapshot: OrderSnapshot): void {
    this.clearOrderTimer(client, snapshot.order_id);
    if (client.closed || snapshot.status === 'CANCELLED' || snapshot.status === 'DELIVERED') return;

    const currentIndex = ORDER_STATUSES.indexOf(snapshot.status);
    if (currentIndex < 0 || currentIndex >= ORDER_STATUSES.length - 1) return;

    const stepMs = this.service.getOrderStageStepMs();
    const nextTransitionAt = snapshot.created + (currentIndex + 1) * stepMs;
    const delay = Math.max(MIN_STEP_DELAY_MS, nextTransitionAt - Date.now() + 5);

    const timer = setTimeout(() => {
      client.timers.delete(snapshot.order_id);
      if (client.closed) return;
      void this.service
        .orderSnapshot(client.uid, snapshot.order_id)
        .then(fresh => {
          this.pushSnapshot(client, fresh, false);
        })
        .catch(() => {
          // Order or user no longer available; stop tracking this order.
        });
    }, delay).unref();

    client.timers.set(snapshot.order_id, timer);
  }

  private clearOrderTimer(client: StreamClient, orderId: string): void {
    const existing = client.timers.get(orderId);
    if (existing) {
      clearTimeout(existing);
      client.timers.delete(orderId);
    }
  }

  private async handleOrderChange(event: OrderChangeEvent): Promise<void> {
    const bucket = this.clients.get(event.uid);
    if (!bucket || bucket.size === 0) return;

    let snapshot: OrderSnapshot;
    try {
      snapshot = await this.service.orderSnapshot(event.uid, event.orderId);
    } catch {
      return;
    }

    for (const client of bucket) {
      if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
      if (event.type === 'cancelled') {
        this.clearOrderTimer(client, event.orderId);
      }
      this.pushSnapshot(client, snapshot, false);
    }
  }

  private removeClient(client: StreamClient): void {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeat);
    for (const timer of client.timers.values()) clearTimeout(timer);
    client.timers.clear();
    const bucket = this.clients.get(client.uid);
    if (bucket) {
      bucket.delete(client);
      if (bucket.size === 0) this.clients.delete(client.uid);
    }
  }

  close(): void {
    this.unsubscribe();
    for (const bucket of this.clients.values()) {
      for (const client of bucket) {
        this.removeClient(client);
        if (!client.res.writableEnded) client.res.end();
      }
    }
    this.clients.clear();
  }
}
