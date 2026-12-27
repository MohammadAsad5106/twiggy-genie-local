import { z } from 'zod';
import { DEFAULT_MODEL } from './agent/agent.js';
import type { Conversation, TurnOutcome } from './agent/conversation.js';
import type { LlmConfig } from './agent/llm-config.js';
import type { SessionStore } from './agent/session.js';
import type { Emit } from './agent/stream.js';
import type { Profile } from './catalog.js';
import {
  isPlaceResult,
  isPreview,
  type Cart,
  type CommerceService,
  type OrderingService,
} from './commerce.js';
import type { Database } from './db.js';
import { classifyError, HttpError } from './errors.js';
import type {
  GroupJoinResult,
  GroupOrderStore,
  ParticipantBudgetApproval,
  PendingBudgetApproval,
  SharedPlacedOrder,
} from './group/group.js';
import { groupService } from './group/group-service.js';
import type { OrderPreferences } from './order-model.js';
import type { OrderLockCoordinator } from './order-locks.js';
import { definitions, runTool } from './tools.js';

export type AuthenticatedUser = { id: string; profile: Profile };

/** The order-stream operations the request core needs; both transports implement it. */
export type OrderStreamPort = {
  notifyParticipants(
    hostUid: string,
    orderId: string,
    participantIds: readonly string[],
    groupCode: string,
  ): Promise<void>;
  close(): void;
};

/**
 * Everything a request needs, independent of the HTTP runtime. Express and the
 * Cloudflare Worker both build one of these (see src/app/runtime.ts) and hand it
 * to the shared handlers below.
 */
export type AppContext = {
  db: Database;
  service: CommerceService;
  groups: GroupOrderStore;
  sessions: SessionStore;
  conversations: Conversation;
  locks: OrderLockCoordinator;
  orderStream: OrderStreamPort;
  resolveLlm: () => LlmConfig;
};

export const MAX_CHAT_MESSAGE_LENGTH = 4_000;

export const MCP_PLACE_ORDER_SCHEMA = definitions.place_order.schema.extend({
  user_reply: z
    .string()
    .describe('The customer\u2019s verbatim reply after reviewing the preview. Must be exactly "yes".'),
});
export const MCP_PLACE_ORDER_DESCRIPTION =
  'Place an order from a valid, unexpired preview_id returned by preview_order. Stop after preview_order, ask the customer to confirm, and only call this tool if their reply is exactly "yes". If over budget, the first approve accepts the budget exception only; obtain a separate "yes" for order approval. Above \u20b92,000 obtain another separate "yes".';

export function requireStringField(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') {
    throw new HttpError(400, `Field "${field}" must be a string`);
  }
  return value;
}

/** Resolve a bearer token to the signed-in user, mapping every auth failure to a 401. */
export async function authenticateRequest(
  ctx: AppContext,
  authorization: string | null,
): Promise<AuthenticatedUser> {
  const match = /^Bearer (.+)$/.exec(authorization ?? '');
  if (!match) {
    throw new HttpError(401, 'Authentication required');
  }
  try {
    return await ctx.service.authenticateToken(match[1]);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) {
      throw new HttpError(401, 'Authentication required');
    }
    throw error;
  }
}

/** Validate the chat body once for both runtimes. */
export function parseChatMessage(body: Record<string, unknown>): string {
  if (
    typeof body.message !== 'string' ||
    !body.message.trim() ||
    body.message.length > MAX_CHAT_MESSAGE_LENGTH
  ) {
    throw new HttpError(400, 'Invalid message');
  }
  return body.message;
}

/** Reject ordering requests while a turn is in flight and start/refresh the chat session. */
export async function beginOrderingRequest(
  ctx: AppContext,
  uid: string,
  chatId?: string,
): Promise<void> {
  const owner = await ctx.groups.activeOwner(uid);
  ctx.locks.assertIdle(uid, [owner]);
  ctx.sessions.touchSession(uid, chatId ? chatId : undefined);
}

