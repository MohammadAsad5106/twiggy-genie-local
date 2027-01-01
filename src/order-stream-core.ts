import { ORDER_STATUSES, type OrderStatus } from './catalog.js';
import type { CommerceService } from './commerce.js';
import { HttpError } from './errors.js';
import type { GroupOrderStore } from './group/group.js';
import {
  buildStatusEvent,
  isTerminalStatus,
  type OrderMeta,
  type OrderStatusEvent,
} from './order-stream-events.js';
import { logOrderStreamError } from './order-stream-logger.js';
import type { OrderChangeEvent, OrderChangeListener, OrderSnapshot } from './order-model.js';
import {
  DEFAULT_STREAM_HEARTBEAT_MS,
  defaultStreamTimers,
  type StreamSink,
  type StreamTimerAdapter,
  type StreamTimerHandle,
} from './order-stream-transport.js';

export type { OrderMeta, OrderStatusEvent } from './order-stream-events.js';
export { buildStatusEvent, formatOrderStatusMessage, isTerminalStatus } from './order-stream-events.js';
export {
  DEFAULT_STREAM_HEARTBEAT_MS,
  defaultStreamTimers,
  type StreamSink,
  type StreamTimerAdapter,
  type StreamTimerHandle,
} from './order-stream-transport.js';

/**
 * Transport-neutral order-tracking state machine shared by the Express and the
 * Cloudflare Workers order-stream adapters. It owns the client registry, the
 * heartbeat and per-order stage timers, snapshot loading/pushing and cleanup;
 * adapters only provide a `StreamSink` over their transport.
 */

export type InitialOrderEntry = {
  snapshot: OrderSnapshot;
  meta: OrderMeta;
};

/** The subset of the commerce service the stream hub depends on. */
export type OrderStreamService = Pick<
  CommerceService,
  'activeOrders' | 'getOrderStageStepMs' | 'onOrderChange' | 'orderSnapshot'
>;

/** The subset of the group service the stream hub depends on. */
export type OrderStreamGroups = Pick<
  GroupOrderStore,
  'activePlacedOrderRefsForParticipant' | 'participantIdsForOrder' | 'sharedOrderAccess'
>;

export type OrderStreamHubOptions = {
  timers?: StreamTimerAdapter;
  retryDelayMs?: number;
  maxRefreshAttempts?: number;
};

type StreamClient = {
  uid: string;
  sink: StreamSink;
  orderIdFilter?: string;
  lastStatus: Map<string, OrderStatus>;
  orderMeta: Map<string, OrderMeta>;
  timers: Map<string, StreamTimerHandle>;
  refreshAttempts: Map<string, number>;
  heartbeat: StreamTimerHandle;
  closed: boolean;
};

const MIN_STEP_DELAY_MS = 10;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_MAX_REFRESH_ATTEMPTS = 3;

export class OrderStreamHub {
  private readonly clients = new Map<string, Set<StreamClient>>();
  private readonly unsubscribe: () => void;
  private readonly heartbeatMs: number;
  private readonly timers: StreamTimerAdapter;
  private readonly retryDelayMs: number;
  private readonly maxRefreshAttempts: number;

  constructor(
    private readonly service: OrderStreamService,
    private readonly groups?: OrderStreamGroups,
    heartbeatMs = DEFAULT_STREAM_HEARTBEAT_MS,
    options: OrderStreamHubOptions = {},
  ) {
    this.heartbeatMs = heartbeatMs;
    this.timers = options.timers ?? defaultStreamTimers;
    this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.maxRefreshAttempts = options.maxRefreshAttempts ?? DEFAULT_MAX_REFRESH_ATTEMPTS;
    const listener: OrderChangeListener = event => {
      void this.handleOrderChange(event).catch(error => {
        logOrderStreamError('Failed to handle order change', error);
      });
    };
    this.unsubscribe = service.onOrderChange(listener);
  }

