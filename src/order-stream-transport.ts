/**
 * Transport contract for the order stream. The hub writes SSE chunks through a
 * `StreamSink` it never owns, and schedules work through a minimal timer surface
 * so the same core compiles in Node and in the Workers runtime.
 */

export interface StreamSink {
  write(chunk: string): void;
  close(): void;
  onClose?(callback: () => void): void;
}

export type StreamTimerHandle = ReturnType<typeof setTimeout>;

/** Minimal timer surface so the core compiles in Node and Workers alike. */
export interface StreamTimerAdapter {
  setTimeout(callback: () => void, delayMs: number): StreamTimerHandle;
  clearTimeout(handle: StreamTimerHandle): void;
  setInterval(callback: () => void, intervalMs: number): StreamTimerHandle;
  clearInterval(handle: StreamTimerHandle): void;
}

/** Heartbeat cadence shared by the hub and both transport adapters. */
export const DEFAULT_STREAM_HEARTBEAT_MS = 25_000;

function unrefIfPossible(handle: StreamTimerHandle): void {
  if (typeof handle !== 'object' || handle === null || !('unref' in handle)) return;
  const candidate: unknown = handle;
  (candidate as { unref?: () => void }).unref?.();
}

/**
 * Default adapters keep the server's event loop free (Node timers are unref'd)
 * while remaining harmless in the Workers runtime, whose timers are numeric.
 */
export const defaultStreamTimers: StreamTimerAdapter = {
  setTimeout: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    unrefIfPossible(handle);
    return handle;
  },
  clearTimeout: handle => clearTimeout(handle),
  setInterval: (callback, intervalMs) => {
    const handle = setInterval(callback, intervalMs);
    unrefIfPossible(handle);
    return handle;
  },
  clearInterval: handle => clearInterval(handle),
};
