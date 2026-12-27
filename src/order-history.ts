import {
  estimateTravelMinutes,
  ORDER_STATUSES,
  parseJson,
  type Catalog,
  type OrderStatus,
  type Profile,
  type Restaurant,
} from './catalog.js';
import type { Queryable } from './db.js';
import { HttpError } from './errors.js';
import type { Cart, OrderChangeEvent, OrderChangeListener, OrderSnapshot, TrackedOrder } from './order-model.js';

export type OrderRow = { id: string; cart: string; created: number | string; cancelled: number | string };

/** Epoch-millisecond source shared by services so tests can advance time. */
export type Clock = () => number;

/** ETA from the slowest dish plus travel; shared by previews and order snapshots. */
export function estimateOrderEta(
  catalog: Catalog,
  cart: Cart,
  profile: Profile,
  restaurant: Restaurant,
): number {
  const maxPrep = Math.max(
    ...cart.items.map(item => {
      const dish = catalog.dishesById.get(item.dish_id);
      if (!dish) throw new HttpError(404, 'Dish not found');
      return dish.prep_minutes;
    }),
  );
  return maxPrep + estimateTravelMinutes(profile, restaurant);
}

/**
 * Reads placed orders and derives their live status from age, and broadcasts
 * placement/cancellation to order-stream subscribers. CommerceService keeps
 * cart, preview and checkout orchestration and delegates order history here.
 */
export class OrderHistory {
  private readonly listeners = new Set<OrderChangeListener>();
  private readonly now: Clock;

  constructor(
    private readonly catalog: Catalog,
    private readonly orderStageStepMs: number,
    options: { now?: Clock } = {},
  ) {
    this.now = options.now ?? Date.now;
  }

  getOrderStageStepMs(): number {
    return this.orderStageStepMs;
  }

  onOrderChange(listener: OrderChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: OrderChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let a stream subscriber error break commerce operations.
      }
    }
  }

  tracked(row: OrderRow): TrackedOrder {
    const cancelled = Number(row.cancelled);
    const stageIndex = Math.min(
      ORDER_STATUSES.length - 1,
      Math.max(0, Math.floor((this.now() - Number(row.created)) / this.orderStageStepMs)),
    );
    const status: OrderStatus = cancelled ? 'CANCELLED' : ORDER_STATUSES[stageIndex];
    return { order_id: row.id, status, cart: parseJson<Cart>(row.cart, 'order cart') };
  }

  snapshot(row: OrderRow, profile?: Profile): OrderSnapshot {
    const tracked = this.tracked(row);
    const restaurant = tracked.cart.restaurant_id
      ? this.catalog.restaurantsById.get(tracked.cart.restaurant_id)
      : undefined;
    let eta_minutes: number | null = null;
    if (restaurant && profile && tracked.cart.items.length) {
      try {
        eta_minutes = estimateOrderEta(this.catalog, tracked.cart, profile, restaurant);
      } catch {
        eta_minutes = null;
      }
    }
    return {
      ...tracked,
      created: Number(row.created),
      restaurant_name: restaurant?.name ?? null,
      eta_minutes,
    };
  }

  async recent(q: Queryable, uid: string, limit = 1): Promise<TrackedOrder[]> {
    const { rows } = await q.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE user_id = $1 ORDER BY created DESC, seq DESC LIMIT $2',
      [uid, limit],
    );
    return rows.map(row => this.tracked(row));
  }

  async activeRows(q: Queryable, uid: string): Promise<OrderRow[]> {
    const cutoff = this.now() - this.orderStageStepMs * (ORDER_STATUSES.length - 1);
    const { rows } = await q.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE user_id = $1 AND cancelled = 0 AND created > $2 ORDER BY created DESC, seq DESC LIMIT 10',
      [uid, cutoff],
    );
    return rows;
  }

  async loadRow(q: Queryable, uid: string, orderId: string): Promise<OrderRow> {
    const { rows } = await q.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE id = $1 AND user_id = $2',
      [orderId, uid],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'Order not found');
    return row;
  }
}
