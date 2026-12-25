import { createHash, randomUUID } from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chat, DEFAULT_MODEL } from '../agent/agent.js';
import { Conversation, type AgentRunner } from '../agent/conversation.js';
import { llmConfig, type LlmConfig } from '../agent/llm-config.js';
import { SessionStore } from '../agent/session.js';
import type { Emit } from '../agent/stream.js';
import type { Catalog, Profile } from '../catalog.js';
import { CommerceService, isPlaceResult, isPreview } from '../commerce.js';
import { createDatabase, type Database } from '../db.js';
import { seedDemoUsers } from '../demo-users.js';
import { GroupOrders } from '../group/group.js';
import { groupService } from '../group/group-service.js';
import { isMainModule } from '../main-module.js';
import { definitions, outputSchemas, runTool, type ToolName } from '../tools.js';
import { createSarvam, type Sarvam } from '../voice/sarvam.js';
import { installVoice } from '../voice/voice.js';
import { OrderStreamManager } from './order-stream.js';
import { createRateLimiter } from './rate-limit.js';
import {
  HttpError,
  isAllowedOrigin,
  isPlainObject,
  jsonBodyErrorMiddleware,
  OrderLockCoordinator,
  parseAllowedOrigins,
  parseLoopbackHost,
  parseRequestHost,
  sanitizeClientError,
  sendRouteError,
} from './http-guards.js';

const DEFAULT_PORT = 3_000;
const DEFAULT_HOST = '0.0.0.0';
const MAX_CHAT_MESSAGE_LENGTH = 4_000;
const PACKAGE_ROOT_ENV = fileURLToPath(new URL('../../.env', import.meta.url));
const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));

type AuthenticatedUser = { id: string; profile: Profile };

export type AppOptions = {
  databaseUrl?: string;
  db?: Database;
  catalog?: Catalog;
  orderStageStepMs?: number;
  port?: number;
  localOnly?: boolean;
  allowedOrigins?: string[];
  sarvam?: Sarvam | null;
  runAgent?: AgentRunner;
  llm?: () => LlmConfig;
};

export type GenieApp = {
  app: express.Express;
  server: Server;
  db: Database;
  service: CommerceService;
  groups: GroupOrders;
  sessions: SessionStore;
  init: () => Promise<void>;
  close: () => Promise<void>;
};

type AppContext = {
  db: Database;
  service: CommerceService;
  groups: GroupOrders;
  sessions: SessionStore;
  conversations: Conversation;
  locks: OrderLockCoordinator;
  orderStream: OrderStreamManager;
  resolveLlm: () => LlmConfig;
};

function currentUser(res: Response): AuthenticatedUser {
  return res.locals.user as AuthenticatedUser;
}

function requireStringField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new HttpError(400, `Field "${field}" must be a string`);
  }
  return value;
}

const wrap =
  (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (error) {
      sendRouteError(res, error);
    }
  };

async function completeHostGroupOrder(ctx: AppContext, hostUid: string, orderId: string): Promise<void> {
  const completion = await ctx.groups.completeWithOrder(hostUid, orderId);
  if (completion.participant_ids.length > 0 && completion.group_code) {
    await ctx.orderStream.notifyParticipants(
      hostUid,
      orderId,
      completion.participant_ids,
      completion.group_code,
    );
  }
}

async function applyToolSideEffects(
  ctx: AppContext,
  uid: string,
  name: string,
  input: Record<string, unknown>,
  result: unknown,
): Promise<void> {
  if (name === 'preview_order' && isPreview(result)) {
    ctx.conversations.notePreview(uid, result);
    return;
  }
  if (name === 'add_to_cart') {
    const owner = (await ctx.groups.activeOwner(uid)) ?? uid;
    ctx.conversations.clearPendingPreview(owner);
    return;
  }
  if (name === 'cancel_order') {
    ctx.sessions.clearSession(uid);
    return;
  }
  if (name === 'place_order' && isPlaceResult(result)) {
    ctx.conversations.syncPendingAfterPlace(uid, String(input.preview_id ?? ''), result);
    if (result.outcome === 'placed') await completeHostGroupOrder(ctx, uid, result.order_id);
  }
}

async function orderingServiceFor(ctx: AppContext, uid: string) {
  return groupService(ctx.service, ctx.groups, uid, hostUid => {
    ctx.sessions.clearPendingPreview(hostUid);
  });
}

