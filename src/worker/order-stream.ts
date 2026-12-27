import { ORDER_STATUSES, type OrderStatus } from '../catalog.js';
import type { CartItem, CommerceService, OrderChangeEvent, OrderSnapshot } from '../commerce.js';
import type { GroupOrders } from '../group/group.js';
import { HttpError } from '../http/errors.js';
import { formatOrderStatusMessage } from '../http/order-stream.js';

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
  write: (chunk: string) => void;
  closeStream: () => void;
  orderIdFilter?: string;
  lastStatus: Map<string, OrderStatus>;
  orderMeta: Map<string, OrderMeta>;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  heartbeat: ReturnType<typeof setInterval>;
  closed: boolean;
};

const DEFAULT_HEARTBEAT_MS = 25_000;
const MIN_STEP_DELAY_MS = 10;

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

export class WorkerOrderStreamManager {
  private readonly clients = new Map<string, Set<StreamClient>>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly service: CommerceService,
    private readonly groups?: GroupOrders,
    private readonly heartbeatMs = DEFAULT_HEARTBEAT_MS,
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

  async attach(
    uid: string,
    orderIdFilter: string | undefined,
    signal: AbortSignal,
    corsHeaders: Record<string, string>,
  ): Promise<Response> {
    const initialOrders = await this.loadInitialOrders(uid, orderIdFilter);
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    const client: StreamClient = {
      uid,
      write: (chunk: string) => {
        if (client.closed) return;
        writer.write(encoder.encode(chunk)).catch(() => {
          this.removeClient(client);
        });
      },
      closeStream: () => {
        writer.close().catch(() => {
          // Stream may already be closed by the client.
        });
      },
      orderIdFilter,
      lastStatus: new Map(),
      orderMeta: new Map(),
      timers: new Map(),
      heartbeat: setInterval(() => {
        if (!client.closed) client.write(': heartbeat\n\n');
      }, this.heartbeatMs),
      closed: false,
    };

    let bucket = this.clients.get(uid);
    if (!bucket) {
      bucket = new Set();
      this.clients.set(uid, bucket);
    }
    bucket.add(client);

    const cleanup = () => this.removeClient(client);
    if (signal.aborted) {
      cleanup();
    } else {
      signal.addEventListener('abort', cleanup, { once: true });
    }

    client.write(': connected\n\n');
    for (const { snapshot, meta } of initialOrders) {
      this.pushSnapshot(client, snapshot, true, meta);
    }

    return new Response(readable, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  private writeEvent(client: StreamClient, event: OrderStatusEvent): void {
    if (client.closed) return;
    client.write(`event: order_status\ndata: ${JSON.stringify(event)}\n\n`);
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
      void this.refreshOrderForClient(client, snapshot.order_id, meta);
    }, delay);
    client.timers.set(snapshot.order_id, timer);
  }

  private async refreshOrderForClient(
    client: StreamClient,
    orderId: string,
    meta: OrderMeta,
  ): Promise<void> {
    try {
      const snapshot = await this.service.orderSnapshot(meta.ownerUid, orderId);
      if (!client.closed) this.pushSnapshot(client, snapshot, false, meta);
    } catch {
      // Order may have been removed or is no longer accessible.
    }
  }

  private async handleOrderChange(event: OrderChangeEvent): Promise<void> {
    const ownerClients = this.clients.get(event.uid);
    let snapshot: OrderSnapshot | null = null;
    const ensureSnapshot = async () => {
      if (!snapshot) snapshot = await this.service.orderSnapshot(event.uid, event.orderId);
      return snapshot;
    };

    if (ownerClients && ownerClients.size > 0) {
      try {
        const snap = await ensureSnapshot();
        for (const client of ownerClients) {
          if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
          this.pushSnapshot(client, snap, false, { ownerUid: event.uid, shared: false });
        }
      } catch {
        // Ignore transient lookup failures.
      }
    }

    for (const [uid, bucket] of this.clients.entries()) {
      if (uid === event.uid) continue;
      for (const client of bucket) {
        const meta = client.orderMeta.get(event.orderId);
        if (!meta || meta.ownerUid !== event.uid) continue;
        if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
        try {
          const snap = await ensureSnapshot();
          this.pushSnapshot(client, snap, false, meta);
        } catch {
          // Ignore transient lookup failures.
        }
      }
    }
  }

  async notifyParticipants(
    hostUid: string,
    orderId: string,
    participantIds: readonly string[],
    groupCode: string,
  ): Promise<void> {
    if (participantIds.length === 0) return;
    let snapshot: OrderSnapshot;
    try {
      snapshot = await this.service.orderSnapshot(hostUid, orderId);
    } catch {
      return;
    }
    const meta: OrderMeta = { ownerUid: hostUid, shared: true, groupCode };
    for (const participantUid of participantIds) {
      const bucket = this.clients.get(participantUid);
      if (!bucket) continue;
      for (const client of bucket) {
        if (client.orderIdFilter && client.orderIdFilter !== orderId) continue;
        this.pushSnapshot(client, snapshot, false, meta);
      }
    }
  }

  private clearOrderTimer(client: StreamClient, orderId: string): void {
    const existing = client.timers.get(orderId);
    if (existing) {
      clearTimeout(existing);
      client.timers.delete(orderId);
    }
  }

  private removeClient(client: StreamClient): void {
    if (client.closed) return;
    client.closed = true;
    clearInterval(client.heartbeat);
    for (const timer of client.timers.values()) clearTimeout(timer);
    client.timers.clear();
    client.closeStream();
    const bucket = this.clients.get(client.uid);
    if (bucket) {
      bucket.delete(client);
      if (bucket.size === 0) this.clients.delete(client.uid);
    }
  }

  close(): void {
    this.unsubscribe();
    for (const bucket of this.clients.values()) {
      for (const client of [...bucket]) this.removeClient(client);
    }
    this.clients.clear();
  }
}
