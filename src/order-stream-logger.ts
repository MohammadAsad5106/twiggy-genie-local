/**
 * The single logging seam for the order-stream hub and its adapters. Failed
 * subscription work must never take the server down, so it is reported here
 * instead of being swallowed silently or logged ad hoc from each call site.
 */
export function logOrderStreamError(context: string, error: unknown): void {
  console.error(`[order-stream] ${context}:`, error);
}
