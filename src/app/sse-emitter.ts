import type { Emit } from '../agent/stream.js';

/** Write one already-framed SSE chunk to whichever transport owns the connection. */
export type SseWriter = (chunk: string) => unknown;

export type SseEmitterOptions = {
  /** Runs before the first event, so a transport can commit its SSE headers lazily. */
  onFirstEvent?: () => void;
};

/**
 * Build the `Emit` callback every transport hands to the agent: one
 * `event:`/`data:` frame per event, with identical framing on the Express
 * server, the Cloudflare Worker and the order stream.
 */
export function sseEmitter(write: SseWriter, options?: SseEmitterOptions): Emit {
  let started = false;
  return (type, value) => {
    if (!started) {
      options?.onFirstEvent?.();
      started = true;
    }
    return write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
  };
}
