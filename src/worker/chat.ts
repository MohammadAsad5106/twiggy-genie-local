import type { Emit } from '../agent/stream.js';
import { describeError, runChatTurn } from '../app-actions.js';
import { sseEmitter } from '../app/sse-emitter.js';
import type { ResponseHeaders } from './http.js';
import type { WorkerRuntime } from './runtime.js';

export type ChatStreamOptions = {
  runtime: WorkerRuntime;
  uid: string;
  message: string;
  signal: AbortSignal;
  corsHeaders: ResponseHeaders;
  /** Keeps the turn alive after the response headers have gone out. */
  waitUntil(promise: Promise<unknown>): void;
};

type StreamWriter = WritableStreamDefaultWriter<Uint8Array>;

/** Write SSE frames into the response stream; a failed write means the client left. */
function chatEmitter(writer: StreamWriter): Emit {
  const encoder = new TextEncoder();
  return sseEmitter(chunk => {
    writer.write(encoder.encode(chunk)).catch(() => {
      // Client disconnected.
    });
  });
}

async function runChatStream(options: ChatStreamOptions, emit: Emit, writer: StreamWriter): Promise<void> {
  try {
    await runChatTurn(options.runtime, options.uid, options.message, emit, options.signal);
  } catch (error) {
    // Lock contention surfaces before the turn streams, so answer in-band.
    if (!options.signal.aborted) {
      emit('error', describeError(error, 'chat'));
      emit('done', {});
    }
  } finally {
    writer.close().catch(() => {
      // Stream already closed.
    });
  }
}

/** Stream one chat turn as SSE frames over a `TransformStream`. */
export function streamChatResponse(options: ChatStreamOptions): Response {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  options.waitUntil(runChatStream(options, chatEmitter(writer), writer));

  return new Response(readable, {
    status: 200,
    headers: {
      ...options.corsHeaders,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
    },
  });
}
