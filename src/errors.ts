import { z } from 'zod';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HttpError';
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map(issue => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
}

export type ClassifiedError = {
  status: number;
  message: string;
  detail: string | null;
};

/**
 * The one console sink for unexpected-error detail. The Node server, the
 * Cloudflare Worker and the MCP surface all report failures through here, so
 * internal error text has a single destination and format.
 */
export function logErrorDetail(context: string, detail: string): string {
  console.error(`[${context}] Unexpected error: ${detail}`);
  return detail;
}

/**
 * Map any thrown value to the client-facing status/message pair shared by the
 * Node and Workers runtimes. Unexpected failures are reduced to a generic
 * message; `detail` carries the internal text so each runtime can log it to its
 * own sink.
 */
export function classifyError(error: unknown): ClassifiedError {
  if (error instanceof HttpError) {
    return { status: error.status, message: error.message, detail: null };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, message: formatZodError(error), detail: null };
  }
  const detail = error instanceof Error ? error.message : String(error);
  return { status: 500, message: 'Internal server error', detail };
}
