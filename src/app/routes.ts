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
  updateProfile,
  type AppContext,
  type AuthenticatedUser,
} from '../app-actions.js';
import { classifyError, logErrorDetail } from '../errors.js';

/**
 * Runtime-neutral route table shared by the Cloudflare Worker and its tests. It
 * takes a plain request description (no `Request`/`Response`), calls the shared
 * handlers from src/app-actions.ts and returns a plain outcome the transport
 * turns into its own response. Bodies are read lazily, so routes declared
 * bodyless never parse one.
 */

export type ApiRequest = {
  method: string;
  pathname: string;
  search: URLSearchParams;
  header(name: string): string | null;
  readBody(): Promise<Record<string, unknown>>;
};

export type ApiOutcome =
  | { type: 'json'; status: number; body?: unknown }
  | { type: 'chat'; uid: string; message: string }
  | { type: 'order-stream'; uid: string; orderId: string | undefined }
  | { type: 'mcp'; uid: string };

export type ApiHandlerOptions = {
  /** Receives internal error text; the transport decides where to log it. */
  logUnexpected?: (detail: string) => void;
};

type HttpMethod = 'GET' | 'POST' | 'PUT';
type BodyPolicy = 'none' | 'required';

type PublicCall = { body: Record<string, unknown> };

type AuthCall = {
  uid: string;
  user: AuthenticatedUser;
  body: Record<string, unknown>;
  search: URLSearchParams;
  pathname: string;
};

type PublicRoute = {
  method: HttpMethod;
  path: string;
  exact: boolean;
  body: BodyPolicy;
  handle: (ctx: AppContext, call: PublicCall) => unknown;
};

type AuthRoute = {
  method: HttpMethod;
  path: string;
  exact: boolean;
  body: BodyPolicy;
  guarded: boolean;
  handle: (ctx: AppContext, call: AuthCall) => unknown;
};

const PUBLIC_ROUTES: readonly PublicRoute[] = [
  {
    method: 'GET',
    path: '/api/health',
    exact: true,
    body: 'none',
    handle: ctx => healthPayload(ctx),
  },
  {
    method: 'POST',
    path: '/api/register',
    exact: true,
    body: 'required',
    handle: (ctx, call) => registerUser(ctx, call.body),
  },
  {
    method: 'POST',
    path: '/api/login',
    exact: true,
    body: 'required',
    handle: (ctx, call) => loginUser(ctx, call.body),
  },
  {
    method: 'POST',
    path: '/api/eval/token',
    exact: true,
    body: 'required',
    handle: (ctx, call) => createEvalToken(ctx, call.body),
  },
];

const AUTH_ROUTES: readonly AuthRoute[] = [
  {
    method: 'POST',
    path: '/api/group/create',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) => createGroup(ctx, call.uid),
  },
  {
    method: 'POST',
    path: '/api/group/revoke',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) => revokeGroup(ctx, call.uid),
  },
  {
    method: 'POST',
    path: '/api/group/join',
    exact: true,
    body: 'required',
    guarded: false,
    handle: (ctx, call) => joinGroup(ctx, call.uid, call.body),
  },
  {
    method: 'POST',
    path: '/api/group/leave',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) => leaveGroup(ctx, call.uid),
  },
  {
    method: 'POST',
    path: '/api/group/approve-budget',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) => approveGroupBudget(ctx, call.uid),
  },
  {
    method: 'POST',
    path: '/api/chat/reset',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) => resetChat(ctx, call.uid),
  },
  {
    method: 'GET',
    path: '/api/profile',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (_ctx, call) => profilePayload(call.user),
  },
  {
    method: 'PUT',
    path: '/api/profile',
    exact: true,
    body: 'required',
    guarded: false,
    handle: (ctx, call) => updateProfile(ctx, call.uid, call.body),
  },
  {
    method: 'GET',
    path: '/api/preferences',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) =>
      orderPreferencesPayload(ctx, call.uid, call.search.get('restaurant') ?? undefined),
  },
  {
    method: 'GET',
    path: '/api/cart',
    exact: true,
    body: 'none',
    guarded: false,
    handle: (ctx, call) => buildCartPayload(ctx, call.uid),
  },
  {
    method: 'POST',
    path: '/api/reject-preview',
    exact: true,
    body: 'required',
    guarded: true,
    handle: (ctx, call) => rejectPreview(ctx, call.uid, call.body),
  },
  {
    method: 'POST',
    path: '/api/tools/',
    exact: false,
    body: 'required',
    guarded: true,
    handle: (ctx, call) => {
      const toolName = decodeURIComponent(call.pathname.slice('/api/tools/'.length));
      return executeLockedTool(ctx, call.uid, toolName, call.body);
    },
  },
];

