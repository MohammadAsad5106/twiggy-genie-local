import type { Request, Response } from 'express';
import { ORDER_STATUSES, type OrderStatus } from '../catalog.js';
import type { CartItem, CommerceService, OrderChangeEvent, OrderSnapshot } from '../commerce.js';
import type { GroupOrders } from '../group/group.js';
import { HttpError } from './errors.js';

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
  shared?: boolean;
  group_code?: string;
  items?: CartItem[];
  total?: number;
};

type OrderMeta = {
  ownerUid: string;
  shared: boolean;
  groupCode?: string;
};

type InitialOrderEntry = {
  snapshot: OrderSnapshot;
  meta: OrderMeta;
};

type StreamClient = {
  uid: string;
  res: Response;
  orderIdFilter?: string;
  lastStatus: Map<string, OrderStatus>;
  orderMeta: Map<string, OrderMeta>;
  timers: Map<string, NodeJS.Timeout>;
  heartbeat: NodeJS.Timeout;
  closed: boolean;
};

const DEFAULT_HEARTBEAT_MS = 25_000;
const MIN_STEP_DELAY_MS = 10;

export function formatOrderStatusMessage(
  status: OrderStatus,
  restaurantName: string | null,
  shared = false,
): string {
  const place = restaurantName || 'the restaurant';
  const subject = shared ? 'The shared order' : 'Your order';
  const possessive = shared ? 'the shared order' : 'your order';
  switch (status) {
    case 'PLACED':
      return shared ? `Shared order placed at ${place}.` : `Order placed at ${place}.`;
    case 'ACCEPTED':
      return `${place} accepted ${possessive}.`;
    case 'PREPARING':
      return `${place} is preparing ${shared ? 'the shared order' : 'your food'}.`;
    case 'OUT_FOR_DELIVERY':
      return `${subject} from ${place} is out for delivery.`;
    case 'DELIVERED':
      return `${subject} from ${place} has been delivered.`;
    case 'CANCELLED':
      return `${subject} from ${place} was cancelled.`;
  }
}

function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

function buildStatusEvent(
  snapshot: OrderSnapshot,
  previousStatus: OrderStatus | null,
  initial: boolean,
  meta: OrderMeta,
): OrderStatusEvent {
  const stageIndex = snapshot.status === 'CANCELLED' ? -1 : ORDER_STATUSES.indexOf(snapshot.status);
  const base: OrderStatusEvent = {
    order_id: snapshot.order_id,
    status: snapshot.status,
    previous_status: previousStatus,
    restaurant_name: snapshot.restaurant_name,
    eta_minutes: snapshot.eta_minutes,
    stage_index: stageIndex,
    total_stages: ORDER_STATUSES.length,
    message: formatOrderStatusMessage(snapshot.status, snapshot.restaurant_name, meta.shared),
    initial,
    timestamp: Date.now(),
  };
  if (meta.shared) {
    base.shared = true;
    if (meta.groupCode) base.group_code = meta.groupCode;
    base.items = snapshot.cart.items;
    base.total = snapshot.cart.total;
  }
  return base;
}

