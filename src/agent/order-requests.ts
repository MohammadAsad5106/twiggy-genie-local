import type { OrderingService, Preview, TrackedOrder } from '../commerce.js';

export type OrderCommandResult =
  | { preview: Preview; usualRestaurant?: string; reply?: undefined; cancelled?: undefined }
  | { reply: string; cancelled?: boolean; preview?: undefined; usualRestaurant?: undefined };

const REPEAT_PATTERN =
  /^(?:(?:repeat|re-?order|order) (?:my |the )?(?:last|previous) (?:order|meal)(?: again)?|re-?order|same as (?:last time|my last order)|(?:my )?(?:last|pichla) order (?:repeat kar do|phir se)|\u092a\u093f\u091b\u0932\u093e \u0911\u0930\u094d\u0921\u0930 \u0926\u094b\u0939\u0930\u093e\u0913)$/u;
const USUAL_ORDER_PATTERN =
  /^(?:(?:order|get|give me|bring me|repeat|re-?order) )?(?:my |the )?usual(?: order| meal)?(?: from (.+))?$/u;
const LIST_PATTERN =
  /^(?:show |list |see |view )?(?:me )?(?:my )?(?:order history|past orders|previous orders|recent orders|orders)$/;
const LAST_PATTERN =
  /^(?:(?:show |see |view |get )?(?:me )?(?:my |the )?(?:last|previous) (?:order|meal)|what (?:did i order last(?: time)?|was my (?:last|previous) order)|mera pichla order dikhao)$/;
const STATUS_PATTERN =
  /^(?:(?:track|check|where is|where's|status of|show me the status of|what is the status of|what's the status of) (?:my |the )?(?:last |current |latest )?order(?: status)?|(?:my )?order status|mera order (?:kahan|kaha) hai|\u092e\u0947\u0930\u093e \u0911\u0930\u094d\u0921\u0930 \u0915\u0939\u093e\u0901 \u0939\u0948)(?: #?([a-f0-9]{48}))?$/u;
const CANCEL_PATTERN = /^cancel (?:my |the )?(?:last |current |latest )?order(?: #?([a-f0-9]{48}))?$/;

const RECENT_HISTORY_LIMIT = 5;

function normalizeCommandText(message: string): string {
  return message
    .trim()
    .toLowerCase()
    .replace(/[.!?\u0964]+$/u, '')
    .trim()
    .replace(/^(?:(?:can|could|would) (?:you|i) )?(?:please )?/, '')
    .replace(/,? please$/, '');
}

function formatOrderReceipts(orders: readonly TrackedOrder[]): string {
  if (!orders.length) return 'You have no previous orders.';
  const lines = orders.map(({ cart, status }) => {
    const items = cart.items.map(item => `${item.qty} \u00d7 ${item.name}`).join(', ');
    return `- ${items} \u00b7 \u20b9${cart.total} \u00b7 ${status.replaceAll('_', ' ').toLowerCase()}`;
  });
  return `Your recent orders\n${lines.join('\n')}`;
}

async function resolveTargetOrderId(
  service: OrderingService,
  uid: string,
  explicitId: string | undefined,
): Promise<string | undefined> {
  return explicitId ?? (await service.recentOrders(uid))[0]?.order_id;
}

async function handleRepeatCommand(service: OrderingService, uid: string, text: string): Promise<OrderCommandResult | undefined> {
  if (!REPEAT_PATTERN.test(text)) return undefined;
  return { preview: await service.repeatLast(uid) };
}

async function handleUsualCommand(service: OrderingService, uid: string, text: string): Promise<OrderCommandResult | undefined> {
  const usualMatch = USUAL_ORDER_PATTERN.exec(text);
  if (!usualMatch) return undefined;
  const restaurantQuery = usualMatch[1]?.trim() || undefined;
  const { preview, restaurant_name } = await service.orderUsual(uid, restaurantQuery);
  return { preview, usualRestaurant: restaurant_name };
}

async function handleHistoryCommand(service: OrderingService, uid: string, text: string): Promise<OrderCommandResult | undefined> {
  const isList = LIST_PATTERN.test(text);
  if (!isList && !LAST_PATTERN.test(text)) return undefined;
  const orders = await service.recentOrders(uid, isList ? RECENT_HISTORY_LIMIT : 1);
  return { reply: formatOrderReceipts(orders) };
}

async function handleStatusOrCancelCommand(
  service: OrderingService,
  uid: string,
  text: string,
): Promise<OrderCommandResult | undefined> {
  const statusMatch = STATUS_PATTERN.exec(text);
  const cancelMatch = CANCEL_PATTERN.exec(text);
  if (!statusMatch && !cancelMatch) return undefined;

  const orderId = await resolveTargetOrderId(service, uid, statusMatch?.[1] ?? cancelMatch?.[1]);
  if (!orderId) return { reply: 'You have no previous orders.' };

  if (cancelMatch) {
    await service.cancel(uid, orderId);
    return { reply: 'Your order has been cancelled.', cancelled: true };
  }
  const tracked = await service.track(uid, orderId);
  return { reply: `Order status: ${tracked.status.replaceAll('_', ' ').toLowerCase()}.` };
}

// Handle explicit history requests outside the model. Neither the receipt nor
// its identifiers become part of the model's next turn.
export async function tryHandleOrderCommand(
  service: OrderingService,
  uid: string,
  message: string,
): Promise<OrderCommandResult | undefined> {
  const text = normalizeCommandText(message);
  return (
    (await handleRepeatCommand(service, uid, text)) ??
    (await handleUsualCommand(service, uid, text)) ??
    (await handleHistoryCommand(service, uid, text)) ??
    (await handleStatusOrCancelCommand(service, uid, text))
  );
}