async function executeLockedTool(
  ctx: AppContext,
  uid: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const owner = await ctx.groups.activeOwner(uid);
  return ctx.locks.withLock(uid, owner, async () => {
    const activeService = await orderingServiceFor(ctx, uid);
    const output = await runTool(activeService, uid, toolName, input);
    await applyToolSideEffects(ctx, uid, toolName, input, output);
    return output;
  });
}

function registerPublicRoutes(app: express.Express, ctx: AppContext): void {
  app.get(
    '/api/health',
    wrap(async (_req, res) => {
      await ctx.db.query('SELECT 1');
      const { key, model, base, custom } = ctx.resolveLlm();
      res.json({
        ok: true,
        database: 'postgres',
        provider: custom ? 'openai-compatible' : 'nebius',
        model: model || (custom ? null : DEFAULT_MODEL),
        model_configured: Boolean(key) && (!custom || Boolean(model && base)),
      });
    }),
  );

  app.post(
    '/api/register',
    wrap(async (req, res) => {
      const body = req.body as Record<string, unknown>;
      const email = requireStringField(body, 'email');
      const password = requireStringField(body, 'password');
      const { token, profile } = await ctx.service.register(email, password, body.profile);
      res.json({ token, profile });
    }),
  );

  app.post(
    '/api/login',
    wrap(async (req, res) => {
      const body = req.body as Record<string, unknown>;
      const email = requireStringField(body, 'email');
      const password = requireStringField(body, 'password');
      const { id, token, profile } = await ctx.service.login(email, password);
      ctx.sessions.clearSession(id);
      res.json({ token, profile });
    }),
  );
}

function registerGroupRoutes(api: Router, ctx: AppContext): void {
  api.post(
    '/group/create',
    wrap(async (_req, res) => {
      const uid = currentUser(res).id;
      if (await ctx.groups.membership(uid)) {
        throw new HttpError(400, 'Leave your current group before creating a group.');
      }
      ctx.locks.assertIdle(uid, uid);
      res.json(await ctx.groups.create(uid));
    }),
  );

  api.post(
    '/group/revoke',
    wrap(async (_req, res) => {
      const uid = currentUser(res).id;
      if (await ctx.groups.membership(uid)) {
        throw new HttpError(403, 'Only the host can disable a shared group link.');
      }
      ctx.locks.assertIdle(uid, uid);
      res.json(await ctx.groups.revoke(uid));
    }),
  );

  api.post(
    '/group/join',
    wrap(async (req, res) => {
      const body = req.body as Record<string, unknown>;
      const token = requireStringField(body, 'token');
      if (body.switch_host !== undefined && typeof body.switch_host !== 'boolean') {
        throw new HttpError(400, 'Field "switch_host" must be a boolean');
      }
      const uid = currentUser(res).id;
      const oldOwner = await ctx.groups.activeOwner(uid);
      const targetOwner = await ctx.groups.requireGroupOwner(token);
      ctx.locks.assertIdle(uid, oldOwner, targetOwner);
      const result = await ctx.groups.join(token, uid, body.switch_host === true);
      if (result.role === 'participant') ctx.sessions.clearSession(uid);
      res.json(result);
    }),
  );

  api.post(
    '/group/leave',
    wrap(async (_req, res) => {
      const uid = currentUser(res).id;
      ctx.locks.assertIdle(uid, await ctx.groups.activeOwner(uid));
      await ctx.groups.leave(uid);
      ctx.sessions.clearSession(uid);
      res.json({ ok: true });
    }),
  );

  api.post(
    '/group/approve-budget',
    wrap(async (_req, res) => {
      const uid = currentUser(res).id;
      const member = await ctx.groups.membership(uid);
      if (!member) {
        throw new HttpError(400, 'You are not in an active shared order.');
      }
      const result = await ctx.locks.withLock(uid, member.owner, async () =>
        ctx.groups.approveParticipantBudget(uid),
      );
      res.json(result);
    }),
  );
}

