import { isPreview, type OrderingService, type PlaceResult, type Preview } from '../commerce.js';
import { isOverBudget } from '../catalog.js';
import { isPlainObject } from '../errors.js';
import { STRICT_YES_PATTERN } from '../order-model.js';
import {
  chat,
  describeClientError,
  type ChatOptions,
  type Emit,
  type StreamEventMap,
  type StreamEventType,
  type ToolResultEvent,
} from './agent.js';
import { tryHandleOrderCommand } from './order-requests.js';
import { findRequestedAllergen } from './safe-text.js';
import { SessionStore, type PendingPreview } from './session.js';

export type AgentRunner = (
  service: OrderingService,
  uid: string,
  message: string,
  emit: Emit,
  options?: ChatOptions,
) => Promise<void>;

export type TurnOutcome = {
  placedOrder: boolean;
  orderId?: string;
};

type TurnPreviewState = {
  candidate: Preview | undefined;
  sawPreview: boolean;
  cartChanged: boolean;
  changedAfterPreview: boolean;
  assistantText: string;
};

const SET_CART_ITEM_TOOL = 'set_cart_item';
const NO_PATTERN =
  /^\s*(?:no|nope|cancel|cancel (?:it|the order|the review)|do not (?:place|order)|don'?t (?:place|order)|nahi|nahin|\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)[.!\u0964\s]*$/i;
const OPEN_ORDER_PATTERN =
  /^(?:please )?(?:order (?:me )?something|order something for me|kuch order kar do)[.!?\u0964\s]*$/i;
const DANGLING_END_PATTERN = /(?:[,;:]|\b(?:but|and|however|so))\s*$/i;

function hasErrorField(value: unknown): boolean {
  return isPlainObject(value) && Boolean(value.error);
}

/**
 * Track the preview state of one agent turn. The review is published only after
 * the turn succeeds, and any successful cart edit invalidates an earlier preview.
 */
function trackToolResult(
  state: TurnPreviewState,
  payload: ToolResultEvent,
  clearPendingPreview: () => void,
): boolean {
  if (payload.name === 'preview_order' && isPreview(payload.result)) {
    state.candidate = payload.result;
    state.sawPreview = true;
    state.changedAfterPreview = false;
    return true;
  }
  if (payload.name === SET_CART_ITEM_TOOL && !hasErrorField(payload.result)) {
    clearPendingPreview();
    state.candidate = undefined;
    state.cartChanged = true;
    if (state.sawPreview) state.changedAfterPreview = true;
  }
  return false;
}

function formatConfirmationPrompt(preview: Preview, style: 'full' | 'brief'): string {
  if (preview.next_approval === 'approve_budget') {
    const highValueSuffix = preview.second_confirmation_required
      ? ' A second confirmation will be required.'
      : '';
    return `This exceeds your \u20b9${preview.budget} budget. Say \u201cyes\u201d to allow this total; you will still need to confirm the order.${highValueSuffix}`;
  }
  if (preview.next_approval === 'confirm_again') {
    return 'Say \u201cyes\u201d to confirm this order again.';
  }
  const basePrompt =
    style === 'full'
      ? 'Say \u201cyes\u201d to order, or say no to cancel.'
      : 'Say \u201cyes\u201d to place it.';
  const highValueSuffix =
    preview.next_approval === 'confirm_order' ? ' A second confirmation will be required.' : '';
  return `${basePrompt}${highValueSuffix}`;
}

function formatPreviewSummary(pending: PendingPreview): string {
  const preview = pending.preview;
  const items = preview.items.map(item => `${item.qty} \u00d7 ${item.name} (\u20b9${item.qty * item.price})`).join(', ');
  const prompt = formatConfirmationPrompt(preview, 'full');
  return `\n\nOrder preview: ${items}. Total \u20b9${preview.total}; estimated ${preview.eta_minutes} minutes. ${prompt}`;
}

export class Conversation {
  private readonly sessions: SessionStore;

  constructor(
    private readonly runAgent: AgentRunner = chat,
    sessions?: SessionStore,
  ) {
    this.sessions = sessions ?? new SessionStore();
  }

  notePreview(uid: string, preview: Preview): void {
    this.sessions.touchSession(uid).pending = { preview };
  }

  clearPendingPreview(uid: string): void {
    this.sessions.clearPendingPreview(uid);
  }

  syncPendingAfterPlace(uid: string, previewId: string, result: PlaceResult): void {
    if (result.outcome === 'placed') {
      this.sessions.rememberOrder(uid, result.order_id);
      return;
    }
    const session = this.sessions.peekSession(uid);
    const current = session?.pending;
    if (!session || !current || current.preview.preview_id !== previewId) return;
    session.pending = { preview: { ...current.preview, next_approval: result.next_approval } };
  }

  private async handlePendingReply(
    service: OrderingService,
    uid: string,
    message: string,
    current: PendingPreview,
    emit: Emit,
  ): Promise<{ handled: boolean; placedOrder: boolean; orderId?: string }> {
    if (STRICT_YES_PATTERN.test(message)) {
      try {
        const approval = current.preview.next_approval === 'confirm_again' ? 'approve again' : 'approve';
        const result = await service.place(uid, current.preview.preview_id, approval);
        if (result.outcome === 'budget_approved') {
          const preview = { ...current.preview, next_approval: result.next_approval };
          this.sessions.touchSession(uid).pending = { preview };
          const reply = `Okay, this cart can exceed your \u20b9${preview.budget} budget. Please review and confirm the order separately.`;
          emit('confirmation', { preview, budget_approved: true });
          emit('text', reply);
          this.sessions.recordExternalTurn(uid, message, reply);
          return { handled: true, placedOrder: false };
        }
        if (result.outcome === 'second_confirmation_required') {
          const preview = { ...current.preview, next_approval: result.next_approval };
          this.sessions.touchSession(uid).pending = { preview };
          const reply = `This order totals \u20b9${preview.total}. Please confirm a second time to place it.`;
          emit('confirmation', { preview, second: true });
          emit('text', reply);
          this.sessions.recordExternalTurn(uid, message, reply);
          return { handled: true, placedOrder: false };
        }
        this.sessions.rememberOrder(uid, result.order_id);
        emit('order', result);
        emit('text', 'Your order has been placed.');
        return { handled: true, placedOrder: true, orderId: result.order_id };
      } catch (error) {
        this.clearPendingPreview(uid);
        const reason = describeClientError(error, 'order placement');
        const reply = `Order not placed: ${reason}. Please review the cart again.`;
        emit('error', reply);
        this.sessions.recordExternalTurn(uid, message, reply);
        return { handled: true, placedOrder: false };
      }
    }

    if (NO_PATTERN.test(message)) {
      this.sessions.clearSession(uid);
      try {
        await service.reject(uid, current.preview.preview_id);
      } catch {
        // Preview may already be expired or invalidated.
      }
      emit('review_cancelled', {});
      emit('text', 'Okay, the preview was cancelled. No order was placed.');
      return { handled: true, placedOrder: false };
    }

    // A different message ends the yes/no exchange. The service still verifies any button approval.
    this.clearPendingPreview(uid);
    return { handled: false, placedOrder: false };
  }

  private async handleDirectOrderCommand(
    service: OrderingService,
    uid: string,
    message: string,
    emit: Emit,
  ): Promise<boolean> {
    try {
      const request = await tryHandleOrderCommand(service, uid, message);
      if (!request) return false;
      if (request.preview) {
        const preview = request.preview;
        this.notePreview(uid, preview);
        emit('tool_result', { name: 'preview_order', result: preview });
        const items = preview.items.map(item => `${item.qty} \u00d7 ${item.name}`).join(', ');
        const prompt = formatConfirmationPrompt(preview, 'brief');
        const label = request.usualRestaurant ? `your usual from ${request.usualRestaurant}` : 'your last order';
        emit('text', `I rebuilt ${label} for review: ${items}. Total \u20b9${preview.total}. ${prompt}`);
        return true;
      }
      if (request.cancelled) this.sessions.clearSession(uid);
      emit('text', request.reply);
      return true;
    } catch (error) {
      emit('error', describeClientError(error, 'order command'));
      return true;
    }
  }

  private async finalizeTurnPreview(
    service: OrderingService,
    uid: string,
    state: TurnPreviewState,
    emit: Emit,
  ): Promise<void> {
    let finalPreview = state.candidate;
    const cart = await service.cart(uid);
    const budget = (await service.profile(uid)).budget;
    const overBudget = isOverBudget(cart.total, budget);
    const needsAutoPreview =
      cart.items.length > 0 &&
      (state.changedAfterPreview ||
        (!finalPreview && state.cartChanged && overBudget && service.groupMode !== 'participant'));

    if (needsAutoPreview) {
      try {
        finalPreview = await service.preview(uid);
        emit('tool', { name: 'preview_order', args: {}, automatic: true });
      } catch (error) {
        const reason = describeClientError(error, 'auto preview');
        emit('error', `The cart changed and a new preview could not be created: ${reason}`);
      }
    }

    if (finalPreview) {
      this.notePreview(uid, finalPreview);
      emit('tool_result', { name: 'preview_order', result: finalPreview });
    }

    const pending = this.sessions.peekSession(uid)?.pending;
    if (pending) {
      emit('text', formatPreviewSummary(pending));
    } else if (DANGLING_END_PATTERN.test(state.assistantText)) {
      emit('text', ' I couldn\u2019t finish that answer. Please try rephrasing your request.');
    }
  }

  async turn(
    service: OrderingService,
    uid: string,
    message: string,
    emit: Emit,
    options?: ChatOptions,
  ): Promise<TurnOutcome> {
    const signal = options?.signal;
    const current = this.sessions.peekSession(uid)?.pending;
    if (current) {
      const outcome = await this.handlePendingReply(service, uid, message, current, emit);
      if (outcome.handled) return { placedOrder: outcome.placedOrder, orderId: outcome.orderId };
    }

    if (await this.handleDirectOrderCommand(service, uid, message, emit)) {
      return { placedOrder: false };
    }

    if (OPEN_ORDER_PATTERN.test(message.trim())) {
      const reply = 'What kind of food would you like, and how much should I spend?';
      emit('text', reply);
      this.sessions.recordExternalTurn(uid, message, reply);
      return { placedOrder: false };
    }

    const conflict = findRequestedAllergen(service.getCatalog(), await service.profile(uid), message);
    if (conflict) {
      const reply = `Your profile lists an allergy to ${conflict.allergen}, which is listed for ${conflict.dish} in the dataset. I can\u2019t add that dish. Would you like a different option? Dataset labels do not guarantee allergen safety.`;
      emit('text', reply);
      this.sessions.recordExternalTurn(uid, message, reply);
      return { placedOrder: false };
    }

    const state: TurnPreviewState = {
      candidate: undefined,
      sawPreview: false,
      cartChanged: false,
      changedAfterPreview: false,
      assistantText: '',
    };

    // Do not publish or enable a review until the agent turn completes
    // successfully: the handlers only record candidates for finalizeTurnPreview.
    const handlers: { [K in StreamEventType]: (value: StreamEventMap[K]) => void } = {
      text: value => {
        state.assistantText += value;
        emit('text', value);
      },
      tool_result: value => {
        const suppressed = trackToolResult(state, value, () => this.clearPendingPreview(uid));
        if (!suppressed) emit('tool_result', value);
      },
      notice: value => emit('notice', value),
      error: value => emit('error', value),
      usage: value => emit('usage', value),
      tool: value => emit('tool', value),
      confirmation: value => emit('confirmation', value),
      order: value => emit('order', value),
      review_cancelled: value => emit('review_cancelled', value),
      done: value => emit('done', value),
    };
    const forward = <K extends StreamEventType>(type: K, value: StreamEventMap[K]): void => {
      handlers[type](value);
    };

    try {
      await this.runAgent(service, uid, message, forward, {
        ...options,
        sessions: options?.sessions ?? this.sessions,
      });
      signal?.throwIfAborted();
    } catch (error) {
      if (state.candidate) {
        try {
          await service.reject(uid, state.candidate.preview_id);
        } catch {
          // Ignore cleanup failure when rejecting an unpublished preview.
        }
      }
      throw error;
    }

    await this.finalizeTurnPreview(service, uid, state, emit);
    return { placedOrder: false };
  }
}