export async function completeHostGroupOrder(
  ctx: AppContext,
  hostUid: string,
  orderId: string,
): Promise<void> {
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

export async function applyToolSideEffects(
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
  if (name === 'set_cart_item') {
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

/**
 * The service a user works against: a participant adapter for shared carts, a
 * host adapter while hosting, otherwise the plain commerce service.
 */
export function orderingServiceFor(ctx: AppContext, uid: string): Promise<OrderingService> {
  return groupService(ctx.service, ctx.groups, uid, hostUid => {
    ctx.sessions.clearPendingPreview(hostUid);
  });
}

export async function executeLockedTool(
  ctx: AppContext,
  uid: string,
  toolName: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const owner = await ctx.groups.activeOwner(uid);
  return ctx.locks.withLock(uid, [owner], async () => {
    const activeService = await orderingServiceFor(ctx, uid);
    const output = await runTool(activeService, uid, toolName, input);
    await applyToolSideEffects(ctx, uid, toolName, input, output);
    return output;
  });
}

export type CartPayload = Cart & {
  shared_role: 'participant' | 'host' | null;
  group_code: string | null;
  budget_approval: ParticipantBudgetApproval | null;
  pending_budget_approvals: PendingBudgetApproval[];
  shared_order: SharedPlacedOrder | null;
};

export async function buildCartPayload(ctx: AppContext, uid: string): Promise<CartPayload> {
  const member = await ctx.groups.membership(uid);
  const owner = await ctx.groups.activeOwner(uid);
  const activeService = await orderingServiceFor(ctx, uid);

  let shared_role: CartPayload['shared_role'] = null;
  if (member) {
    shared_role = 'participant';
  } else if (owner) {
    shared_role = 'host';
  }

  let group_code: string | null = null;
  if (member) {
    group_code = member.code;
  } else if (owner) {
    group_code = await ctx.groups.groupCode(owner);
  }

  const budget_approval = member ? await ctx.groups.budgetApprovalForParticipant(uid) : null;
  const pending_budget_approvals =
    shared_role === 'host' ? await ctx.groups.pendingBudgetApprovals(uid) : [];
  const shared_order = shared_role ? null : await ctx.groups.latestPlacedOrderForParticipant(uid);
  const cart = await activeService.cart(uid);

  return {
    ...cart,
    shared_role,
    group_code,
    budget_approval,
    pending_budget_approvals,
    shared_order,
  };
}

export type HealthPayload = {
  ok: true;
  database: 'postgres';
  provider: 'openai-compatible' | 'nebius';
  model: string | null;
  model_configured: boolean;
};

export async function healthPayload(ctx: AppContext): Promise<HealthPayload> {
  await ctx.db.query('SELECT 1');
  const { key, model, base, custom } = ctx.resolveLlm();
  return {
    ok: true,
    database: 'postgres',
    provider: custom ? 'openai-compatible' : 'nebius',
    model: model || (custom ? null : DEFAULT_MODEL),
    model_configured: Boolean(key) && (!custom || Boolean(model && base)),
  };
}

export type AuthPayload = { token: string; profile: Profile };

/** The share link a host gets when a shared group is created. */
export type GroupTokenPayload = { token: string; expires: number };

/** Acknowledgement for group and chat-session commands. */
export type AckPayload = { ok: true };

/** A participant's budget approval, returned when a host accepts an exception. */
export type BudgetApprovalPayload = { ok: true; budget_approval: ParticipantBudgetApproval };

/** Confirmation that the reviewed preview was thrown away. */
export type PreviewRejectionPayload = { rejected: true };

export async function registerUser(
  ctx: AppContext,
  body: Record<string, unknown>,
): Promise<AuthPayload> {
  const email = requireStringField(body, 'email');
  const password = requireStringField(body, 'password');
  const { token, profile } = await ctx.service.register(email, password, body.profile);
  return { token, profile };
}

export async function loginUser(
  ctx: AppContext,
  body: Record<string, unknown>,
): Promise<AuthPayload> {
  const email = requireStringField(body, 'email');
  const password = requireStringField(body, 'password');
  const { id, token, profile } = await ctx.service.login(email, password);
  ctx.sessions.clearSession(id);
  return { token, profile };
}

export async function createEvalToken(
  ctx: AppContext,
  body: Record<string, unknown>,
): Promise<AuthPayload> {
  const { token, profile } = await ctx.service.createEvalToken(body);
  return { token, profile };
}

const NOT_IN_GROUP_MESSAGE = 'You are not in an active shared order.';

export async function createGroup(
  ctx: AppContext,
  uid: string,
): Promise<GroupTokenPayload> {
  if (await ctx.groups.membership(uid)) {
    throw new HttpError(403, 'Leave your current group before creating a group.');
  }
  ctx.locks.assertIdle(uid, [uid]);
  return ctx.groups.create(uid);
}

export async function revokeGroup(ctx: AppContext, uid: string): Promise<AckPayload> {
  if (await ctx.groups.membership(uid)) {
    throw new HttpError(403, 'Only the host can disable a shared group link.');
  }
  if (!(await ctx.groups.groupCode(uid))) {
    throw new HttpError(400, NOT_IN_GROUP_MESSAGE);
  }
  ctx.locks.assertIdle(uid, [uid]);
  return ctx.groups.revoke(uid);
}

export async function joinGroup(
  ctx: AppContext,
  uid: string,
  body: Record<string, unknown>,
): Promise<GroupJoinResult> {
  const token = requireStringField(body, 'token');
  if (body.switch_host !== undefined && typeof body.switch_host !== 'boolean') {
    throw new HttpError(400, 'Field "switch_host" must be a boolean');
  }
  const oldOwner = await ctx.groups.activeOwner(uid);
  const targetOwner = await ctx.groups.requireGroupOwner(token);
  ctx.locks.assertIdle(uid, [oldOwner, targetOwner]);
  const result = await ctx.groups.join(token, uid, body.switch_host === true);
  if (result.shared_role === 'participant') ctx.sessions.clearSession(uid);
  return result;
}

export async function leaveGroup(ctx: AppContext, uid: string): Promise<AckPayload> {
  const member = await ctx.groups.membership(uid);
  const owner = await ctx.groups.activeOwner(uid);
  if (!member && !owner) {
    throw new HttpError(400, NOT_IN_GROUP_MESSAGE);
  }
  ctx.locks.assertIdle(uid, [owner]);
  await ctx.groups.leave(uid);
  ctx.sessions.clearSession(uid);
  return { ok: true };
}

export async function approveGroupBudget(
  ctx: AppContext,
  uid: string,
): Promise<BudgetApprovalPayload> {
  const member = await ctx.groups.membership(uid);
  if (!member) {
    throw new HttpError(400, NOT_IN_GROUP_MESSAGE);
  }
  return ctx.locks.withLock(uid, [member.owner], async () =>
    ctx.groups.approveParticipantBudget(uid),
  );
}

export async function resetChat(ctx: AppContext, uid: string): Promise<AckPayload> {
  ctx.locks.assertIdle(uid, [await ctx.groups.activeOwner(uid)]);
  await ctx.service.invalidatePreviews(uid);
  ctx.sessions.clearSession(uid);
  return { ok: true };
}

export async function rejectPreview(
  ctx: AppContext,
  uid: string,
  body: Record<string, unknown>,
): Promise<PreviewRejectionPayload> {
  const previewId = requireStringField(body, 'preview_id');
  const owner = await ctx.groups.activeOwner(uid);
  return ctx.locks.withLock(uid, [owner], async () => {
    const activeService = await orderingServiceFor(ctx, uid);
    const rejected = await activeService.reject(uid, previewId);
    ctx.sessions.clearSession(uid);
    return rejected;
  });
}

export function profilePayload(user: AuthenticatedUser): Profile {
  return user.profile;
}

export async function updateProfile(
  ctx: AppContext,
  uid: string,
  body: unknown,
): Promise<Profile> {
  ctx.locks.assertIdle(uid, [await ctx.groups.activeOwner(uid)]);
  const updated = await ctx.service.setProfile(uid, body);
  ctx.conversations.clearPendingPreview(uid);
  return updated;
}

export function orderPreferencesPayload(
  ctx: AppContext,
  uid: string,
  restaurant?: string,
): Promise<OrderPreferences> {
  return ctx.service.orderPreferences(uid, restaurant);
}

/**
 * Run one chat turn for either transport: one lock per user/group, the active
 * ordering service, host group completion, then `error`/`done` SSE events.
 * Lock contention before the turn starts still throws so the caller can answer
 * with a JSON 409.
 */
export async function runChatTurn(
  ctx: AppContext,
  uid: string,
  message: string,
  emit: Emit,
  signal: AbortSignal,
): Promise<TurnOutcome> {
  const groupOwner = await ctx.groups.activeOwner(uid);
  return ctx.locks.withLock(uid, [groupOwner], async () => {
    try {
      const activeService = await orderingServiceFor(ctx, uid);
      const outcome = await ctx.conversations.turn(activeService, uid, message, emit, { signal });
      if (outcome.placedOrder && outcome.orderId) {
        await completeHostGroupOrder(ctx, uid, outcome.orderId);
      } else if (outcome.placedOrder) {
        await ctx.groups.revoke(uid);
      }
      return outcome;
    } catch (error) {
      if (!signal.aborted) {
        emit('error', describeError(error, 'chat'));
      }
      return { placedOrder: false };
    } finally {
      if (!signal.aborted) {
        emit('done', {});
      }
    }
  });
}

/** Client-facing message for a thrown value; internal details go to the log only. */
export function describeError(error: unknown, context: string): string {
  const { message, detail } = classifyError(error);
  if (detail !== null) console.error(`[${context}] Unexpected error: ${detail}`);
  return message;
}
