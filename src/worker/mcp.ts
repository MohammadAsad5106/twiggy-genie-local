import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { executeLockedTool } from '../app-actions.js';
import { logMcpError, registerGenieTools } from '../mcp-tools.js';
import { jsonResponse, type ResponseHeaders } from './http.js';
import { logWorkerError } from './log.js';
import type { WorkerRuntime } from './runtime.js';

/**
 * Serve one MCP request through a fresh in-memory transport. The server and
 * transport are closed once the response has been handed back.
 */
export async function handleMcpRequest(
  runtime: WorkerRuntime,
  request: Request,
  uid: string,
  corsHeaders: ResponseHeaders,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const mcpServer = new McpServer({ name: 'twiggy-genie', version: '1.0.0' });
  registerGenieTools(
    mcpServer,
    (name, args) => executeLockedTool(runtime, uid, name, args),
    logMcpError,
  );

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  try {
    await mcpServer.connect(transport);
    const response = await transport.handleRequest(request);
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(corsHeaders)) headers.set(key, value);
    waitUntil(
      (async () => {
        await transport.close();
        await mcpServer.close();
      })(),
    );
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    await transport.close();
    await mcpServer.close();
    logWorkerError('mcp', error);
    return jsonResponse({ error: 'MCP error' }, 500, corsHeaders);
  }
}
