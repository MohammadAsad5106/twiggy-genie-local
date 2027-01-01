import { isOverBudget } from '../catalog.js';
import type { Cart } from '../commerce.js';
import type { Queryable } from '../db.js';
import { HttpError } from '../errors.js';
import { GroupLinkedStore } from './group-linked-store.js';

export type BudgetSource = 'participant' | 'host' | 'both';

export type ParticipantBudgetApproval = {
  required: boolean;
  approved: boolean;
  cart_total: number;
  budget_limit: number;
  budget_source: BudgetSource;
  over_amount: number;
};

export type PendingBudgetApproval = {
  over_amount: number;
  budget_limit: number;
  budget_source: BudgetSource;
  cart_total: number;
};

type BudgetApprovalRow = {
  token_hash: string;
  participant_id: string;
  required_total: number | string;
  budget_limit: number | string;
  budget_source: string;
  approved_at: number | string | null;
  updated_at: number | string;
};

type OverBudget = { budget_limit: number; budget_source: BudgetSource; over_amount: number };

const APPROVAL_COLUMNS =
  'token_hash, participant_id, required_total, budget_limit, budget_source, approved_at, updated_at';

export function evaluateOverBudget(
  total: number,
  hostBudget: number | null | undefined,
  participantBudget: number | null | undefined,
): OverBudget | null {
  const hostLimit = hostBudget != null && isOverBudget(total, hostBudget) ? hostBudget : null;
  const participantLimit =
    participantBudget != null && isOverBudget(total, participantBudget) ? participantBudget : null;
  if (hostLimit !== null && participantLimit !== null) {
    const limit = Math.min(hostLimit, participantLimit);
    return { budget_limit: limit, budget_source: 'both', over_amount: total - limit };
  }
  if (participantLimit !== null) {
    return {
      budget_limit: participantLimit,
      budget_source: 'participant',
      over_amount: total - participantLimit,
    };
  }
  if (hostLimit !== null) {
    return {
      budget_limit: hostLimit,
      budget_source: 'host',
      over_amount: total - hostLimit,
    };
  }
  return null;
}

/**
 * Over-budget consent for participants in a shared cart. One row per
 * (group link, participant) records the cart total that was last approved; a
 * row without `approved_at` (or a cart that grew past it) blocks the host from
 * placing the order until the participant approves again.
 */
