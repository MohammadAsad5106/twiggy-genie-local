import assert from 'node:assert/strict';
import type { OrderStatusEvent } from '../../src/order-stream-core.js';

export type { OrderStatusEvent } from '../../src/order-stream-core.js';

/**
 * Read `order_status` SSE frames from an HTTP response until `stopWhen` is
 * satisfied or the timeout fires. Shared by the Express HTTP stream tests and
 * the group SSE tests; it only depends on the standard `Response` body reader.
 */
export async function collectOrderEvents(
  response: Response,
  stopWhen: (events: OrderStatusEvent[]) => boolean,
  timeoutMs = 3_000,
): Promise<OrderStatusEvent[]> {
  const reader = response.body?.getReader();
  assert.ok(reader, 'Expected readable SSE response body');
  const decoder = new TextDecoder();
  const events: OrderStatusEvent[] = [];
  let buffer = '';

  const timer = setTimeout(() => {
    void reader.cancel();
  }, timeoutMs);

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        const type = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (type === 'order_status' && data) {
          events.push(JSON.parse(data) as OrderStatusEvent);
          if (stopWhen(events)) return events;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
  }
  return events;
}
