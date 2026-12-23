import express, { Router, type NextFunction, type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { chat, DEFAULT_MODEL } from '../agent/agent.js';
import { Conversation, type AgentRunner } from '../agent/conversation.js';
import { llmConfig, type LlmConfig } from '../agent/llm-config.js';
import { SessionStore } from '../agent/session.js';
import type { Emit } from '../agent/stream.js';
import type { Catalog, Profile } from '../catalog.js';
import { CommerceService, isPlaceResult, isPreview } from '../commerce.js';
import { GroupOrders } from '../group/group.js';
import { groupService } from '../group/group-service.js';
import { isMainModule } from '../main-module.js';
import { definitions, runTool } from '../tools.js';
import { createSarvam, type Sarvam } from '../voice/sarvam.js';
import { installVoice } from '../voice/voice.js';
import {
  HttpError,
  isAllowedLocalOrigin,
  isPlainObject,
  jsonBodyErrorMiddleware,
  OrderLockCoordinator,
  parseLoopbackHost,
  sanitizeClientError,
  sendRouteError,
} from './http-guards.js';

const DEFAULT_PORT = 3_000;
const MAX_CHAT_MESSAGE_LENGTH = 4_000;
const PACKAGE_ROOT_ENV = fileURLToPath(new URL('../../.env', import.meta.url));
const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));

type AuthenticatedUser = { id: string; profile: Profile };

export type AppOptions = {
  dbPath?: string;
  catalog?: Catalog;
  port?: number;
  sarvam?: Sarvam | null;
  runAgent?: AgentRunner;
  llm?: () => LlmConfig;
};

export type GenieApp = {
  app: express.Express;
  server: Server;
  service: CommerceService;
  groups: GroupOrders;
  sessions: SessionStore;
  close: () => Promise<void>;
};

