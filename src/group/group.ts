import type { MenuResult, SearchQuery, SearchResult } from '../catalog.js';
import type { Cart, Clock, CommerceService } from '../commerce.js';
import type { Database } from '../db.js';
import { lazyInit } from '../init.js';
import {
  GroupBudgetApprovalStore,
  type ParticipantBudgetApproval,
  type PendingBudgetApproval,
} from './group-budget-approvals.js';
import { GroupLinkStore, type GroupJoinResult, type GroupMembership } from './group-links.js';
import { GroupPlacedOrderStore, type GroupCompletionResult, type SharedPlacedOrder } from './group-placed-orders.js';
import { GroupSharedCart } from './group-shared-cart.js';

export type {
  BudgetSource,
  ParticipantBudgetApproval,
  PendingBudgetApproval,
} from './group-budget-approvals.js';
export type { GroupJoinResult, GroupMembership } from './group-links.js';
export type { GroupCompletionResult, SharedPlacedOrder } from './group-placed-orders.js';

/**
 * Shared group ordering. Composes group links/membership, placed shared orders,
 * over-budget approvals and participant cart edits behind one store so callers
 * import a single entry point.
 */
export class GroupOrderStore {
  private readonly links: GroupLinkStore;
  private readonly approvals: GroupBudgetApprovalStore;
  private readonly placedOrders: GroupPlacedOrderStore;
  private readonly sharedCart: GroupSharedCart;
  readonly init: () => Promise<void>;

  constructor(
    service: CommerceService,
    private readonly db: Database,
    options: { now?: Clock } = {},
  ) {
    const now = options.now;
    this.links = new GroupLinkStore(service, db, { now });
    this.approvals = new GroupBudgetApprovalStore(service, this.links, db, { now });
    this.placedOrders = new GroupPlacedOrderStore(service, this.links, db, { now });
    this.sharedCart = new GroupSharedCart(service, this.links, this.approvals);
    this.init = lazyInit(async () => {
      await this.links.initSchema();
      await this.placedOrders.initSchema();
      await this.approvals.initSchema();
    });
  }

  async create(hostUid: string): Promise<{ token: string; expires: number }> {
    await this.init();
    return this.links.create(hostUid);
  }

  async revoke(hostUid: string): Promise<{ ok: true }> {
    await this.init();
    return this.links.revoke(hostUid);
  }

  async completeWithOrder(hostUid: string, orderId: string): Promise<GroupCompletionResult> {
    await this.init();
    return this.placedOrders.completeWithOrder(hostUid, orderId);
  }

  async participantIdsForOrder(
    orderId: string,
  ): Promise<Array<{ participantId: string; ownerId: string; groupCode: string }>> {
    await this.init();
    return this.placedOrders.participantIdsForOrder(orderId);
  }

  async sharedOrderAccess(
    participantUid: string,
    orderId: string,
  ): Promise<{ ownerId: string; groupCode: string } | null> {
    await this.init();
    return this.placedOrders.sharedOrderAccess(participantUid, orderId);
  }

  async activePlacedOrderRefsForParticipant(
    participantUid: string,
  ): Promise<Array<{ orderId: string; ownerId: string; groupCode: string }>> {
    await this.init();
    return this.placedOrders.activePlacedOrderRefsForParticipant(participantUid);
  }

  async latestPlacedOrderForParticipant(participantUid: string): Promise<SharedPlacedOrder | null> {
    await this.init();
    return this.placedOrders.latestPlacedOrderForParticipant(participantUid);
  }

  async membership(participantUid: string): Promise<GroupMembership | null> {
    await this.init();
    return this.links.membership(participantUid);
  }

  async groupCode(hostUid: string): Promise<string | null> {
    await this.init();
    return this.links.groupCode(hostUid);
  }

  async activeOwner(uid: string): Promise<string | null> {
    await this.init();
    return this.links.activeOwner(uid);
  }

  async requireGroupOwner(token: string): Promise<string> {
    await this.init();
    return this.links.requireGroupOwner(token);
  }

  async requireMatchingCity(hostUid: string, participantUid: string): Promise<string> {
    await this.init();
    return this.links.requireMatchingCity(hostUid, participantUid);
  }

  async join(token: string, uid: string, switchHost = false): Promise<GroupJoinResult> {
    await this.init();
    return this.links.join(token, uid, switchHost);
  }

  async leave(participantUid: string): Promise<{ ok: true }> {
    await this.init();
    await this.db.transaction(async tx => {
      await this.links.removeMember(tx, participantUid);
      await this.approvals.deleteForParticipant(tx, participantUid);
    });
    return { ok: true };
  }

  async searchForParticipant(
    hostUid: string,
    participantUid: string,
    query: SearchQuery = {},
  ): Promise<SearchResult[]> {
    await this.init();
    return this.sharedCart.searchForParticipant(hostUid, participantUid, query);
  }

  async menuForParticipant(
    hostUid: string,
    participantUid: string,
    restaurantId: string,
  ): Promise<MenuResult> {
    await this.init();
    return this.sharedCart.menuForParticipant(hostUid, participantUid, restaurantId);
  }

  async setCartItem(
    hostUid: string,
    participantUid: string,
    dishId: string,
    quantity: number,
  ): Promise<Cart> {
    await this.init();
    return this.sharedCart.setCartItem(hostUid, participantUid, dishId, quantity);
  }

  async budgetApprovalForParticipant(participantUid: string): Promise<ParticipantBudgetApproval | null> {
    await this.init();
    return this.approvals.forParticipant(participantUid);
  }

  async approveParticipantBudget(
    participantUid: string,
  ): Promise<{ ok: true; budget_approval: ParticipantBudgetApproval }> {
    await this.init();
    return this.approvals.approve(participantUid);
  }

  async pendingBudgetApprovals(hostUid: string): Promise<PendingBudgetApproval[]> {
    await this.init();
    return this.approvals.pending(hostUid);
  }

  async assertNoPendingBudgetApprovals(hostUid: string): Promise<void> {
    await this.init();
    return this.approvals.assertNonePending(hostUid);
  }
}
