import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { AgentRunner } from '../agent/conversation.js';
import type { LlmConfig } from '../agent/llm-config.js';
import type { SessionStore } from '../agent/session.js';
import type { Emit } from '../agent/stream.js';
import type { AuthenticatedUser } from '../app-actions.js';
import {
  approveGroupBudget,
  authenticateRequest,
  beginOrderingRequest,
  buildCartPayload,
  createEvalToken,
  createGroup,
  executeLockedTool,
  healthPayload,
  joinGroup,
  leaveGroup,
  loginUser,
  orderPreferencesPayload,
  parseChatMessage,
  profilePayload,
  registerUser,
  rejectPreview,
  resetChat,
  revokeGroup,
  runChatTurn,
  updateProfile,
} from '../app-actions.js';
import { createAppRuntime, type AppRuntime } from '../app/runtime.js';
import { sseEmitter } from '../app/sse-emitter.js';
import type { Catalog } from '../catalog.js';
import { loadDefaultCatalog } from '../catalog-node.js';
import type { CommerceService } from '../commerce.js';
import { createDatabase } from '../db-postgres.js';
import type { Database } from '../db.js';
import { seedDemoUsers } from '../demo-users.js';
import { isPlainObject } from '../errors.js';
import type { GroupOrderStore } from '../group/group.js';
import { isMainModule } from '../main-module.js';
import { registerGenieTools } from '../mcp-tools.js';
import { createSarvam, type Sarvam } from '../voice/sarvam.js';
import { installVoice } from '../voice/voice.js';
import { OrderStreamManager } from './order-stream.js';
import {
  isAllowedOrigin,
  jsonBodyErrorMiddleware,
  normalizeAllowedOrigins,
  parseAllowedOrigins,
  parseLoopbackHost,
  parseRequestHost,
  sendRouteError,
} from './http-guards.js';

const DEFAULT_PORT = 3_000;
const DEFAULT_HOST = '0.0.0.0';
const JSON_BODY_LIMIT = '100kb';
const PACKAGE_ROOT_ENV = fileURLToPath(new URL('../../.env', import.meta.url));
const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));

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
  groups: GroupOrderStore;
  sessions: SessionStore;
  init: () => Promise<void>;
  close: () => Promise<void>;
};

type ExpressRuntime = AppRuntime<OrderStreamManager>;

/** The HTTP verbs the route tables use. */
type RouteMethod = 'get' | 'post' | 'put';

/** The route-recording surface shared by the app itself and its routers. */
type RouteRecorder = {
  get(path: string, handler: express.RequestHandler): unknown;
  post(path: string, handler: express.RequestHandler): unknown;
  put(path: string, handler: express.RequestHandler): unknown;
};

/** One JSON route: read `req`, run the shared action, send back its payload. */
type RouteDefinition = {
  method: RouteMethod;
  path: string;
  run: (ctx: ExpressRuntime, req: Request, res: Response) => unknown;
};

/** Paths that must not accept a new turn while one is already in flight. */
const ORDERING_GUARD_PATHS = ['/chat', '/tools', '/reject-preview'];

function currentUser(res: Response): AuthenticatedUser {
  return res.locals.user as AuthenticatedUser;
}

/** The JSON body express.json() parsed; each handler narrows it itself. */
function bodyOf(req: Request): Record<string, unknown> {
  return req.body as Record<string, unknown>;
}

/** A single string query parameter, or undefined when it was absent or repeated. */
function queryParam(req: Request, name: string): string | undefined {
  const value = req.query[name];
  return typeof value === 'string' ? value : undefined;
}

/** A non-blank string query parameter, trimmed. */
function trimmedQueryParam(req: Request, name: string): string | undefined {
  const trimmed = queryParam(req, name)?.trim();
  return trimmed ? trimmed : undefined;
}

function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error('DATABASE_URL is required (set a PostgreSQL connection string, e.g. from Neon).');
  }
  return url;
}