export class GroupBudgetApprovalStore extends GroupLinkedStore {
  async initSchema(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS group_budget_approvals (
        token_hash TEXT NOT NULL REFERENCES group_orders(token_hash) ON DELETE CASCADE,
        participant_id TEXT NOT NULL,
        required_total INTEGER NOT NULL,
        budget_limit INTEGER NOT NULL,
        budget_source TEXT NOT NULL,
        approved_at BIGINT,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (token_hash, participant_id)
      )
    `);
  }

  private async loadApproval(
    q: Queryable,
    tokenHash: string,
    participantId: string,
  ): Promise<BudgetApprovalRow | null> {
    const { rows } = await q.query<BudgetApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS} FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2`,
      [tokenHash, participantId],
    );
    return rows[0] ?? null;
  }

  private async loadApprovalsForGroup(q: Queryable, tokenHash: string): Promise<BudgetApprovalRow[]> {
    const { rows } = await q.query<BudgetApprovalRow>(
      `SELECT ${APPROVAL_COLUMNS} FROM group_budget_approvals WHERE token_hash = $1`,
      [tokenHash],
    );
    return rows;
  }

  private async deleteApproval(q: Queryable, tokenHash: string, participantId: string): Promise<void> {
    await q.query(
      'DELETE FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
      [tokenHash, participantId],
    );
  }

  private async deleteApprovalsForGroup(q: Queryable, tokenHash: string): Promise<void> {
    await q.query('DELETE FROM group_budget_approvals WHERE token_hash = $1', [tokenHash]);
  }

  async deleteForParticipant(q: Queryable, participantUid: string): Promise<void> {
    await q.query('DELETE FROM group_budget_approvals WHERE participant_id = $1', [participantUid]);
  }

  /** Host cart plus its current over-budget verdict for one participant. */
  private async currentOverBudget(
    hostUid: string,
    participantUid: string,
  ): Promise<{ cart: Cart; over: OverBudget | null }> {
    const [cart, hostProfile, participantProfile] = await Promise.all([
      this.service.cart(hostUid),
      this.service.profile(hostUid),
      this.service.profile(participantUid),
    ]);
    const over = cart.items.length
      ? evaluateOverBudget(cart.total, hostProfile.budget, participantProfile.budget)
      : null;
    return { cart, over };
  }

  /** Keep the approval row in step when a participant edits the shared cart. */
  async syncAfterParticipantEdit(
    hostUid: string,
    participantUid: string,
    newTotal: number,
    increased: boolean,
  ): Promise<void> {
    const member = await this.links.membershipRow(this.db, participantUid);
    if (!member || member.owner_id !== hostUid) return;
    const [hostProfile, participantProfile] = await Promise.all([
      this.service.profile(hostUid),
      this.service.profile(participantUid),
    ]);
    const over = evaluateOverBudget(newTotal, hostProfile.budget, participantProfile.budget);
    if (!over) {
      await this.deleteApproval(this.db, member.token_hash, participantUid);
      return;
    }
    const now = this.now();
    if (increased) {
      await this.db.query(
        `INSERT INTO group_budget_approvals (token_hash, participant_id, required_total, budget_limit, budget_source, approved_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NULL, $6)
         ON CONFLICT (token_hash, participant_id) DO UPDATE SET
           required_total = EXCLUDED.required_total,
           budget_limit = EXCLUDED.budget_limit,
           budget_source = EXCLUDED.budget_source,
           approved_at = NULL,
           updated_at = EXCLUDED.updated_at`,
        [member.token_hash, participantUid, newTotal, over.budget_limit, over.budget_source, now],
      );
      return;
    }
    const existing = await this.loadApproval(this.db, member.token_hash, participantUid);
    if (!existing) return;
    await this.db.query(
      'UPDATE group_budget_approvals SET required_total = $1, budget_limit = $2, budget_source = $3, updated_at = $4 WHERE token_hash = $5 AND participant_id = $6',
      [newTotal, over.budget_limit, over.budget_source, now, member.token_hash, participantUid],
    );
  }

  async forParticipant(participantUid: string): Promise<ParticipantBudgetApproval | null> {
    const member = await this.links.membershipRow(this.db, participantUid);
    if (!member) return null;
    const row = await this.loadApproval(this.db, member.token_hash, participantUid);
    if (!row) return null;
    const { cart, over } = await this.currentOverBudget(member.owner_id, participantUid);
    if (!over) {
      await this.deleteApproval(this.db, member.token_hash, participantUid);
      return null;
    }
    return {
      required: true,
      approved: row.approved_at != null && cart.total <= Number(row.required_total),
      cart_total: cart.total,
      budget_limit: over.budget_limit,
      budget_source: over.budget_source,
      over_amount: over.over_amount,
    };
  }

  async approve(participantUid: string): Promise<{ ok: true; budget_approval: ParticipantBudgetApproval }> {
    const member = await this.links.membershipRow(this.db, participantUid);
    if (!member) {
      throw new HttpError(400, 'You are not in an active shared order.');
    }
    if (!(await this.loadApproval(this.db, member.token_hash, participantUid))) {
      throw new HttpError(400, 'No over-budget approval is pending for you.');
    }
    const { cart, over } = await this.currentOverBudget(member.owner_id, participantUid);
    if (!over) {
      await this.deleteApproval(this.db, member.token_hash, participantUid);
      throw new HttpError(400, 'The cart is no longer over budget.');
    }
    const now = this.now();
    await this.db.query(
      'UPDATE group_budget_approvals SET approved_at = $1, required_total = $2, budget_limit = $3, budget_source = $4, updated_at = $1 WHERE token_hash = $5 AND participant_id = $6',
      [now, cart.total, over.budget_limit, over.budget_source, member.token_hash, participantUid],
    );
    return {
      ok: true,
      budget_approval: {
        required: true,
        approved: true,
        cart_total: cart.total,
        budget_limit: over.budget_limit,
        budget_source: over.budget_source,
        over_amount: over.over_amount,
      },
    };
  }

  async pending(hostUid: string): Promise<PendingBudgetApproval[]> {
    const tokenHash = await this.links.activeTokenHashWith(this.db, hostUid);
    if (!tokenHash) return [];
    const rows = await this.loadApprovalsForGroup(this.db, tokenHash);
    if (!rows.length) return [];
    const [cart, hostProfile] = await Promise.all([
      this.service.cart(hostUid),
      this.service.profile(hostUid),
    ]);
    if (!cart.items.length) {
      await this.deleteApprovalsForGroup(this.db, tokenHash);
      return [];
    }
    const pending: PendingBudgetApproval[] = [];
    for (const row of rows) {
      let participantBudget: number | null | undefined;
      try {
        participantBudget = (await this.service.profile(row.participant_id)).budget;
      } catch (error) {
        // Fail closed: an unreadable participant must never look like "no pending approval".
        console.error(`[group] Failed to read budget for participant ${row.participant_id}`, error);
        throw new HttpError(500, 'Could not verify pending budget approvals. Try again.', { cause: error });
      }
      const over = evaluateOverBudget(cart.total, hostProfile.budget, participantBudget);
      if (!over) {
        await this.deleteApproval(this.db, tokenHash, row.participant_id);
        continue;
      }
      const approved = row.approved_at != null && cart.total <= Number(row.required_total);
      if (!approved) {
        pending.push({
          over_amount: over.over_amount,
          budget_limit: over.budget_limit,
          budget_source: over.budget_source,
          cart_total: cart.total,
        });
      }
    }
    return pending;
  }

  async assertNonePending(hostUid: string): Promise<void> {
    const pending = await this.pending(hostUid);
    if (!pending.length) return;
    const worst = pending.reduce((a, b) => (b.over_amount > a.over_amount ? b : a));
    throw new HttpError(
      409,
      `Waiting for participant approval: items exceed the ₹${worst.budget_limit} budget by ₹${worst.over_amount}. The participant must approve from their side before you can place this order.`,
    );
  }
}
