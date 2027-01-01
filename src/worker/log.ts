import { classifyError, logErrorDetail } from '../errors.js';

/**
 * The Worker's single error sink: classify the failure, log its internal detail
 * and keep the client-facing message for the response. Both the Durable Object
 * and the MCP transport report through here.
 */
export function logWorkerError(context: string, error: unknown): void {
  const { detail } = classifyError(error);
  if (detail !== null) logErrorDetail(context, detail);
}