  async loadInitialOrders(uid: string, orderIdFilter?: string): Promise<InitialOrderEntry[]> {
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

  /**
   * Loads the initial orders for a new subscriber and registers `sink`, so both
   * transports share the ordering and only build their transport plumbing.
   * `onReady` runs after loading succeeds and before the first chunk is written,
   * which lets the Express adapter switch to SSE only once the request is valid.
   */
  async attachClient(
    uid: string,
    orderIdFilter: string | undefined,
    sink: StreamSink,
    onReady?: () => void,
  ): Promise<() => void> {
    const initialOrders = await this.loadInitialOrders(uid, orderIdFilter);
    onReady?.();
    return this.attach(uid, orderIdFilter, sink, initialOrders);
  }

  /**
   * Registers an already-loaded sink as a stream client and replays the initial
   * orders. Returns an idempotent detach function; adapters call it from their
   * transport's close/abort hook.
   */
  attach(
    uid: string,
    orderIdFilter: string | undefined,
    sink: StreamSink,
    initialOrders: readonly InitialOrderEntry[],
  ): () => void {
    const client: StreamClient = {
      uid,
      sink,
      orderIdFilter,
      lastStatus: new Map(),
      orderMeta: new Map(),
      timers: new Map(),
      refreshAttempts: new Map(),
      heartbeat: this.timers.setInterval(() => {
        this.writeChunk(client, ': heartbeat\n\n');
      }, this.heartbeatMs),
      closed: false,
    };

    let bucket = this.clients.get(uid);
    if (!bucket) {
      bucket = new Set();
      this.clients.set(uid, bucket);
    }
    bucket.add(client);

    const detach = () => this.removeClient(client);
    sink.onClose?.(detach);

    this.writeChunk(client, ': connected\n\n');
    for (const { snapshot, meta } of initialOrders) {
      this.pushSnapshot(client, snapshot, true, meta);
    }
    return detach;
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
    for (const participantId of participantIds) {
      const bucket = this.clients.get(participantId);
      if (!bucket || bucket.size === 0) continue;
      for (const client of bucket) {
        if (client.orderIdFilter && client.orderIdFilter !== orderId) continue;
        this.pushSnapshot(client, snapshot, false, meta);
      }
    }
  }

  close(): void {
    this.unsubscribe();
    for (const bucket of this.clients.values()) {
      for (const client of [...bucket]) this.removeClient(client);
    }
    this.clients.clear();
  }

  private writeChunk(client: StreamClient, chunk: string): void {
    if (client.closed) return;
    try {
      client.sink.write(chunk);
    } catch {
      this.removeClient(client);
    }
  }

  private writeEvent(client: StreamClient, event: OrderStatusEvent): void {
    this.writeChunk(client, `event: order_status\ndata: ${JSON.stringify(event)}\n\n`);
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

    client.refreshAttempts.delete(snapshot.order_id);
    this.armRefresh(client, snapshot.order_id, meta, delay, 0);
  }

  private armRefresh(
    client: StreamClient,
    orderId: string,
    meta: OrderMeta,
    delayMs: number,
    attempt: number,
  ): void {
    const timer = this.timers.setTimeout(() => {
      client.timers.delete(orderId);
      if (client.closed) return;
      void this.refreshOrderForClient(client, orderId, meta, attempt);
    }, delayMs);
    client.timers.set(orderId, timer);
  }

  private async refreshOrderForClient(
    client: StreamClient,
    orderId: string,
    meta: OrderMeta,
    attempt: number,
  ): Promise<void> {
    if (client.closed) return;
    try {
      const snapshot = await this.service.orderSnapshot(meta.ownerUid, orderId);
      if (client.closed) return;
      client.refreshAttempts.delete(orderId);
      this.pushSnapshot(client, snapshot, false, meta);
    } catch (error) {
      if (client.closed) return;
      this.clearOrderTimer(client, orderId);
      const retriesLeft = attempt + 1 < this.maxRefreshAttempts;
      if (this.isOrderGone(error) || !retriesLeft) {
        // The order or its owner is gone, or retries are exhausted: stop tracking.
        client.refreshAttempts.delete(orderId);
        return;
      }
      // One transient read error must not freeze the stream: re-arm with backoff.
      client.refreshAttempts.set(orderId, attempt + 1);
      this.armRefresh(client, orderId, meta, this.retryDelayMs, attempt + 1);
    }
  }

  private isOrderGone(error: unknown): boolean {
    return error instanceof HttpError && error.status === 404;
  }

  private clearOrderTimer(client: StreamClient, orderId: string): void {
    const existing = client.timers.get(orderId);
    if (existing !== undefined) {
      this.timers.clearTimeout(existing);
      client.timers.delete(orderId);
    }
  }

  private async participantTargets(
    orderId: string,
  ): Promise<ReadonlyArray<{ participantId: string; ownerId: string; groupCode: string }>> {
    if (!this.groups) return [];
    try {
      return await this.groups.participantIdsForOrder(orderId);
    } catch (error) {
      logOrderStreamError('Failed to look up order participants', error);
      return [];
    }
  }

  private async handleOrderChange(event: OrderChangeEvent): Promise<void> {
    const targets = new Map<StreamClient, OrderMeta>();

    const ownBucket = this.clients.get(event.uid);
    if (ownBucket) {
      const ownMeta: OrderMeta = { ownerUid: event.uid, shared: false };
      for (const client of ownBucket) {
        if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
        targets.set(client, ownMeta);
      }
    }

    for (const participant of await this.participantTargets(event.orderId)) {
      const bucket = this.clients.get(participant.participantId);
      if (!bucket || bucket.size === 0) continue;
      const meta: OrderMeta = {
        ownerUid: participant.ownerId,
        shared: true,
        groupCode: participant.groupCode,
      };
      for (const client of bucket) {
        if (targets.has(client)) continue;
        if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
        targets.set(client, meta);
      }
    }

    // Clients already tracking this shared order without a group row (e.g. the
    // group lookup failed) still receive updates based on their order metadata.
    for (const [uid, bucket] of this.clients) {
      if (uid === event.uid) continue;
      for (const client of bucket) {
        if (targets.has(client)) continue;
        const meta = client.orderMeta.get(event.orderId);
        if (!meta || meta.ownerUid !== event.uid || !meta.shared) continue;
        if (client.orderIdFilter && client.orderIdFilter !== event.orderId) continue;
        targets.set(client, meta);
      }
    }

    if (targets.size === 0) return;

    let snapshot: OrderSnapshot;
    try {
      snapshot = await this.service.orderSnapshot(event.uid, event.orderId);
    } catch {
      return;
    }

    for (const [client, meta] of targets) {
      if (event.type === 'cancelled') this.clearOrderTimer(client, event.orderId);
      this.pushSnapshot(client, snapshot, false, meta);
    }
  }

  private removeClient(client: StreamClient): void {
    if (client.closed) return;
    client.closed = true;
    this.timers.clearInterval(client.heartbeat);
    for (const timer of client.timers.values()) this.timers.clearTimeout(timer);
    client.timers.clear();
    client.refreshAttempts.clear();
    client.orderMeta.clear();
    const bucket = this.clients.get(client.uid);
    if (bucket) {
      bucket.delete(client);
      if (bucket.size === 0) this.clients.delete(client.uid);
    }
    try {
      client.sink.close();
    } catch {
      // The transport is already closed.
    }
  }
}

/**
 * Shared shell for the Express and Workers transports: both own a hub and expose
 * the same participant-notification and shutdown surface to their runtime.
 */
export abstract class OrderStreamAdapter {
  protected readonly hub: OrderStreamHub;

  protected constructor(
    service: OrderStreamService,
    groups?: OrderStreamGroups,
    heartbeatMs = DEFAULT_STREAM_HEARTBEAT_MS,
  ) {
    this.hub = new OrderStreamHub(service, groups, heartbeatMs);
  }

  async notifyParticipants(
    hostUid: string,
    orderId: string,
    participantIds: readonly string[],
    groupCode: string,
  ): Promise<void> {
    await this.hub.notifyParticipants(hostUid, orderId, participantIds, groupCode);
  }

  close(): void {
    this.hub.close();
  }
}
