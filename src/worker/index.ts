import { DurableObject } from 'cloudflare:workers';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import restaurantsData from '../../data/restaurants.json';
import dishesData from '../../data/dishes.json';
import { chat, DEFAULT_MODEL } from '../agent/agent.js';
import { Conversation } from '../agent/conversation.js';
import { llmConfig, type LlmConfig } from '../agent/llm-config.js';
import { SessionStore } from '../agent/session.js';
import type { Emit } from '../agent/stream.js';
import { buildCatalog, type Dish, type Profile, type Restaurant } from '../catalog.js';
import { CommerceService, isPlaceResult, isPreview } from '../commerce.js';
import type { Database } from '../db.js';
import { seedDemoUsers } from '../demo-users.js';
import { GroupOrders } from '../group/group.js';
import { groupService } from '../group/group-service.js';
import { formatZodError, HttpError, isPlainObject } from '../http/errors.js';
import {
  isAllowedOrigin,
  OrderLockCoordinator,
  parseAllowedOrigins,
  parseRequestHost,
} from '../http/http-guards.js';
import { definitions, runTool } from '../tools.js';
import { createNeonDatabase } from './db.js';
import { WorkerOrderStreamManager } from './order-stream.js';
import { handleWorkerVoice } from './voice.js';

export interface Env {
  ASSETS: Fetcher;
  GENIE_HUB: DurableObjectNamespace<GenieHub>;
  DATABASE_URL?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  NEBIUS_API_KEY?: string;
  NEBIUS_BASE_URL?: string;
  NEBIUS_MODEL?: string;
  SARVAM_API_KEY?: string;
  ALLOWED_ORIGINS?: string;
}

const MAX_CHAT_MESSAGE_LENGTH = 4_000;
const MAX_JSON_BODY_BYTES = 100 * 1024;
const STRICT_YES_PATTERN = /^\s*yes\s*$/i;
const MCP_PLACE_ORDER_SCHEMA = definitions.place_order.schema.extend({
  user_reply: z
    .string()
    .describe('The customer\u2019s verbatim reply after reviewing the preview. Must be exactly "yes".'),
});
const MCP_PLACE_ORDER_DESCRIPTION =
  'Place an order from a valid, unexpired preview_id returned by preview_order. Stop after preview_order, ask the customer to confirm, and only call this tool if their reply is exactly "yes". If over budget, the first approve accepts the budget exception only; obtain a separate "yes" for order approval. Above \u20b92,000 obtain another separate "yes".';

type AuthenticatedUser = { id: string; profile: Profile };

function envAsProcessEnv(env: Env): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: env.DATABASE_URL,
    LLM_API_KEY: env.LLM_API_KEY,
    LLM_BASE_URL: env.LLM_BASE_URL,
    LLM_MODEL: env.LLM_MODEL,
    NEBIUS_API_KEY: env.NEBIUS_API_KEY,
    NEBIUS_BASE_URL: env.NEBIUS_BASE_URL,
    NEBIUS_MODEL: env.NEBIUS_MODEL,
    SARVAM_API_KEY: env.SARVAM_API_KEY,
    ALLOWED_ORIGINS: env.ALLOWED_ORIGINS,
  };
}

function sanitizeWorkerError(error: unknown, context: string): { status: number; message: string } {
  if (error instanceof HttpError) {
    return { status: error.status, message: error.message };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, message: formatZodError(error) };
  }
  const detail = error instanceof Error ? error.message : String(error);
  console.error(`[${context}] Unexpected error: ${detail}`);
  return { status: 500, message: 'Internal server error' };
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

function errorResponse(
  error: unknown,
  context: string,
  extraHeaders: Record<string, string> = {},
): Response {
  const { status, message } = sanitizeWorkerError(error, context);
  return jsonResponse({ error: message }, status, extraHeaders);
}

function requireStringField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new HttpError(400, `Field "${field}" must be a string`);
  }
  return value;
}

async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, 'Request payload is too large');
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, 'Request payload is too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed;
}

function corsHeadersFor(origin: string | null): Record<string, string> {
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Chat-Id, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  };
}

/**
 * Single SQLite-backed Durable Object holding the in-memory session store,
 * order lock coordinator, active SSE order streams, and voice session locks so
 * Cloudflare Workers matches the single-process Node server's consistency
 * guarantees on the Workers Free plan.
 */
