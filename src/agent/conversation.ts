import { isPreview, type OrderingService, type PlaceResult, type Preview } from '../commerce.js';
import { isPlainObject } from '../http/errors.js';
import { chat, type ChatOptions, type Emit } from './agent.js';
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
  cartChanged: boolean;
  changedAfterPreview: boolean;
  assistantText: string;
};

const YES_PATTERN =
  /^\s*(?:yes|yep|yeah|confirm|place (?:it|the order)|go ahead|approve|yes please|confirm again|haan|han|haan ji|\u0939\u093e\u0901|\u0939\u093e\u0902|\u091c\u0940 \u0939\u093e\u0901|\u091c\u0940 \u0939\u093e\u0902)[.!\u0964\s]*$/i;
const NO_PATTERN =
  /^\s*(?:no|nope|cancel|cancel (?:it|the order|the review)|do not (?:place|order)|don'?t (?:place|order)|nahi|nahin|\u0928\u0939\u0940\u0902|\u0928\u0939\u0940)[.!\u0964\s]*$/i;
const OPEN_ORDER_PATTERN =
  /^(?:please )?(?:order (?:me )?something|order something for me|kuch order kar do)[.!?\u0964\s]*$/i;
const DANGLING_END_PATTERN = /(?:[,;:]|\b(?:but|and|however|so))\s*$/i;

function hasErrorField(value: unknown): boolean {
  return isPlainObject(value) && Boolean(value.error);
}

function formatConfirmationPrompt(preview: Preview, budgetApproved: boolean, style: 'full' | 'brief'): string {
  const highValueSuffix = preview.second_confirmation_required
    ? ' A second confirmation will be required.'
    : '';
  if (preview.over_budget && !budgetApproved) {
    return `This exceeds your \u20b9${preview.budget} budget. Say \u201cyes\u201d to allow this total; you will still need to confirm the order.${highValueSuffix}`;
  }
  const basePrompt =
    style === 'full'
      ? 'Say \u201cyes\u201d or \u201chaan\u201d to order, or say no to cancel.'
      : 'Say \u201cyes\u201d to place it.';
  return `${basePrompt}${highValueSuffix}`;
}

function formatPreviewSummary(pending: PendingPreview): string {
  const preview = pending.preview;
  const items = preview.items.map(item => `${item.qty} \u00d7 ${item.name} (\u20b9${item.qty * item.price})`).join(', ');
  const prompt = formatConfirmationPrompt(preview, Boolean(pending.budgetApproved), 'full');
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
    this.sessions.touchSession(uid).pending = { preview, awaitingSecondConfirmation: false };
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
    if (result.outcome === 'budget_approved') {
      session.pending = { ...current, budgetApproved: true };
    } else if (result.outcome === 'second_confirmation_required') {
      session.pending = { ...current, awaitingSecondConfirmation: true };
    } else {
      this.clearPendingPreview(uid);
    }
  }

  private async handlePendingReply(
    service: OrderingService,
    uid: string,
    message: string,
    current: PendingPreview,
    emit: Emit,
  ): Promise<{ handled: boolean; placedOrder: boolean; orderId?: string }> {
    if (YES_PATTERN.test(message)) {
      try {
        const approval = current.awaitingSecondConfirmation ? 'approve again' : 'approve';
        const result = await service.place(uid, current.preview.preview_id, approval);
        if (result.outcome === 'budget_approved') {
          this.sessions.touchSession(uid).pending = { ...current, budgetApproved: true };
          const reply = `Okay, this cart can exceed your \u20b9${current.preview.budget} budget. Please review and confirm the order separately.`;
          emit('confirmation', { preview: current.preview, budget_approved: true });
          emit('text', reply);
          this.sessions.recordExternalTurn(uid, message, reply);
          return { handled: true, placedOrder: false };
        }
        if (result.outcome === 'second_confirmation_required') {
          this.sessions.touchSession(uid).pending = { ...current, awaitingSecondConfirmation: true };
          const reply = `This order totals \u20b9${current.preview.total}. Please confirm a second time to place it.`;
          emit('confirmation', { preview: current.preview, second: true });
          emit('text', reply);
          this.sessions.recordExternalTurn(uid, message, reply);
          return { handled: true, placedOrder: false };
        }
        this.sessions.rememberOrder(uid, result.order_id);
        emit('order', result);
        emit('text', 'Your simulated order has been placed.');
        return { handled: true, placedOrder: true, orderId: result.order_id };
      } catch (error) {
        this.clearPendingPreview(uid);
        const detail = error instanceof Error ? error.message : String(error);
        const reply = `Order not placed: ${detail}. Please review the cart again.`;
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
        const prompt = formatConfirmationPrompt(preview, false, 'brief');
        const label = request.usualRestaurant ? `your usual from ${request.usualRestaurant}` : 'your last order';
        emit('text', `I rebuilt ${label} for review: ${items}. Total \u20b9${preview.total}. ${prompt}`);
        return true;
      }
      if (request.cancelled) this.sessions.clearSession(uid);
      emit('text', request.reply);
      return true;
    } catch (error) {
      emit('error', error instanceof Error ? error.message : 'Could not retrieve that order.');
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
    const overBudget = budget != null && cart.total > budget;
    const needsAutoPreview =
      cart.items.length > 0 &&
      (state.changedAfterPreview ||
        (!finalPreview && state.cartChanged && overBudget && service.groupMode !== 'participant'));

    if (needsAutoPreview) {
      try {
        finalPreview = await service.preview(uid);
        emit('tool', { name: 'preview_order', args: {}, automatic: true });
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'Please review your cart.';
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
    signal?: AbortSignal,
  ): Promise<TurnOutcome> {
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

    let sawPreview = false;
    const state: TurnPreviewState = {
      candidate: undefined,
      cartChanged: false,
      changedAfterPreview: false,
      assistantText: '',
    };

    try {
      await this.runAgent(
        service,
        uid,
        message,
        ((type, value) => {
          // Do not publish or enable a review until the agent turn completes successfully.
          if (type === 'tool_result') {
            const payload = value as { name: string; result: unknown };
            if (payload.name === 'preview_order' && isPreview(payload.result)) {
              state.candidate = payload.result;
              sawPreview = true;
              state.changedAfterPreview = false;
              return;
            }
            if (payload.name === 'add_to_cart' && !hasErrorField(payload.result)) {
              this.clearPendingPreview(uid);
              state.candidate = undefined;
              state.cartChanged = true;
              if (sawPreview) state.changedAfterPreview = true;
            }
          }
          if (type === 'text') state.assistantText += value as string;
          emit(type, value);
        }) as Emit,
        { signal, sessions: this.sessions },
      );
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