const wrap =
  (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (error) {
      sendRouteError(res, error);
    }
  };

const PUBLIC_ROUTES: readonly RouteDefinition[] = [
  {
    method: 'get',
    path: '/api/health',
    run: ctx => healthPayload(ctx),
  },
  {
    method: 'post',
    path: '/api/register',
    run: (ctx, req) => registerUser(ctx, bodyOf(req)),
  },
  {
    method: 'post',
    path: '/api/login',
    run: (ctx, req) => loginUser(ctx, bodyOf(req)),
  },
  {
    method: 'post',
    path: '/api/eval/token',
    run: (ctx, req) => createEvalToken(ctx, bodyOf(req)),
  },
];

const GROUP_ROUTES: readonly RouteDefinition[] = [
  {
    method: 'post',
    path: '/group/create',
    run: (ctx, _req, res) => createGroup(ctx, currentUser(res).id),
  },
  {
    method: 'post',
    path: '/group/revoke',
    run: (ctx, _req, res) => revokeGroup(ctx, currentUser(res).id),
  },
  {
    method: 'post',
    path: '/group/join',
    run: (ctx, req, res) => joinGroup(ctx, currentUser(res).id, bodyOf(req)),
  },
  {
    method: 'post',
    path: '/group/leave',
    run: (ctx, _req, res) => leaveGroup(ctx, currentUser(res).id),
  },
  {
    method: 'post',
    path: '/group/approve-budget',
    run: (ctx, _req, res) => approveGroupBudget(ctx, currentUser(res).id),
  },
];

/** Chat-session routes that stay usable while an order turn is in flight. */
const ORDERING_SETUP_ROUTES: readonly RouteDefinition[] = [
  {
    method: 'post',
    path: '/chat/reset',
    run: (ctx, _req, res) => resetChat(ctx, currentUser(res).id),
  },
];

const ORDERING_ROUTES: readonly RouteDefinition[] = [
  {
    method: 'get',
    path: '/profile',
    run: (_ctx, _req, res) => profilePayload(currentUser(res)),
  },
  {
    method: 'put',
    path: '/profile',
    run: (ctx, req, res) => updateProfile(ctx, currentUser(res).id, req.body),
  },
  {
    method: 'get',
    path: '/preferences',
    run: (ctx, req, res) =>
      orderPreferencesPayload(ctx, currentUser(res).id, queryParam(req, 'restaurant')),
  },
  {
    method: 'get',
    path: '/cart',
    run: (ctx, _req, res) => buildCartPayload(ctx, currentUser(res).id),
  },
  {
    method: 'post',
    path: '/reject-preview',
    run: (ctx, req, res) => rejectPreview(ctx, currentUser(res).id, bodyOf(req)),
  },
  {
    method: 'post',
    path: '/tools/:name',
    run: (ctx, req, res) =>
      executeLockedTool(ctx, currentUser(res).id, String(req.params.name), bodyOf(req)),
  },
];

function mountRoute(target: RouteRecorder, ctx: ExpressRuntime, route: RouteDefinition): void {
  const handler = wrap(async (req: Request, res: Response) => {
    res.json(await route.run(ctx, req, res));
  });
  if (route.method === 'get') target.get(route.path, handler);
  else if (route.method === 'post') target.post(route.path, handler);
  else target.put(route.path, handler);
}

function mountRoutes(
  target: RouteRecorder,
  ctx: ExpressRuntime,
  routes: readonly RouteDefinition[],
): void {
  for (const route of routes) mountRoute(target, ctx, route);
}

/** Reject ordering requests while a turn is in flight and start/refresh the chat session. */
function orderingGuard(ctx: ExpressRuntime): express.RequestHandler {
  return async (req, res, next) => {
    try {
      await beginOrderingRequest(ctx, currentUser(res).id, req.get('X-Chat-Id'));
      next();
    } catch (error) {
      sendRouteError(res, error, 'ordering');
    }
  };
}