export class GenieHub extends DurableObject<Env> {
  private db: Database | null = null;
  private service: CommerceService | null = null;
  private groups: GroupOrders | null = null;
  private readonly sessions = new SessionStore();
  private readonly locks = new OrderLockCoordinator();
  private orderStream: WorkerOrderStreamManager | null = null;
  private conversations: Conversation | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly recording = new Set<string>();
  private readonly speaking = new Set<string>();

  private resolveLlm(): LlmConfig {
    return llmConfig(envAsProcessEnv(this.env));
  }

  private async ensureInitialized(): Promise<{
    db: Database;
    service: CommerceService;
    groups: GroupOrders;
    orderStream: WorkerOrderStreamManager;
    conversations: Conversation;
  }> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        const databaseUrl = this.env.DATABASE_URL?.trim();
        if (!databaseUrl) {
          throw new HttpError(500, 'DATABASE_URL secret is not configured in Cloudflare Workers');
        }
        const catalog = buildCatalog(
          restaurantsData as unknown as Restaurant[],
          dishesData as unknown as Dish[],
        );
        const db = createNeonDatabase(databaseUrl);
        const service = new CommerceService(db, catalog);
        const groups = new GroupOrders(service, db);
        const orderStream = new WorkerOrderStreamManager(service, groups);
        const conversations = new Conversation(
          (svc, uid, msg, emit, runOpts) =>
            chat(svc, uid, msg, emit, {
              sessions: runOpts?.sessions ?? this.sessions,
              signal: runOpts?.signal,
              config: runOpts?.config ?? this.resolveLlm(),
            }),
          this.sessions,
        );

        await service.init();
        await groups.init();
        await seedDemoUsers(service, db);

