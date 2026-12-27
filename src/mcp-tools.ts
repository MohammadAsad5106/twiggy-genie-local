import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { MCP_PLACE_ORDER_DESCRIPTION, MCP_PLACE_ORDER_SCHEMA } from './app-actions.js';
import { classifyError, HttpError, logErrorDetail } from './errors.js';
import { STRICT_YES_PATTERN } from './order-model.js';
import { definitions } from './tools.js';

export type GenieToolExecutor = (name: string, args: Record<string, unknown>) => Promise<unknown>;
export type GenieToolLogger = (detail: string) => void;

/**
 * The one MCP surface tool registration needs. Both runtimes build the same
 * `McpServer` (only the transport differs), so `Pick<McpServer, 'registerTool'>`
 * is the structural minimum and keeps this module runtime-neutral.
 */
export type GenieToolRegistrar = Pick<McpServer, 'registerTool'>;

/** Default tool-error logger: the shared sink, so MCP failures share one format. */
export const logMcpError: GenieToolLogger = detail => logErrorDetail('mcp', detail);

function toolError(
  error: unknown,
  logUnexpected: GenieToolLogger,
): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  const { message, detail } = classifyError(error);
  if (detail !== null) logUnexpected(detail);
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/**
 * The exact-"yes" guard for MCP `place_order`. MCP callers have no chat context,
 * so the customer's verbatim reply is the only confirmation signal.
 */
export function assertPlaceOrderReply(args: Record<string, unknown>): void {
  const userReply = typeof args.user_reply === 'string' ? args.user_reply : '';
  if (!STRICT_YES_PATTERN.test(userReply)) {
    throw new HttpError(400, 'Order not placed: customer reply must be exactly "yes".');
  }
}

/**
 * Register every Genie tool on an MCP server. `place_order` gets the stricter
 * schema and the exact-"yes" customer-reply guard; every tool runs through the
 * caller's locked executor so side effects stay identical across transports.
 */
export function registerGenieTools(
  server: GenieToolRegistrar,
  execute: GenieToolExecutor,
  logUnexpected: GenieToolLogger = logMcpError,
): void {
  for (const [name, def] of Object.entries(definitions)) {
    const isPlaceOrder = name === 'place_order';
    server.registerTool(
      name,
      {
        description: isPlaceOrder ? MCP_PLACE_ORDER_DESCRIPTION : def.description,
        inputSchema: isPlaceOrder ? MCP_PLACE_ORDER_SCHEMA : def.schema,
      },
      async (args: Record<string, unknown>) => {
        try {
          if (isPlaceOrder) assertPlaceOrderReply(args);
          const output = await execute(name, args);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(output) }],
          };
        } catch (error) {
          return toolError(error, logUnexpected);
        }
      },
    );
  }
}
