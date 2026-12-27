import type { OrderStatus } from '../../src/catalog.js';
import type {
  OrderStatusEvent,
  StreamSink,
  StreamTimerAdapter,
  StreamTimerHandle,
} from '../../src/order-stream-core.js';

/**
 * Timer and sink doubles for the order-stream hub tests: they let a test drive
 * stage refreshes deterministically and inspect the SSE chunks a client got.
 */

export class FakeTimers implements StreamTimerAdapter {
  private nextId = 1;
  private readonly timeouts = new Map<number, () => void>();
  private readonly intervals = new Map<number, () => void>();
  readonly clearedTimeouts: number[] = [];

  setTimeout(callback: () => void, _delayMs: number): StreamTimerHandle {
    const id = this.nextId++;
    this.timeouts.set(id, callback);
    return asHandle(id);
  }

  clearTimeout(handle: StreamTimerHandle): void {
    const id = asId(handle);
    this.timeouts.delete(id);
    this.clearedTimeouts.push(id);
  }

  setInterval(callback: () => void, _intervalMs: number): StreamTimerHandle {
    const id = this.nextId++;
    this.intervals.set(id, callback);
    return asHandle(id);
  }

  clearInterval(handle: StreamTimerHandle): void {
    this.intervals.delete(asId(handle));
  }

  pendingTimeouts(): number {
    return this.timeouts.size;
  }

  /** Runs the oldest pending timeout, if any. */
  runNext(): boolean {
    const next = this.timeouts.entries().next();
    if (next.done) return false;
    const [id, callback] = next.value;
    this.timeouts.delete(id);
    callback();
    return true;
  }
}

function asHandle(id: number): StreamTimerHandle {
  return id as unknown as StreamTimerHandle;
}

function asId(handle: StreamTimerHandle): number {
  return handle as unknown as number;
}

export class FakeSink implements StreamSink {
  readonly chunks: string[] = [];
  closed = false;
  private readonly closeCallbacks: Array<() => void> = [];

  write(chunk: string): void {
    this.chunks.push(chunk);
  }

  close(): void {
    this.closed = true;
  }

  onClose(callback: () => void): void {
    this.closeCallbacks.push(callback);
  }

  simulateTransportClose(): void {
    for (const callback of this.closeCallbacks) callback();
  }

  events(): OrderStatusEvent[] {
    const events: OrderStatusEvent[] = [];
    for (const chunk of this.chunks) {
      const data = /^event: order_status\ndata: (.+)\n\n$/.exec(chunk)?.[1];
      if (data) events.push(JSON.parse(data) as OrderStatusEvent);
    }
    return events;
  }
}

export async function flushAsync(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

export function statusesOf(sink: FakeSink): OrderStatus[] {
  return sink.events().map(event => event.status);
}