function registerOrderingRoutes(api: Router, ctx: AppContext): void {
  api.post(
    '/chat/reset',
    wrap(async (_req, res) => {
      const uid = currentUser(res).id;
      ctx.locks.assertIdle(uid, await ctx.groups.activeOwner(uid));
      await ctx.service.invalidatePreviews(uid);
      ctx.sessions.clearSession(uid);
      res.json({ ok: true });
    }),
  );

  api.use(['/chat', '/tools', '/reject-preview'], async (req, res, next) => {
    try {
      const uid = currentUser(res).id;
      const owner = await ctx.groups.activeOwner(uid);
      if (ctx.locks.isBusy(uid, owner)) {
        res.status(409).json({ error: 'A response is already in progress for this order' });
        return;
      }
      const pageHeader = req.get('X-Chat-Id');
      await ctx.sessions.hydrate(uid);
      ctx.sessions.touchSession(uid, pageHeader ? pageHeader : undefined);
      next();
    } catch (error) {
      sendRouteError(res, error, 'ordering');
    }
  });

  api.get('/profile', wrap((_req, res) => res.json(currentUser(res).profile)));

  api.get(
    '/keys',
    wrap(async (_req, res) => {
      res.json({ keys: await ctx.service.listApiKeys(currentUser(res).id) });
    }),
  );

  api.post(
    '/keys',
    wrap(async (req, res) => {
      const name = requireStringField(req.body as Record<string, unknown>, 'name');
      res.status(201).json(await ctx.service.createApiKey(currentUser(res).id, name));
    }),
  );

  api.delete(
    '/keys/:id',
    wrap(async (req, res) => {
      res.json(await ctx.service.revokeApiKey(currentUser(res).id, String(req.params.id)));
    }),
  );

  api.get(
    '/preferences',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      const restaurant = typeof req.query.restaurant === 'string' ? req.query.restaurant : undefined;
      res.json(await ctx.service.orderPreferences(uid, restaurant));
    }),
  );

  api.get(
    '/orders/stream',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      const orderId = typeof req.query.order_id === 'string' && req.query.order_id.trim()
        ? req.query.order_id.trim()
        : undefined;
      await ctx.orderStream.attach(req, res, uid, orderId);
    }),
  );

  api.post(
    '/orders/:id/advance',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      const snapshot = await ctx.service.advanceOrder(uid, String(req.params.id));
      res.json(snapshot);
    }),
  );

  api.put(
    '/profile',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      ctx.locks.assertIdle(uid, await ctx.groups.activeOwner(uid));
      const updated = await ctx.service.setProfile(uid, req.body);
      ctx.conversations.clearPendingPreview(uid);
      res.json(updated);
    }),
  );

  api.get(
    '/cart',
    wrap(async (_req, res) => {
      const uid = currentUser(res).id;
      const member = await ctx.groups.membership(uid);
      const owner = await ctx.groups.activeOwner(uid);
      const activeService = await orderingServiceFor(ctx, uid);
      const shared_role = member ? 'participant' : owner ? 'host' : null;
      const [cart, group_code, budget_approval, pending_budget_approvals, shared_order, split_bill] =
        await Promise.all([
          activeService.cart(uid),
          member ? Promise.resolve(member.code) : owner ? ctx.groups.groupCode(owner) : Promise.resolve(null),
          member ? ctx.groups.budgetApprovalForParticipant(uid) : Promise.resolve(null),
          shared_role === 'host' ? ctx.groups.pendingBudgetApprovals(uid) : Promise.resolve([]),
          !shared_role ? ctx.groups.latestPlacedOrderForParticipant(uid) : Promise.resolve(null),
          Promise.resolve([]),
        ]);
      const computedSplit =
        shared_role && owner ? await ctx.groups.splitBill(owner, uid, cart) : split_bill;
      res.json({
        ...cart,
        shared_role,
        group_code,
        budget_approval,
        pending_budget_approvals,
        shared_order,
        split_bill: computedSplit,
      });
    }),
  );

  api.post(
    '/reject-preview',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      const previewId = requireStringField(req.body as Record<string, unknown>, 'preview_id');
      const owner = await ctx.groups.activeOwner(uid);
      const result = await ctx.locks.withLock(uid, owner, async () => {
        const activeService = await orderingServiceFor(ctx, uid);
        const rejected = await activeService.reject(uid, previewId);
        ctx.sessions.clearSession(uid);
        return rejected;
      });
      res.json(result);
    }),
  );

  api.post(
    '/tools/:name',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      const output = await executeLockedTool(ctx, uid, String(req.params.name), req.body as Record<string, unknown>);
      res.json(output);
    }),
  );

  api.post('/chat', (req, res) => {
    void handleChatRoute(req, res, ctx);
  });
}

