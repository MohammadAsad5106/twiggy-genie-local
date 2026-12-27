import { ORDER_STATUSES, type OrderStatus } from './catalog.js';
import type { CartItem, OrderSnapshot } from './order-model.js';

/**
 * Wire shape and message helpers for `order_status` SSE events. Shared by the
 * order-stream hub and both transport adapters so every runtime emits the same
 * payload for the same snapshot.
 */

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

/** Who owns a snapshot and whether it reaches the client as a shared order. */
export type OrderMeta = {
  ownerUid: string;
  shared: boolean;
  groupCode?: string;
};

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
    default: {
      // `OrderStatus` is a closed union, so a new member fails to compile here.
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function isTerminalStatus(status: OrderStatus): boolean {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

export function buildStatusEvent(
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
