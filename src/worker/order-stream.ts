import type { CommerceService } from '../commerce.js';
import type { GroupOrderStore } from '../group/group.js';
import { OrderStreamAdapter } from '../order-stream-core.js';
import { DEFAULT_STREAM_HEARTBEAT_MS, type StreamSink } from '../order-stream-transport.js';

/**
 * Cloudflare Workers adapter over the shared order-stream hub: it exposes the
 * stream as a `Response` backed by a `TransformStream` and detaches the client
 * when the request's abort signal fires. All stream state lives in
 * `OrderStreamHub`.
 */
export class WorkerOrderStreamManager extends OrderStreamAdapter {
  constructor(
    service: CommerceService,
    groups?: GroupOrderStore,
    heartbeatMs = DEFAULT_STREAM_HEARTBEAT_MS,
  ) {
    super(service, groups, heartbeatMs);
  }

  async attach(
    uid: string,
    orderIdFilter: string | undefined,
    signal: AbortSignal,
    corsHeaders: Record<string, string>,
  ): Promise<Response> {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    let detach: (() => void) | undefined;
    const sink: StreamSink = {
      write: chunk => {
        writer.write(encoder.encode(chunk)).catch(() => detach?.());
      },
      close: () => {
        writer.close().catch(() => {
          // Stream may already be closed by the client.
        });
      },
      onClose: callback => {
        if (signal.aborted) {
          callback();
        } else {
          signal.addEventListener('abort', callback, { once: true });
        }
      },
    };

    detach = await this.hub.attachClient(uid, orderIdFilter, sink);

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
}