/** The order stream owns its response: SSE frames instead of a JSON envelope. */
function orderStreamHandler(ctx: ExpressRuntime): express.RequestHandler {
  return wrap(async (req, res) => {
    await ctx.orderStream.attach(
      req,
      res,
      currentUser(res).id,
      trimmedQueryParam(req, 'order_id'),
    );
  });
}

function registerOrderingRoutes(api: Router, ctx: ExpressRuntime): void {
  mountRoutes(api, ctx, ORDERING_SETUP_ROUTES);
  api.use(ORDERING_GUARD_PATHS, orderingGuard(ctx));
  mountRoutes(api, ctx, ORDERING_ROUTES);
  api.get('/orders/stream', orderStreamHandler(ctx));
  api.post('/chat', chatHandler(ctx));
}

/** Stream one chat turn as SSE on the Express response. */
function chatHandler(ctx: ExpressRuntime): express.RequestHandler {
  return (req, res) => {
    void handleChatRoute(req, res, ctx);
  };
}

async function handleChatRoute(req: Request, res: Response, ctx: ExpressRuntime): Promise<void> {
  const uid = currentUser(res).id;
  let message: string;
  try {
    message = parseChatMessage(bodyOf(req));
  } catch (error) {
    sendRouteError(res, error, 'chat');
    return;
  }

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });

  let streaming = false;
  const emitEvent: Emit = sseEmitter(chunk => res.write(chunk), {
    onFirstEvent: () => {
      streaming = true;
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
    },
  });

  try {
    await runChatTurn(ctx, uid, message, emitEvent, abort.signal);
  } catch (error) {
    sendRouteError(res, error, 'chat');
    return;
  }
  if (streaming && !res.writableEnded) res.end();
}

function registerMcpRoutes(
  app: express.Express,
  auth: express.RequestHandler,
  ctx: ExpressRuntime,
): void {
  app.post('/mcp', auth, async (req, res) => {
    const uid = currentUser(res).id;
    const mcpServer = new McpServer({ name: 'twiggy-genie', version: '1.0.0' });
    registerGenieTools(mcpServer, (name, args) => executeLockedTool(ctx, uid, name, args));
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

function createAuthMiddleware(ctx: ExpressRuntime): express.RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.locals.user = await authenticateRequest(ctx, req.headers.authorization ?? null);
      next();
    } catch (error) {
      sendRouteError(res, error, 'auth');
    }
  };
}

/** Host/origin policy shared by the HTTP guard and the voice WebSocket upgrade. */
type OriginPolicy = {
  localOnly: boolean;
  checkOrigin: (host: string, origin?: string) => boolean;
};

function createOriginPolicy(opts: AppOptions): OriginPolicy {
  const allowedOrigins = opts.allowedOrigins
    ? normalizeAllowedOrigins(opts.allowedOrigins)
    : parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
  const localOnly = opts.localOnly ?? false;
  return {
    localOnly,
    checkOrigin: (host, origin) =>
      isAllowedOrigin(host, origin, { allowedOrigins, localOnly, expectedPort: opts.port }),
  };
}

function applyCorsHeaders(res: Response, originHeader: string): void {
  res.setHeader('Access-Control-Allow-Origin', originHeader);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Chat-Id, Mcp-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
}