async function handleChatRoute(req: Request, res: Response, ctx: AppContext): Promise<void> {
  const uid = currentUser(res).id;
  const body = req.body as Record<string, unknown>;
  if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > MAX_CHAT_MESSAGE_LENGTH) {
    res.status(400).json({ error: 'Invalid message' });
    return;
  }
  const message = body.message;
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });

  try {
    const groupOwner = await ctx.groups.activeOwner(uid);
    await ctx.locks.withLock(uid, groupOwner, async () => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      const emit: Emit = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
      try {
        const activeService = await orderingServiceFor(ctx, uid);
        const outcome = await ctx.conversations.turn(activeService, uid, message, emit, abort.signal);
        if (outcome.placedOrder && outcome.orderId) {
          await completeHostGroupOrder(ctx, uid, outcome.orderId);
        } else if (outcome.placedOrder) {
          await ctx.groups.revoke(uid);
        }
        await ctx.sessions.persist(uid);
      } catch (error) {
        if (!abort.signal.aborted) {
          emit('error', sanitizeClientError(error, 'chat').message);
        }
      } finally {
        if (!abort.signal.aborted) {
          emit('done', {});
          res.end();
        }
      }
    });
  } catch (error) {
    sendRouteError(res, error, 'chat');
  }
}

function registerMcpRoutes(app: express.Express, auth: express.RequestHandler, ctx: AppContext): void {
  app.post('/mcp', auth, async (req, res) => {
    const mcpServer = new McpServer({ name: 'twiggy-genie', version: '1.0.0' });
    const uid = currentUser(res).id;
    for (const [name, def] of Object.entries(definitions)) {
      const outputSchema = outputSchemas[name as ToolName];
      mcpServer.registerTool(
        name,
        { description: def.description, inputSchema: def.schema, outputSchema },
        async (args: Record<string, unknown>) => {
          try {
            const output = await executeLockedTool(ctx, uid, name, args);
            const structuredContent = Array.isArray(output) ? { results: output } : output;
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(output) }],
              structuredContent: structuredContent as Record<string, unknown>,
            };
          } catch (error) {
            return {
              isError: true,
              content: [{ type: 'text' as const, text: sanitizeClientError(error, 'mcp').message }],
            };
          }
        },
      );
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });
    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[mcp] Transport error: ${detail}\n`);
      if (!res.headersSent) res.status(500).json({ error: 'MCP error' });
    }
  });

  app.all('/mcp', auth, (_req, res) => res.status(405).end());
}

function createAuthMiddleware(service: CommerceService): express.RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!match) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    try {
      res.locals.user = await service.authenticateToken(match[1]);
      next();
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        res.status(401).json({ error: 'Authentication required' });
        return;
      }
      sendRouteError(res, error, 'auth');
    }
  };
}

export function createApp(options?: AppOptions): GenieApp {
  const opts = options ?? {};
  const app = express();
  app.set('trust proxy', 1);
  const server = createServer(app);
  const ownsDb = !opts.db;
  const db = opts.db ?? createDatabase(opts.databaseUrl ?? process.env.DATABASE_URL);
  const service = new CommerceService(db, opts.catalog, opts.orderStageStepMs);
  const groups = new GroupOrders(service, db);
  const sessions = new SessionStore(undefined, db);
  const orderStream = new OrderStreamManager(service, undefined, groups);
  const resolveLlm = opts.llm ?? llmConfig;
  const agentRunner: AgentRunner =
    opts.runAgent ??
    ((svc, uid, msg, emit, runOpts) =>
      chat(svc, uid, msg, emit, {
        sessions: runOpts?.sessions ?? sessions,
        signal: runOpts?.signal,
        config: runOpts?.config ?? resolveLlm(),
      }));
  const conversations = new Conversation(agentRunner, sessions);
  const ctx: AppContext = {
    db,
    service,
    groups,
    sessions,
    conversations,
    locks: new OrderLockCoordinator(),
    orderStream,
    resolveLlm,
  };

  const allowedOrigins = opts.allowedOrigins
    ? new Set(opts.allowedOrigins.map(o => o.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean))
    : parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const localOnly = opts.localOnly ?? false;
  const checkOrigin = (host: string, origin?: string) =>
    isAllowedOrigin(host, origin, { allowedOrigins, localOnly, expectedPort: opts.port });

  app.use((req, res, next) => {
    const hostHeader = req.headers.host ?? '';
    const validHost = localOnly ? parseLoopbackHost(hostHeader) : parseRequestHost(hostHeader);
    if (!validHost) {
      res.status(403).send(localOnly ? 'Local host required' : 'Invalid host');
      return;
    }
    const originHeader = req.headers.origin;
    if (originHeader && !checkOrigin(hostHeader, originHeader)) {
      res.status(403).send('Invalid origin');
      return;
    }
    if (originHeader) {
      res.setHeader('Access-Control-Allow-Origin', originHeader);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Chat-Id, Mcp-Session-Id');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  });

  app.use((req, res, next) => {
    const requestId = req.get('X-Request-Id') || randomUUID();
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:",
    );
    const start = Date.now();
    res.on('finish', () => {
      if (process.env.NODE_ENV === 'test' || !req.path.startsWith('/api') && req.path !== '/mcp') return;
      const uid = (res.locals.user as AuthenticatedUser | undefined)?.id;
      const uidHash = uid ? createHash('sha256').update(uid).digest('hex').slice(0, 12) : undefined;
      process.stdout.write(
        `${JSON.stringify({
          event: 'http_request',
          request_id: requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          duration_ms: Date.now() - start,
          ...(uidHash ? { uid_hash: uidHash } : {}),
        })}\n`,
      );
    });
    next();
  });

  app.use(express.json({ limit: '100kb' }));
  app.use(jsonBodyErrorMiddleware);
  app.use((req, res, next) => {
    if ((req.method === 'POST' || req.method === 'PUT') && !isPlainObject(req.body)) {
      res.status(400).json({ error: 'Request body must be a JSON object' });
      return;
    }
    next();
  });
  app.use(express.static(PUBLIC_DIR));

  const authRateLimit = createRateLimiter({ windowMs: 60_000, max: 30, message: 'Too many authentication attempts.' });
  const chatRateLimit = createRateLimiter({ windowMs: 60_000, max: 40, message: 'Chat rate limit reached.' });
  const mcpRateLimit = createRateLimiter({ windowMs: 60_000, max: 120, message: 'MCP rate limit reached.' });
  app.use(['/api/login', '/api/register'], authRateLimit);
  app.use('/api/chat', chatRateLimit);
  app.use('/mcp', mcpRateLimit);

  registerPublicRoutes(app, ctx);
  const auth = createAuthMiddleware(service);
  const apiRouter = Router();
  apiRouter.use(auth);
  registerGroupRoutes(apiRouter, ctx);
  registerOrderingRoutes(apiRouter, ctx);
  app.use('/api', apiRouter);
  registerMcpRoutes(app, auth, ctx);

  const wss = installVoice(server, {
    provider: opts.sarvam ?? null,
    userForToken: async token => (await service.authenticateToken(token)).id,
    allowedOrigin: (host, origin) => Boolean(origin) && checkOrigin(host, origin),
  });

  const init = async () => {
    await service.init();
    await groups.init();
    await sessions.init();
  };

  const close = async () => {
    orderStream.close();
    sessions.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    if (server.listening) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    if (ownsDb) await db.close();
  };

  return { app, server, db, service, groups, sessions, init, close };
}

if (isMainModule(import.meta.url)) {
  if (existsSync(PACKAGE_ROOT_ENV)) process.loadEnvFile(PACKAGE_ROOT_ENV);
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const sarvamKey = process.env.SARVAM_API_KEY?.trim();
  const instance = createApp({
    port,
    sarvam: sarvamKey ? createSarvam(sarvamKey) : null,
  });
  instance
    .init()
    .then(async () => {
      await seedDemoUsers(instance.service, instance.db);
      instance.server.listen(port, host, () => {
        console.log(`Twiggy Genie listening on http://${host}:${port}`);
      });
    })
    .catch(error => {
      const detail = error instanceof Error ? error.message : String(error);
      process.stderr.write(`[server] Startup failed: ${detail}\n`);
      process.exit(1);
    });
}
