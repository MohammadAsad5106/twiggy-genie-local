import type { Request, Response } from 'express';
import type { CommerceService } from '../commerce.js';
import type { GroupOrderStore } from '../group/group.js';
import { OrderStreamAdapter } from '../order-stream-core.js';
import { DEFAULT_STREAM_HEARTBEAT_MS, type StreamSink } from '../order-stream-transport.js';

export type { OrderStatusEvent } from '../order-stream-events.js';

/**
 * Express adapter over the shared order-stream hub: it owns the SSE response
 * headers, writes through `res.write` and detaches clients on request/response
 * close. All stream state lives in `OrderStreamHub`.
 */
export class OrderStreamManager extends OrderStreamAdapter {
  constructor(
    service: CommerceService,
    heartbeatMs = DEFAULT_STREAM_HEARTBEAT_MS,
    groups?: GroupOrderStore,
  ) {
    super(service, groups, heartbeatMs);
  }

  async attach(req: Request, res: Response, uid: string, orderIdFilter?: string): Promise<void> {
    const sink: StreamSink = {
      write: chunk => {
        if (!res.writableEnded && !res.destroyed) res.write(chunk);
      },
      close: () => {
        if (!res.writableEnded && !res.destroyed) res.end();
      },
    };

    const detach = await this.hub.attachClient(uid, orderIdFilter, sink, () => {
      // Only now, with the explicit order_id validated, switch the response to SSE.
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    });
    req.on('close', detach);
    res.on('close', detach);
  }
}