export class OrderStreamManager {
  private readonly clients = new Map<string, Set<StreamClient>>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly service: CommerceService,
    private readonly heartbeatMs = DEFAULT_HEARTBEAT_MS,
    private readonly groups?: GroupOrders,
  ) {
    this.unsubscribe = service.onOrderChange(event => {
      void this.handleOrderChange(event);
    });
  }

  private async loadInitialOrders(uid: string, orderIdFilter?: string): Promise<InitialOrderEntry[]> {
    if (orderIdFilter) {
      try {
        const snapshot = await this.service.orderSnapshot(uid, orderIdFilter);
        return [{ snapshot, meta: { ownerUid: uid, shared: false } }];
      } catch (error) {
        if (error instanceof HttpError && error.status === 404 && this.groups) {
          const access = await this.groups.sharedOrderAccess(uid, orderIdFilter);
          if (access) {
            const snapshot = await this.service.orderSnapshot(access.ownerId, orderIdFilter);
            return [
              {
                snapshot,
                meta: { ownerUid: access.ownerId, shared: true, groupCode: access.groupCode },
              },
            ];
          }
        }
        throw error;
      }
    }

    const own = (await this.service.activeOrders(uid)).map(snapshot => ({
      snapshot,
      meta: { ownerUid: uid, shared: false },
    }));
    if (!this.groups) return own;

    const refs = await this.groups.activePlacedOrderRefsForParticipant(uid);
    const shared: InitialOrderEntry[] = [];
    for (const ref of refs) {
      try {
        const snapshot = await this.service.orderSnapshot(ref.ownerId, ref.orderId);
        if (!isTerminalStatus(snapshot.status)) {
          shared.push({
            snapshot,
            meta: { ownerUid: ref.ownerId, shared: true, groupCode: ref.groupCode },
          });
        }
      } catch {
        // Ignore shared orders that can no longer be loaded.
      }
    }
    return [...own, ...shared];
  }

  async attach(req: Request, res: Response, uid: string, orderIdFilter?: string): Promise<void> {
    // Validate explicit order_id before switching the response to text/event-stream.
    const initialOrders = await this.loadInitialOrders(uid, orderIdFilter);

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
      orderMeta: new Map(),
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

    for (const { snapshot, meta } of initialOrders) {
      this.pushSnapshot(client, snapshot, true, meta);
    }
  }

  private writeEvent(client: StreamClient, event: OrderStatusEvent): void {
    if (client.closed || client.res.writableEnded) return;
    client.res.write(`event: order_status\ndata: ${JSON.stringify(event)}\n\n`);
  }

  private pushSnapshot(
    client: StreamClient,
    snapshot: OrderSnapshot,
    initial: boolean,
    meta: OrderMeta = client.orderMeta.get(snapshot.order_id) ?? { ownerUid: client.uid, shared: false },
  ): void {
    if (client.closed) return;
    client.orderMeta.set(snapshot.order_id, meta);
    const previous = client.lastStatus.get(snapshot.order_id) ?? null;
    if (previous === snapshot.status) return;
    client.lastStatus.set(snapshot.order_id, snapshot.status);
    this.writeEvent(client, buildStatusEvent(snapshot, previous, initial, meta));

    if (isTerminalStatus(snapshot.status)) {
      this.clearOrderTimer(client, snapshot.order_id);
      return;
    }
    this.scheduleNextStage(client, snapshot, meta);
  }

  private scheduleNextStage(client: StreamClient, snapshot: OrderSnapshot, meta: OrderMeta): void {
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
        .orderSnapshot(meta.ownerUid, snapshot.order_id)
        .then(fresh => {
          this.pushSnapshot(client, fresh, false, meta);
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

  async notifyParticipants(
    hostUid: string,
    orderId: string,
    participantIds: string[],
    groupCode: string,
  ): Promise<void> {
    if (!participantIds.length) return;
    let snapshot: OrderSnapshot;
    try {
      snapshot = await this.service.orderSnapshot(hostUid, orderId);
    } catch {
      return;
    }
    const meta: OrderMeta = { ownerUid: hostUid, shared: true, groupCode };
    for (const participantId of participantIds) {
      const bucket = this.clients.get(participantId);
      if (!bucket || bucket.size === 0) continue;
      for (const client of bucket) {
        if (client.orderIdFilter && client.orderIdFilter !== orderId) continue;
        this.pushSnapshot(client, snapshot, false, meta);
      }
    }
  }

  private async handleOrderChange(event: OrderChangeEvent): Promise<void> {
    const ownBucket = this.clients.get(event.uid);
    const participants = this.groups ? await this.groups.participantIdsForOrder(event.orderId) : [];
    const hasOwn = Boolean(ownBucket && ownBucket.size > 0);
    const hasParticipantClients = participants.some(p => {
      const b = this.clients.get(p.participantId);
      return Boolean(b && b.size > 0);
    });
    if (!hasOwn && !hasParticipantClients) return;

    let snapshot: OrderSnapshot;
    try {
      snapshot = await this.service.orderSnapshot(event.uid, event.orderId);
    } catch {
      return;
    }

    if (ownBucket) {
      const ownMeta: OrderMeta = { ownerUid: event.uid, shared: false };
      for (const client of ownBucket) {
        if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
        if (event.type === 'cancelled') {
          this.clearOrderTimer(client, event.orderId);
        }
        this.pushSnapshot(client, snapshot, false, ownMeta);
      }
    }

    for (const { participantId, ownerId, groupCode } of participants) {
      const bucket = this.clients.get(participantId);
      if (!bucket || bucket.size === 0) continue;
      const meta: OrderMeta = { ownerUid: ownerId, shared: true, groupCode };
      for (const client of bucket) {
        if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
        if (event.type === 'cancelled') {
          this.clearOrderTimer(client, event.orderId);
        }
        this.pushSnapshot(client, snapshot, false, meta);
      }
    }
  }

  private removeClient(client: StreamClient): void {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeat);
    for (const timer of client.timers.values()) clearTimeout(timer);
    client.timers.clear();
    client.orderMeta.clear();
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