/** Reject foreign hosts/origins and answer CORS preflight before any parsing. */
function installHostGuard(app: express.Express, policy: OriginPolicy): void {
  app.use((req, res, next) => {
    const hostHeader = req.headers.host ?? '';
    const validHost = policy.localOnly ? parseLoopbackHost(hostHeader) : parseRequestHost(hostHeader);
    if (!validHost) {
      res.status(403).send(policy.localOnly ? 'Local host required' : 'Invalid host');
      return;
    }
    const originHeader = req.headers.origin;
    if (originHeader && !policy.checkOrigin(hostHeader, originHeader)) {
      res.status(403).send('Invalid origin');
      return;
    }
    if (!originHeader) {
      next();
      return;
    }
    applyCorsHeaders(res, originHeader);
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
}

/** Parse JSON bodies and reject non-object bodies for POST and PUT. */
function installJsonBodyHandling(app: express.Express): void {
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(jsonBodyErrorMiddleware);
  app.use((req, res, next) => {
    if ((req.method === 'POST' || req.method === 'PUT') && !isPlainObject(req.body)) {
      res.status(400).json({ error: 'Request body must be a JSON object' });
      return;
    }
    next();
  });
}

function installRoutes(app: express.Express, runtime: ExpressRuntime): void {
  app.use(express.static(PUBLIC_DIR));
  mountRoutes(app, runtime, PUBLIC_ROUTES);
  const auth = createAuthMiddleware(runtime);
  const apiRouter = Router();
  apiRouter.use(auth);
  mountRoutes(apiRouter, runtime, GROUP_ROUTES);
  registerOrderingRoutes(apiRouter, runtime);
  app.use('/api', apiRouter);
  registerMcpRoutes(app, auth, runtime);
}

function createRuntime(
  opts: AppOptions,
): { runtime: ExpressRuntime; db: Database; ownsDb: boolean } {
  const ownsDb = !opts.db;
  const db = opts.db ?? createDatabase(opts.databaseUrl ?? requireDatabaseUrl());
  const catalog = opts.catalog ?? loadDefaultCatalog();
  const runtime = createAppRuntime<OrderStreamManager>({
    db,
    catalog,
    orderStageStepMs: opts.orderStageStepMs,
    resolveLlm: opts.llm,
    runAgent: opts.runAgent,
    createOrderStream: (service, groups) => new OrderStreamManager(service, undefined, groups),
  });
  return { runtime, db, ownsDb };
}

type VoiceServer = ReturnType<typeof installVoice>;
type Lifecycle = Pick<GenieApp, 'init' | 'close'>;

function createLifecycle(
  runtime: ExpressRuntime,
  server: Server,
  voice: VoiceServer,
  ownsDb: boolean,
): Lifecycle {
  return {
    async init() {
      await runtime.service.init();
      await runtime.groups.init();
    },
    async close() {
      runtime.orderStream.close();
      runtime.sessions.close();
      for (const client of voice.clients) client.terminate();
      await new Promise<void>(resolve => voice.close(() => resolve()));
      if (server.listening) {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
      if (ownsDb) await runtime.db.close();
    },
  };
}

export function createApp(options?: AppOptions): GenieApp {
  const opts = options ?? {};
  const app = express();
  app.set('trust proxy', 1);
  const server = createServer(app);
  const { runtime, db, ownsDb } = createRuntime(opts);
  const originPolicy = createOriginPolicy(opts);

  installHostGuard(app, originPolicy);
  installJsonBodyHandling(app);
  installRoutes(app, runtime);

  const voice = installVoice(server, {
    provider: opts.sarvam ?? null,
    userForToken: async token => (await runtime.service.authenticateToken(token)).id,
    allowedOrigin: (host, origin) => Boolean(origin) && originPolicy.checkOrigin(host, origin),
  });

  const { init, close } = createLifecycle(runtime, server, voice, ownsDb);
  return {
    app,
    server,
    db,
    service: runtime.service,
    groups: runtime.groups,
    sessions: runtime.sessions,
    init,
    close,
  };
}

if (isMainModule(import.meta.url)) {
  if (existsSync(PACKAGE_ROOT_ENV)) process.loadEnvFile(PACKAGE_ROOT_ENV);
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const sarvamKey = process.env.SARVAM_API_KEY?.trim();
  const instance = createApp({
    port,
    sarvam: sarvamKey ? createSarvam(sarvamKey, { baseUrl: process.env.SARVAM_API_BASE }) : null,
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