type AppContext = {
  service: CommerceService;
  groups: GroupOrders;
  sessions: SessionStore;
  conversations: Conversation;
  locks: OrderLockCoordinator;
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

function applyToolSideEffects(
  ctx: AppContext,
  uid: string,
  name: string,
  input: Record<string, unknown>,
  result: unknown,
): void {
  if (name === 'preview_order' && isPreview(result)) {
    ctx.conversations.notePreview(uid, result);
    return;
  }
  if (name === 'add_to_cart') {
    const owner = ctx.groups.activeOwner(uid) ?? uid;
    ctx.conversations.clearPendingPreview(owner);
    return;
  }
  if (name === 'cancel_order') {
    ctx.sessions.clearSession(uid);
    return;
  }
  if (name === 'place_order' && isPlaceResult(result)) {
    ctx.conversations.syncPendingAfterPlace(uid, String(input.preview_id ?? ''), result);
    if (result.outcome === 'placed') ctx.groups.revoke(uid);
  }
}

function orderingServiceFor(ctx: AppContext, uid: string) {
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
  return ctx.locks.withLock(uid, ctx.groups.activeOwner(uid), async () => {
    const activeService = orderingServiceFor(ctx, uid);
    const output = await runTool(activeService, uid, toolName, input);
    applyToolSideEffects(ctx, uid, toolName, input, output);
    return output;
  });
}

function registerPublicRoutes(app: express.Express, ctx: AppContext): void {
  app.get('/api/health', (_req, res) => {
    const { key, model, base, custom } = ctx.resolveLlm();
    res.json({
      ok: true,
      provider: custom ? 'openai-compatible' : 'nebius',
      model: model || (custom ? null : DEFAULT_MODEL),
      model_configured: Boolean(key) && (!custom || Boolean(model && base)),
    });
  });

  app.post(
    '/api/register',
    wrap((req, res) => {
      const body = req.body as Record<string, unknown>;
      const email = requireStringField(body, 'email');
      const password = requireStringField(body, 'password');
      const { token, profile } = ctx.service.register(email, password, body.profile);
      res.json({ token, profile });
    }),
  );

  app.post(
    '/api/login',
    wrap((req, res) => {
      const body = req.body as Record<string, unknown>;
      const email = requireStringField(body, 'email');
      const password = requireStringField(body, 'password');
      const { id, token, profile } = ctx.service.login(email, password);
      ctx.sessions.clearSession(id);
      res.json({ token, profile });
    }),
  );
}

function registerGroupRoutes(api: Router, ctx: AppContext): void {
  api.post(
    '/group/create',
    wrap((_req, res) => {
      const uid = currentUser(res).id;
      if (ctx.groups.membership(uid)) {
        throw new HttpError(400, 'Leave your current group before creating a group.');
      }
      ctx.locks.assertIdle(uid, uid);
      res.json(ctx.groups.create(uid));
    }),
  );

  api.post(
    '/group/revoke',
    wrap((_req, res) => {
      const uid = currentUser(res).id;
      if (ctx.groups.membership(uid)) {
        throw new HttpError(403, 'Only the host can disable a shared group link.');
      }
      ctx.locks.assertIdle(uid, uid);
      res.json(ctx.groups.revoke(uid));
    }),
  );

  api.post(
    '/group/join',
    wrap((req, res) => {
      const body = req.body as Record<string, unknown>;
      const token = requireStringField(body, 'token');
      if (body.switch_host !== undefined && typeof body.switch_host !== 'boolean') {
        throw new HttpError(400, 'Field "switch_host" must be a boolean');
      }
      const uid = currentUser(res).id;
      const oldOwner = ctx.groups.activeOwner(uid);
      const targetOwner = ctx.groups.requireGroupOwner(token);
      ctx.locks.assertIdle(uid, oldOwner, targetOwner);
      const result = ctx.groups.join(token, uid, body.switch_host === true);
      if (result.role === 'participant') ctx.sessions.clearSession(uid);
      res.json(result);
    }),
  );

  api.post(
    '/group/leave',
    wrap((_req, res) => {
      const uid = currentUser(res).id;
      ctx.locks.assertIdle(uid, ctx.groups.activeOwner(uid));
      ctx.groups.leave(uid);
      ctx.sessions.clearSession(uid);
      res.json({ ok: true });
    }),
  );
}

function registerOrderingRoutes(api: Router, ctx: AppContext): void {
  api.post(
    '/chat/reset',
    wrap((_req, res) => {
      const uid = currentUser(res).id;
      ctx.locks.assertIdle(uid, ctx.groups.activeOwner(uid));
      ctx.service.invalidatePreviews(uid);
      ctx.sessions.clearSession(uid);
      res.json({ ok: true });
    }),
  );

  api.use(['/chat', '/tools', '/reject-preview'], (req, res, next) => {
    const uid = currentUser(res).id;
    const owner = ctx.groups.activeOwner(uid);
    if (ctx.locks.isBusy(uid, owner)) {
      res.status(409).json({ error: 'A response is already in progress for this order' });
      return;
    }
    const pageHeader = req.get('X-Chat-Id');
    ctx.sessions.touchSession(uid, pageHeader ? pageHeader : undefined);
    next();
  });

  api.get('/profile', wrap((_req, res) => res.json(currentUser(res).profile)));

  api.put(
    '/profile',
    wrap((req, res) => {
      const uid = currentUser(res).id;
      ctx.locks.assertIdle(uid, ctx.groups.activeOwner(uid));
      const updated = ctx.service.setProfile(uid, req.body);
      ctx.conversations.clearPendingPreview(uid);
      res.json(updated);
    }),
  );

  api.get(
    '/cart',
    wrap((_req, res) => {
      const uid = currentUser(res).id;
      const member = ctx.groups.membership(uid);
      const owner = ctx.groups.activeOwner(uid);
      const activeService = orderingServiceFor(ctx, uid);
      res.json({
        ...activeService.cart(uid),
        shared_role: member ? 'participant' : owner ? 'host' : null,
        group_code: member?.code ?? (owner ? ctx.groups.groupCode(owner) : null),
      });
    }),
  );

  api.post(
    '/reject-preview',
    wrap(async (req, res) => {
      const uid = currentUser(res).id;
      const previewId = requireStringField(req.body as Record<string, unknown>, 'preview_id');
      const result = await ctx.locks.withLock(uid, ctx.groups.activeOwner(uid), () => {
        const rejected = orderingServiceFor(ctx, uid).reject(uid, previewId);
        ctx.sessions.clearSession(uid);
        return Promise.resolve(rejected);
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

  api.post('/chat', (req, res) => handleChatRoute(req, res, ctx));
}

async function handleChatRoute(req: Request, res: Response, ctx: AppContext): Promise<void> {
  const uid = currentUser(res).id;
  const body = req.body as Record<string, unknown>;
  if (typeof body.message !== 'string' || !body.message.trim() || body.message.length > MAX_CHAT_MESSAGE_LENGTH) {
    res.status(400).json({ error: 'Invalid message' });
    return;
  }
  const message = body.message;
  const groupOwner = ctx.groups.activeOwner(uid);
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });

  try {
    await ctx.locks.withLock(uid, groupOwner, async () => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      const emit: Emit = (type, value) => res.write(`event: ${type}\ndata: ${JSON.stringify(value)}\n\n`);
      try {
        const outcome = await ctx.conversations.turn(orderingServiceFor(ctx, uid), uid, message, emit, abort.signal);
        if (outcome.placedOrder) ctx.groups.revoke(uid);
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
      mcpServer.registerTool(
        name,
        { description: def.description, inputSchema: def.schema },
        async (args: Record<string, unknown>) => {
          try {
            const output = await executeLockedTool(ctx, uid, name, args);
            return { content: [{ type: 'text' as const, text: JSON.stringify(output) }] };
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
  return (req: Request, res: Response, next: NextFunction) => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    if (!match) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    try {
      res.locals.user = service.authenticateToken(match[1]);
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
  const server = createServer(app);
  const db = new DatabaseSync(opts.dbPath ?? process.env.DB_PATH ?? 'genie.sqlite');
  const service = new CommerceService(db, opts.catalog);
  const groups = new GroupOrders(service, db);
  const sessions = new SessionStore();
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
    service,
    groups,
    sessions,
    conversations,
    locks: new OrderLockCoordinator(),
    resolveLlm,
  };

  const checkOrigin = (host: string, origin?: string) => isAllowedLocalOrigin(host, origin, opts.port);
  app.use((req, res, next) => {
    const hostHeader = req.headers.host ?? '';
    if (!parseLoopbackHost(hostHeader)) {
      res.status(403).send('Local host required');
      return;
    }
    if (req.headers.origin && !checkOrigin(hostHeader, req.headers.origin)) {
      res.status(403).send('Invalid origin');
      return;
    }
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
    userForToken: token => service.authenticateToken(token).id,
    allowedOrigin: (host, origin) => Boolean(origin) && checkOrigin(host, origin),
  });

  const close = async () => {
    sessions.close();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    if (server.listening) {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    db.close();
  };

  return { app, server, service, groups, sessions, close };
}

if (isMainModule(import.meta.url)) {
  if (existsSync(PACKAGE_ROOT_ENV)) process.loadEnvFile(PACKAGE_ROOT_ENV);
  const port = Number(process.env.PORT || DEFAULT_PORT);
  const sarvamKey = process.env.SARVAM_API_KEY?.trim();
  const instance = createApp({
    port,
    sarvam: sarvamKey ? createSarvam(sarvamKey) : null,
  });
  instance.server.listen(port, '127.0.0.1', () => {
    console.log(`Twiggy Genie: http://127.0.0.1:${port}`);
  });
}