function matches(
  method: HttpMethod,
  path: string,
  exact: boolean,
  requestMethod: string,
  pathname: string,
): boolean {
  if (method !== requestMethod) return false;
  if (exact) return pathname === path;
  return pathname.startsWith(path) && pathname.length > path.length;
}

function chatIdOf(request: ApiRequest): string | undefined {
  return request.header('x-chat-id') ?? undefined;
}

function readBodyIfNeeded(
  request: ApiRequest,
  policy: BodyPolicy,
): Promise<Record<string, unknown>> {
  if (policy === 'none') return Promise.resolve({});
  return request.readBody();
}

/**
 * Make one request against the shared core. Errors become JSON error outcomes
 * with the same status/message the Express adapter sends.
 */
export async function handleApiRequest(
  ctx: AppContext,
  request: ApiRequest,
  options?: ApiHandlerOptions,
): Promise<ApiOutcome> {
  try {
    return await resolve(ctx, request);
  } catch (error) {
    const { status, message, detail } = classifyError(error);
    if (detail !== null) {
      const log = options?.logUnexpected ?? (text => logErrorDetail('api', text));
      log(detail);
    }
    return { type: 'json', status, body: { error: message } };
  }
}

async function resolve(ctx: AppContext, request: ApiRequest): Promise<ApiOutcome> {
  const method = request.method.toUpperCase();
  const { pathname } = request;
  const authorization = request.header('authorization');

  if (pathname === '/mcp') {
    const user = await authenticateRequest(ctx, authorization);
    if (method !== 'POST') return { type: 'json', status: 405 };
    return { type: 'mcp', uid: user.id };
  }

  if (pathname === '/api/chat' && method === 'POST') {
    const user = await authenticateRequest(ctx, authorization);
    await beginOrderingRequest(ctx, user.id, chatIdOf(request));
    const message = parseChatMessage(await request.readBody());
    return { type: 'chat', uid: user.id, message };
  }

  if (pathname === '/api/orders/stream' && method === 'GET') {
    const user = await authenticateRequest(ctx, authorization);
    const raw = request.search.get('order_id');
    return {
      type: 'order-stream',
      uid: user.id,
      orderId: raw && raw.trim() ? raw.trim() : undefined,
    };
  }

  const publicRoute = PUBLIC_ROUTES.find(route =>
    matches(route.method, route.path, route.exact, method, pathname),
  );
  if (publicRoute) {
    const body = await readBodyIfNeeded(request, publicRoute.body);
    const payload = await publicRoute.handle(ctx, { body });
    return { type: 'json', status: 200, body: payload };
  }

  // Everything else under /api requires a bearer token, even when it 404s.
  if (!pathname.startsWith('/api/')) {
    return { type: 'json', status: 404, body: { error: 'Not found' } };
  }
  const user = await authenticateRequest(ctx, authorization);

  const authRoute = AUTH_ROUTES.find(route =>
    matches(route.method, route.path, route.exact, method, pathname),
  );
  if (!authRoute) return { type: 'json', status: 404, body: { error: 'Not found' } };

  if (authRoute.guarded) await beginOrderingRequest(ctx, user.id, chatIdOf(request));
  const body = await readBodyIfNeeded(request, authRoute.body);
  const payload = await authRoute.handle(ctx, {
    uid: user.id,
    user,
    body,
    search: request.search,
    pathname,
  });
  return { type: 'json', status: 200, body: payload };
}