        this.db = db;
        this.service = service;
        this.groups = groups;
        this.orderStream = orderStream;
        this.conversations = conversations;
      })().catch(error => {
        this.initPromise = null;
        throw error;
      });
    }
    await this.initPromise;
    return {
      db: this.db!,
      service: this.service!,
      groups: this.groups!,
      orderStream: this.orderStream!,
      conversations: this.conversations!,
    };
  }

  private async orderingServiceFor(uid: string) {
    const { service, groups } = await this.ensureInitialized();
    return groupService(service, groups, uid, hostUid => {
      this.sessions.clearPendingPreview(hostUid);
    });
  }

  private async completeHostGroupOrder(hostUid: string, orderId: string): Promise<void> {
    const { groups, orderStream } = await this.ensureInitialized();
    const completion = await groups.completeWithOrder(hostUid, orderId);
    if (completion.participant_ids.length > 0 && completion.group_code) {
      await orderStream.notifyParticipants(
        hostUid,
        orderId,
        completion.participant_ids,
        completion.group_code,
      );
    }
  }

  private async applyToolSideEffects(
    uid: string,
    name: string,
    input: Record<string, unknown>,
    result: unknown,
  ): Promise<void> {
    const { groups, conversations } = await this.ensureInitialized();
    if (name === 'preview_order' && isPreview(result)) {
      conversations.notePreview(uid, result);
      return;
    }
    if (name === 'add_to_cart') {
      const owner = (await groups.activeOwner(uid)) ?? uid;
      conversations.clearPendingPreview(owner);
      return;
    }
    if (name === 'cancel_order') {
      this.sessions.clearSession(uid);
      return;
    }
    if (name === 'place_order' && isPlaceResult(result)) {
      conversations.syncPendingAfterPlace(uid, String(input.preview_id ?? ''), result);
      if (result.outcome === 'placed') await this.completeHostGroupOrder(uid, result.order_id);
    }
  }

  private async executeLockedTool(
    uid: string,
    toolName: string,
    input: Record<string, unknown>,
  ): Promise<unknown> {
    const { groups } = await this.ensureInitialized();
    const owner = await groups.activeOwner(uid);
    return this.locks.withLock(uid, owner, async () => {
      const activeService = await this.orderingServiceFor(uid);
      const output = await runTool(activeService, uid, toolName, input);
      await this.applyToolSideEffects(uid, toolName, input, output);
      return output;
    });
  }

  private async authenticate(request: Request): Promise<AuthenticatedUser> {
    const match = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '');
    if (!match) {
      throw new HttpError(401, 'Authentication required');
    }
    const { service } = await this.ensureInitialized();
    return service.authenticateToken(match[1]);
  }

  private async handleChat(
    request: Request,
    uid: string,
    body: Record<string, unknown>,
    corsHeaders: Record<string, string>,
  ): Promise<Response> {
    if (
      typeof body.message !== 'string' ||
      !body.message.trim() ||
      body.message.length > MAX_CHAT_MESSAGE_LENGTH
    ) {
      return jsonResponse({ error: 'Invalid message' }, 400, corsHeaders);
    }
    const message = body.message;
    const { groups, conversations } = await this.ensureInitialized();
    const groupOwner = await groups.activeOwner(uid);
    this.locks.assertIdle(uid, groupOwner);

    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();
    const emit: Emit = (type, value) => {
      writer.write(encoder.encode(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`)).catch(() => {
        // Client disconnected.
      });
    };

    const run = (async () => {
      try {
        await this.locks.withLock(uid, groupOwner, async () => {
          try {
            const activeService = await this.orderingServiceFor(uid);
            const outcome = await conversations.turn(
              activeService,
              uid,
              message,
              emit,
              request.signal,
            );
            if (outcome.placedOrder && outcome.orderId) {
              await this.completeHostGroupOrder(uid, outcome.orderId);
            } else if (outcome.placedOrder) {
              await groups.revoke(uid);
            }
          } catch (error) {
            if (!request.signal.aborted) {
              emit('error', sanitizeWorkerError(error, 'chat').message);
            }
          } finally {
            if (!request.signal.aborted) emit('done', {});
          }
        });
      } catch (error) {
        if (!request.signal.aborted) {
          emit('error', sanitizeWorkerError(error, 'chat').message);
          emit('done', {});
        }
      } finally {
        writer.close().catch(() => {
          // Stream already closed.
        });
      }
    })();

    this.ctx.waitUntil(run);

    return new Response(readable, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      },
    });
  }

  private async handleMcp(
    request: Request,
    uid: string,
    corsHeaders: Record<string, string>,
  ): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: corsHeaders });
    }
    const mcpServer = new McpServer({ name: 'twiggy-genie', version: '1.0.0' });
    for (const [name, def] of Object.entries(definitions)) {
      const isPlaceOrder = name === 'place_order';
      mcpServer.registerTool(
        name,
        {
          description: isPlaceOrder ? MCP_PLACE_ORDER_DESCRIPTION : def.description,
          inputSchema: isPlaceOrder ? MCP_PLACE_ORDER_SCHEMA : def.schema,
        },
        async (args: Record<string, unknown>) => {
          try {
            if (isPlaceOrder) {
              const userReply = typeof args.user_reply === 'string' ? args.user_reply : '';
              if (!STRICT_YES_PATTERN.test(userReply)) {
                throw new HttpError(400, 'Order not placed: customer reply must be exactly "yes".');
              }
            }
            const output = await this.executeLockedTool(uid, name, args);
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(output) }],
            };
          } catch (error) {
            return {
              isError: true,
              content: [{ type: 'text' as const, text: sanitizeWorkerError(error, 'mcp').message }],
            };
          }
        },
      );
    }

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    try {
      await mcpServer.connect(transport);
      const response = await transport.handleRequest(request);
      const headers = new Headers(response.headers);
      for (const [k, v] of Object.entries(corsHeaders)) headers.set(k, v);
      this.ctx.waitUntil(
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
      const detail = error instanceof Error ? error.message : String(error);
      console.error(`[mcp] Transport error: ${detail}`);
      return jsonResponse({ error: 'MCP error' }, 500, corsHeaders);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();
    const hostHeader = request.headers.get('host') ?? url.host;
    const originHeader = request.headers.get('origin') ?? undefined;
    const allowedOrigins = parseAllowedOrigins(this.env.ALLOWED_ORIGINS);
    const checkOrigin = (origin?: string) =>
      isAllowedOrigin(hostHeader, origin, { allowedOrigins, localOnly: false });

    if (!parseRequestHost(hostHeader)) {
      return new Response('Invalid host', { status: 403 });
    }
    if (originHeader && !checkOrigin(originHeader)) {
      return new Response('Invalid origin', { status: 403 });
    }
    const corsHeaders = corsHeadersFor(originHeader ?? null);
    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // Voice WebSocket upgrades
    if (
      request.headers.get('upgrade')?.toLowerCase() === 'websocket' &&
      (pathname === '/api/voice/realtime' || pathname === '/api/voice/tts')
    ) {
      if (!originHeader || !checkOrigin(originHeader)) {
        return new Response('Invalid origin', { status: 403 });
      }
      return handleWorkerVoice(
        pathname,
        {
          sarvamApiKey: this.env.SARVAM_API_KEY?.trim() || undefined,
          userForToken: async token => {
            const { service } = await this.ensureInitialized();
            return (await service.authenticateToken(token)).id;
          },
        },
        this.recording,
        this.speaking,
      );
    }

    try {
      // Public routes
      if (pathname === '/api/health' && method === 'GET') {
        const { db } = await this.ensureInitialized();
        await db.query('SELECT 1');
        const { key, model, base, custom } = this.resolveLlm();
        return jsonResponse(
          {
            ok: true,
            database: 'postgres',
            provider: custom ? 'openai-compatible' : 'nebius',
            model: model || (custom ? null : DEFAULT_MODEL),
            model_configured: Boolean(key) && (!custom || Boolean(model && base)),
          },
          200,
          corsHeaders,
        );
      }

      if (pathname === '/api/register' && method === 'POST') {
        const body = await readJsonObject(request);
        const email = requireStringField(body, 'email');
        const password = requireStringField(body, 'password');
        const { service } = await this.ensureInitialized();
        const { token, profile } = await service.register(email, password, body.profile);
        return jsonResponse({ token, profile }, 200, corsHeaders);
      }

      if (pathname === '/api/login' && method === 'POST') {
        const body = await readJsonObject(request);
        const email = requireStringField(body, 'email');
        const password = requireStringField(body, 'password');
        const { service } = await this.ensureInitialized();
        const { id, token, profile } = await service.login(email, password);
        this.sessions.clearSession(id);
        return jsonResponse({ token, profile }, 200, corsHeaders);
      }

      if (pathname === '/api/eval/token' && method === 'POST') {
        const body = await readJsonObject(request);
        const { service } = await this.ensureInitialized();
        const { token, profile } = await service.createEvalToken(body);
        return jsonResponse({ token, profile }, 200, corsHeaders);
      }

      // All remaining /api/* and /mcp routes require Bearer auth
      if (!pathname.startsWith('/api/') && pathname !== '/mcp') {
        return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
      }

      const user = await this.authenticate(request);
      const uid = user.id;

      if (pathname === '/mcp') {
        return await this.handleMcp(request, uid, corsHeaders);
      }

      const { service, groups, orderStream } = await this.ensureInitialized();

      // Group routes
      if (pathname === '/api/group/create' && method === 'POST') {
        await readJsonObject(request);
        if (await groups.membership(uid)) {
          throw new HttpError(400, 'Leave your current group before creating a group.');
        }
        this.locks.assertIdle(uid, uid);
        return jsonResponse(await groups.create(uid), 200, corsHeaders);
      }

      if (pathname === '/api/group/revoke' && method === 'POST') {
        await readJsonObject(request);
        if (await groups.membership(uid)) {
          throw new HttpError(403, 'Only the host can disable a shared group link.');
        }
        this.locks.assertIdle(uid, uid);
        return jsonResponse(await groups.revoke(uid), 200, corsHeaders);
      }

      if (pathname === '/api/group/join' && method === 'POST') {
        const body = await readJsonObject(request);
        const token = requireStringField(body, 'token');
        if (body.switch_host !== undefined && typeof body.switch_host !== 'boolean') {
          throw new HttpError(400, 'Field "switch_host" must be a boolean');
        }
        const oldOwner = await groups.activeOwner(uid);
        const targetOwner = await groups.requireGroupOwner(token);
        this.locks.assertIdle(uid, oldOwner, targetOwner);
        const result = await groups.join(token, uid, body.switch_host === true);
        if (result.role === 'participant') this.sessions.clearSession(uid);
        return jsonResponse(result, 200, corsHeaders);
      }

      if (pathname === '/api/group/leave' && method === 'POST') {
        await readJsonObject(request);
        this.locks.assertIdle(uid, await groups.activeOwner(uid));
        await groups.leave(uid);
        this.sessions.clearSession(uid);
        return jsonResponse({ ok: true }, 200, corsHeaders);
      }

      if (pathname === '/api/group/approve-budget' && method === 'POST') {
        await readJsonObject(request);
        const member = await groups.membership(uid);
        if (!member) {
          throw new HttpError(400, 'You are not in an active shared order.');
        }
        const result = await this.locks.withLock(uid, member.owner, async () =>
          groups.approveParticipantBudget(uid),
        );
        return jsonResponse(result, 200, corsHeaders);
      }

      // Ordering routes
      if (pathname === '/api/chat/reset' && method === 'POST') {
        await readJsonObject(request);
        this.locks.assertIdle(uid, await groups.activeOwner(uid));
        await service.invalidatePreviews(uid);
        this.sessions.clearSession(uid);
        return jsonResponse({ ok: true }, 200, corsHeaders);
      }

      if (
        pathname === '/api/chat' ||
        pathname.startsWith('/api/tools/') ||
        pathname === '/api/reject-preview'
      ) {
        const owner = await groups.activeOwner(uid);
        if (this.locks.isBusy(uid, owner)) {
          return jsonResponse(
            { error: 'A response is already in progress for this order' },
            409,
            corsHeaders,
          );
        }
        const pageHeader = request.headers.get('x-chat-id');
        this.sessions.touchSession(uid, pageHeader ? pageHeader : undefined);
      }

      if (pathname === '/api/profile' && method === 'GET') {
        return jsonResponse(user.profile, 200, corsHeaders);
      }

      if (pathname === '/api/profile' && method === 'PUT') {
        const body = await readJsonObject(request);
        this.locks.assertIdle(uid, await groups.activeOwner(uid));
        const updated = await service.setProfile(uid, body);
        this.sessions.clearPendingPreview(uid);
        return jsonResponse(updated, 200, corsHeaders);
      }

      if (pathname === '/api/preferences' && method === 'GET') {
        const restaurant = url.searchParams.get('restaurant') ?? undefined;
        return jsonResponse(await service.orderPreferences(uid, restaurant), 200, corsHeaders);
      }

      if (pathname === '/api/orders/stream' && method === 'GET') {
        const rawOrderId = url.searchParams.get('order_id');
        const orderId = rawOrderId && rawOrderId.trim() ? rawOrderId.trim() : undefined;
        return await orderStream.attach(uid, orderId, request.signal, corsHeaders);
      }

      if (pathname === '/api/cart' && method === 'GET') {
        const member = await groups.membership(uid);
        const owner = await groups.activeOwner(uid);
        const activeService = await this.orderingServiceFor(uid);
        const shared_role = member ? 'participant' : owner ? 'host' : null;
        const [cart, group_code, budget_approval, pending_budget_approvals, shared_order] =
          await Promise.all([
            activeService.cart(uid),
            member
              ? Promise.resolve(member.code)
              : owner
                ? groups.groupCode(owner)
                : Promise.resolve(null),
            member ? groups.budgetApprovalForParticipant(uid) : Promise.resolve(null),
            shared_role === 'host' ? groups.pendingBudgetApprovals(uid) : Promise.resolve([]),
            !shared_role ? groups.latestPlacedOrderForParticipant(uid) : Promise.resolve(null),
          ]);
        return jsonResponse(
          {
            ...cart,
            shared_role,
            group_code,
            budget_approval,
            pending_budget_approvals,
            shared_order,
          },
          200,
          corsHeaders,
        );
      }

      if (pathname === '/api/reject-preview' && method === 'POST') {
        const body = await readJsonObject(request);
        const previewId = requireStringField(body, 'preview_id');
        const owner = await groups.activeOwner(uid);
        const result = await this.locks.withLock(uid, owner, async () => {
          const activeService = await this.orderingServiceFor(uid);
          const rejected = await activeService.reject(uid, previewId);
          this.sessions.clearSession(uid);
          return rejected;
        });
        return jsonResponse(result, 200, corsHeaders);
      }

      if (pathname.startsWith('/api/tools/') && method === 'POST') {
        const toolName = decodeURIComponent(pathname.slice('/api/tools/'.length));
        const body = await readJsonObject(request);
        const output = await this.executeLockedTool(uid, toolName, body);
        return jsonResponse(output, 200, corsHeaders);
      }

      if (pathname === '/api/chat' && method === 'POST') {
        const body = await readJsonObject(request);
        return await this.handleChat(request, uid, body, corsHeaders);
      }

      return jsonResponse({ error: 'Not found' }, 404, corsHeaders);
    } catch (error) {
      return errorResponse(error, 'worker', corsHeaders);
    }
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
      const id = env.GENIE_HUB.idFromName('global');
      const stub = env.GENIE_HUB.get(id);
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
