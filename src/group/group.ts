import { createHash, randomBytes } from 'node:crypto';
import {
  MAX_ITEM_QUANTITY,
  type MenuResult,
  type OrderStatus,
  type SearchQuery,
  type SearchResult,
} from '../catalog.js';
import type { Cart, CartItem, CommerceService } from '../commerce.js';
import type { Database, Queryable } from '../db.js';
import { HttpError } from '../http/errors.js';

type GroupMemberRow = { owner_id: string; token_hash: string };
type TokenHashRow = { token_hash: string };
type OwnerRow = { owner_id: string };
type PlacedOrderParticipantRow = {
  order_id: string;
  participant_id: string;
  owner_id: string;
  group_code: string;
  created: number | string;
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

export type SharedPlacedOrder = {
  order_id: string;
  group_code: string;
  status: OrderStatus;
  restaurant_name: string | null;
  eta_minutes: number | null;
  items: CartItem[];
  total: number;
  created: number;
};

export type GroupSplitEntry = {
  label: string;
  is_you: boolean;
  total: number;
  items: Array<{ dish_id: string; name: string; qty: number; subtotal: number }>;
};

export type GroupCompletionResult = {
  group_code: string | null;
  participant_ids: string[];
};

export type GroupMembership = {
  owner: string;
  role: 'participant';
  code: string;
};

export type GroupJoinResult =
  | { role: 'host'; code: string | null }
  | { role: 'switch_required'; code: string | null }
  | { role: 'participant'; code: string | null };

const MS_PER_SECOND = 1_000;
const SECONDS_PER_DAY = 24 * 60 * 60;
const GROUP_LINK_TTL_MS = SECONDS_PER_DAY * MS_PER_SECOND;
const RECENT_SHARED_ORDER_TTL_MS = 60 * 60 * MS_PER_SECOND;
const GROUP_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function evaluateOverBudget(
  total: number,
  hostBudget: number | null | undefined,
  participantBudget: number | null | undefined,
): { budget_limit: number; budget_source: BudgetSource; over_amount: number } | null {
  const hostOver = hostBudget != null && total > hostBudget;
  const participantOver = participantBudget != null && total > participantBudget;
  if (!hostOver && !participantOver) return null;
  if (hostOver && participantOver) {
    const limit = Math.min(hostBudget, participantBudget);
    return { budget_limit: limit, budget_source: 'both', over_amount: total - limit };
  }
  if (participantOver) {
    return {
      budget_limit: participantBudget,
      budget_source: 'participant',
      over_amount: total - participantBudget,
    };
  }
  return {
    budget_limit: hostBudget!,
    budget_source: 'host',
    over_amount: total - hostBudget!,
  };
}

export class GroupOrders {
  private schemaReady: Promise<void> | null = null;

  constructor(
    private readonly service: CommerceService,
    private readonly db: Database,
  ) {}

  init(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.initSchema().catch(error => {
        this.schemaReady = null;
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async initSchema(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS group_orders (
        token_hash TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        expires BIGINT NOT NULL
      )
    `);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS group_members (
        user_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL REFERENCES group_orders(token_hash) ON DELETE CASCADE
      )
    `);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS group_placed_orders (
        order_id TEXT NOT NULL,
        participant_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        group_code TEXT NOT NULL,
        created BIGINT NOT NULL,
        PRIMARY KEY (order_id, participant_id)
      )
    `);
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
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS group_item_owners (
        owner_id TEXT NOT NULL,
        dish_id TEXT NOT NULL,
        added_by TEXT NOT NULL,
        PRIMARY KEY (owner_id, dish_id)
      )
    `);
  }

  private async deleteOwnerGroups(q: Queryable, hostUid: string, now?: number): Promise<void> {
    // ON DELETE CASCADE on group_members(token_hash) removes linked members automatically.
    await q.query('DELETE FROM group_item_owners WHERE owner_id = $1', [hostUid]);
    if (now !== undefined) {
      await q.query('DELETE FROM group_orders WHERE owner_id = $1 OR expires <= $2', [hostUid, now]);
      return;
    }
    await q.query('DELETE FROM group_orders WHERE owner_id = $1', [hostUid]);
  }

  async create(hostUid: string): Promise<{ token: string; expires: number }> {
    await this.init();
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expires = now + GROUP_LINK_TTL_MS;
    await this.db.transaction(async tx => {
      await this.deleteOwnerGroups(tx, hostUid, now);
      await tx.query('INSERT INTO group_orders (token_hash, owner_id, expires) VALUES ($1, $2, $3)', [
        hashToken(token),
        hostUid,
        expires,
      ]);
    });
    return { token, expires };
  }

  async revoke(hostUid: string): Promise<{ ok: true }> {
    await this.init();
    await this.db.transaction(async tx => {
      await this.deleteOwnerGroups(tx, hostUid);
    });
    return { ok: true };
  }

  async completeWithOrder(hostUid: string, orderId: string): Promise<GroupCompletionResult> {
    await this.init();
    const now = Date.now();
    return this.db.transaction(async tx => {
      const { rows } = await tx.query<{ user_id: string; token_hash: string }>(
        'SELECT m.user_id, g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash = m.token_hash WHERE g.owner_id = $1 AND g.expires > $2',
        [hostUid, now],
      );
      const participant_ids: string[] = [];
      let group_code: string | null = null;
      for (const row of rows) {
        const code = row.token_hash.slice(0, 8).toUpperCase();
        group_code = code;
        participant_ids.push(row.user_id);
        await tx.query(
          'INSERT INTO group_placed_orders (order_id, participant_id, owner_id, group_code, created) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (order_id, participant_id) DO NOTHING',
          [orderId, row.user_id, hostUid, code, now],
        );
      }
      await this.deleteOwnerGroups(tx, hostUid);
      return { group_code, participant_ids };
    });
  }

  private async toSharedPlacedOrder(row: PlacedOrderParticipantRow): Promise<SharedPlacedOrder | null> {
    try {
      const snapshot = await this.service.orderSnapshot(row.owner_id, row.order_id);
      return {
        order_id: snapshot.order_id,
        group_code: row.group_code,
        status: snapshot.status,
        restaurant_name: snapshot.restaurant_name,
        eta_minutes: snapshot.eta_minutes,
        items: snapshot.cart.items,
        total: snapshot.cart.total,
        created: snapshot.created,
      };
    } catch {
      return null;
    }
  }

  async participantIdsForOrder(
    orderId: string,
  ): Promise<Array<{ participantId: string; ownerId: string; groupCode: string }>> {
    await this.init();
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      'SELECT order_id, participant_id, owner_id, group_code, created FROM group_placed_orders WHERE order_id = $1',
      [orderId],
    );
    return rows.map(row => ({
      participantId: row.participant_id,
      ownerId: row.owner_id,
      groupCode: row.group_code,
    }));
  }

  async sharedOrderAccess(
    participantUid: string,
    orderId: string,
  ): Promise<{ ownerId: string; groupCode: string } | null> {
    await this.init();
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      'SELECT order_id, participant_id, owner_id, group_code, created FROM group_placed_orders WHERE order_id = $1 AND participant_id = $2',
      [orderId, participantUid],
    );
    const row = rows[0];
    if (!row) return null;
    return { ownerId: row.owner_id, groupCode: row.group_code };
  }

  async activePlacedOrderRefsForParticipant(
    participantUid: string,
  ): Promise<Array<{ orderId: string; ownerId: string; groupCode: string }>> {
    await this.init();
    const cutoff = Date.now() - RECENT_SHARED_ORDER_TTL_MS;
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      'SELECT order_id, participant_id, owner_id, group_code, created FROM group_placed_orders WHERE participant_id = $1 AND created > $2 ORDER BY created DESC LIMIT 10',
      [participantUid, cutoff],
    );
    return rows.map(row => ({
      orderId: row.order_id,
      ownerId: row.owner_id,
      groupCode: row.group_code,
    }));
  }

  async activePlacedOrdersForParticipant(participantUid: string): Promise<SharedPlacedOrder[]> {
    await this.init();
    const cutoff = Date.now() - RECENT_SHARED_ORDER_TTL_MS;
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      'SELECT order_id, participant_id, owner_id, group_code, created FROM group_placed_orders WHERE participant_id = $1 AND created > $2 ORDER BY created DESC LIMIT 10',
      [participantUid, cutoff],
    );
    const orders: SharedPlacedOrder[] = [];
    for (const row of rows) {
      const order = await this.toSharedPlacedOrder(row);
      if (order && order.status !== 'DELIVERED' && order.status !== 'CANCELLED') {
        orders.push(order);
      }
    }
    return orders;
  }

  async latestPlacedOrderForParticipant(participantUid: string): Promise<SharedPlacedOrder | null> {
    await this.init();
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      'SELECT order_id, participant_id, owner_id, group_code, created FROM group_placed_orders WHERE participant_id = $1 ORDER BY created DESC LIMIT 1',
      [participantUid],
    );
    const row = rows[0];
    if (!row) return null;
    const order = await this.toSharedPlacedOrder(row);
    if (!order) return null;
    const active = order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
    if (!active && Date.now() - order.created >= RECENT_SHARED_ORDER_TTL_MS) return null;
    return order;
  }

  private async membershipRow(q: Queryable, participantUid: string): Promise<GroupMemberRow | null> {
    const { rows } = await q.query<GroupMemberRow>(
      'SELECT g.owner_id, g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash = m.token_hash WHERE m.user_id = $1 AND g.expires > $2',
      [participantUid, Date.now()],
    );
    return rows[0] ?? null;
  }

  async membership(participantUid: string): Promise<GroupMembership | null> {
    await this.init();
    const { rows } = await this.db.query<GroupMemberRow>(
      'SELECT g.owner_id, g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash = m.token_hash WHERE m.user_id = $1 AND g.expires > $2',
      [participantUid, Date.now()],
    );
    const row = rows[0];
    if (!row) return null;
    return {
      owner: row.owner_id,
      role: 'participant',
      code: row.token_hash.slice(0, 8).toUpperCase(),
    };
  }

  private async groupCodeWith(q: Queryable, hostUid: string): Promise<string | null> {
    const { rows } = await q.query<TokenHashRow>(
      'SELECT token_hash FROM group_orders WHERE owner_id = $1 AND expires > $2',
      [hostUid, Date.now()],
    );
    const row = rows[0];
    return row ? row.token_hash.slice(0, 8).toUpperCase() : null;
  }

  async groupCode(hostUid: string): Promise<string | null> {
    await this.init();
    return this.groupCodeWith(this.db, hostUid);
  }

  async activeOwner(uid: string): Promise<string | null> {
    await this.init();
    const member = await this.membership(uid);
    if (member) return member.owner;
    const { rows } = await this.db.query<OwnerRow>(
      'SELECT owner_id FROM group_orders WHERE owner_id = $1 AND expires > $2',
      [uid, Date.now()],
    );
    return rows[0] ? uid : null;
  }

  private async requireGroupOwnerWith(q: Queryable, token: string): Promise<string> {
    if (!GROUP_TOKEN_PATTERN.test(token)) {
      throw new HttpError(400, 'Invalid or expired group link');
    }
    const { rows } = await q.query<OwnerRow>(
      'SELECT owner_id FROM group_orders WHERE token_hash = $1 AND expires > $2',
      [hashToken(token), Date.now()],
    );
    const row = rows[0];
    if (!row) throw new HttpError(400, 'Invalid or expired group link');
    return row.owner_id;
  }

  async requireGroupOwner(token: string): Promise<string> {
    await this.init();
    return this.requireGroupOwnerWith(this.db, token);
  }

  async assertMatchingCity(hostUid: string, participantUid: string): Promise<string> {
    const [hostProfile, participantProfile] = await Promise.all([
      this.service.profile(hostUid),
      this.service.profile(participantUid),
    ]);
    if (hostProfile.city.trim().toLowerCase() !== participantProfile.city.trim().toLowerCase()) {
      throw new HttpError(400, 'Your city must match the host\u2019s city.');
    }
    return hostProfile.city;
  }

  async join(token: string, uid: string, switchHost = false): Promise<GroupJoinResult> {
    await this.init();
    const initialHostUid = await this.requireGroupOwner(token);
    if (initialHostUid !== uid) {
      await this.assertMatchingCity(initialHostUid, uid);
    }
    return this.db.transaction(async tx => {
      const hostUid = await this.requireGroupOwnerWith(tx, token);
      const code = await this.groupCodeWith(tx, hostUid);
      if (hostUid === uid) return { role: 'host', code };

      const hosting = (await this.groupCodeWith(tx, uid)) !== null;
      if (hosting && !switchHost) return { role: 'switch_required', code };

      if (hosting) await this.deleteOwnerGroups(tx, uid);
      await tx.query(
        'INSERT INTO group_members (user_id, token_hash) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash',
        [uid, hashToken(token)],
      );
      return { role: 'participant', code };
    });
  }

  async leave(participantUid: string): Promise<{ ok: true }> {
    await this.init();
    await this.db.transaction(async tx => {
      await tx.query('DELETE FROM group_members WHERE user_id = $1', [participantUid]);
      await tx.query('DELETE FROM group_budget_approvals WHERE participant_id = $1', [participantUid]);
    });
    return { ok: true };
  }

  async searchForParticipant(hostUid: string, participantUid: string, query: SearchQuery = {}): Promise<SearchResult[]> {
    const sharedCity = await this.assertMatchingCity(hostUid, participantUid);
    if (query.city && query.city.trim().toLowerCase() !== sharedCity.toLowerCase()) {
      throw new HttpError(400, 'Search must use the shared order city.');
    }
    const cart = await this.service.cart(hostUid);
    const results = (await this.service.search(participantUid, { ...query, city: sharedCity })).filter(
      restaurant => !cart.restaurant_id || restaurant.id === cart.restaurant_id,
    );
    const filtered: SearchResult[] = [];
    for (const restaurant of results) {
      const hostDishes = (await this.service.menu(hostUid, restaurant.id)).dishes;
      const allowedForHost = new Set(hostDishes.filter(dish => !dish.blocked_for_you).map(dish => dish.id));
      const matchingDishes = restaurant.matching_dishes.filter(dish => allowedForHost.has(dish.id));
      if (matchingDishes.length > 0) {
        filtered.push({ ...restaurant, matching_dishes: matchingDishes });
      }
    }
    return filtered;
  }

  async menuForParticipant(hostUid: string, participantUid: string, restaurantId: string): Promise<MenuResult> {
    const sharedCity = await this.assertMatchingCity(hostUid, participantUid);
    const cart = await this.service.cart(hostUid);
    const participantMenu = await this.service.menu(participantUid, restaurantId);
    if (
      participantMenu.restaurant.city.toLowerCase() !== sharedCity.toLowerCase() ||
      (cart.restaurant_id && cart.restaurant_id !== restaurantId)
    ) {
      throw new HttpError(400, 'Restaurant is unavailable for this shared order.');
    }
    const hostMenu = await this.service.menu(hostUid, restaurantId);
    const hostBlocks = new Map(hostMenu.dishes.map(dish => [dish.id, dish.blocked_for_you]));
    return {
      ...participantMenu,
      dishes: participantMenu.dishes.map(dish => ({
        ...dish,
        blocked_for_you: dish.blocked_for_you ?? hostBlocks.get(dish.id) ?? null,
      })),
    };
  }

  private async syncBudgetApprovalAfterParticipantEdit(
    hostUid: string,
    participantUid: string,
    newTotal: number,
    increased: boolean,
  ): Promise<void> {
    const member = await this.membershipRow(this.db, participantUid);
    if (!member || member.owner_id !== hostUid) return;
    const [hostProfile, participantProfile] = await Promise.all([
      this.service.profile(hostUid),
      this.service.profile(participantUid),
    ]);
    const over = evaluateOverBudget(newTotal, hostProfile.budget, participantProfile.budget);
    if (!over) {
      await this.db.query(
        'DELETE FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
        [member.token_hash, participantUid],
      );
      return;
    }
    const now = Date.now();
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
    const { rows } = await this.db.query<BudgetApprovalRow>(
      'SELECT token_hash, participant_id, required_total, budget_limit, budget_source, approved_at, updated_at FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
      [member.token_hash, participantUid],
    );
    const existing = rows[0];
    if (!existing) return;
    await this.db.query(
      'UPDATE group_budget_approvals SET required_total = $1, budget_limit = $2, budget_source = $3, updated_at = $4 WHERE token_hash = $5 AND participant_id = $6',
      [newTotal, over.budget_limit, over.budget_source, now, member.token_hash, participantUid],
    );
  }

  async budgetApprovalForParticipant(participantUid: string): Promise<ParticipantBudgetApproval | null> {
    await this.init();
    const member = await this.membershipRow(this.db, participantUid);
    if (!member) return null;
    const { rows } = await this.db.query<BudgetApprovalRow>(
      'SELECT token_hash, participant_id, required_total, budget_limit, budget_source, approved_at, updated_at FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
      [member.token_hash, participantUid],
    );
    const row = rows[0];
    if (!row) return null;
    const [cart, hostProfile, participantProfile] = await Promise.all([
      this.service.cart(member.owner_id),
      this.service.profile(member.owner_id),
      this.service.profile(participantUid),
    ]);
    const over = cart.items.length
      ? evaluateOverBudget(cart.total, hostProfile.budget, participantProfile.budget)
      : null;
    if (!over) {
      await this.db.query(
        'DELETE FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
        [member.token_hash, participantUid],
      );
      return null;
    }
    const approved = row.approved_at != null && cart.total <= Number(row.required_total);
    return {
      required: true,
      approved,
      cart_total: cart.total,
      budget_limit: over.budget_limit,
      budget_source: over.budget_source,
      over_amount: over.over_amount,
    };
  }

  async approveParticipantBudget(
    participantUid: string,
  ): Promise<{ ok: true; budget_approval: ParticipantBudgetApproval }> {
    await this.init();
    const member = await this.membershipRow(this.db, participantUid);
    if (!member) {
      throw new HttpError(400, 'You are not in an active shared order.');
    }
    const { rows } = await this.db.query<BudgetApprovalRow>(
      'SELECT token_hash, participant_id, required_total, budget_limit, budget_source, approved_at, updated_at FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
      [member.token_hash, participantUid],
    );
    if (!rows[0]) {
      throw new HttpError(400, 'No over-budget approval is pending for you.');
    }
    const [cart, hostProfile, participantProfile] = await Promise.all([
      this.service.cart(member.owner_id),
      this.service.profile(member.owner_id),
      this.service.profile(participantUid),
    ]);
    const over = cart.items.length
      ? evaluateOverBudget(cart.total, hostProfile.budget, participantProfile.budget)
      : null;
    if (!over) {
      await this.db.query(
        'DELETE FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
        [member.token_hash, participantUid],
      );
      throw new HttpError(400, 'The cart is no longer over budget.');
    }
    const now = Date.now();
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

  async pendingBudgetApprovals(hostUid: string): Promise<PendingBudgetApproval[]> {
    await this.init();
    const { rows: groupRows } = await this.db.query<TokenHashRow>(
      'SELECT token_hash FROM group_orders WHERE owner_id = $1 AND expires > $2',
      [hostUid, Date.now()],
    );
    const tokenHash = groupRows[0]?.token_hash;
    if (!tokenHash) return [];
    const { rows } = await this.db.query<BudgetApprovalRow>(
      'SELECT token_hash, participant_id, required_total, budget_limit, budget_source, approved_at, updated_at FROM group_budget_approvals WHERE token_hash = $1',
      [tokenHash],
    );
    if (!rows.length) return [];
    const [cart, hostProfile] = await Promise.all([
      this.service.cart(hostUid),
      this.service.profile(hostUid),
    ]);
    if (!cart.items.length) {
      await this.db.query('DELETE FROM group_budget_approvals WHERE token_hash = $1', [tokenHash]);
      return [];
    }
    const pending: PendingBudgetApproval[] = [];
    for (const row of rows) {
      let participantBudget: number | null | undefined;
      try {
        participantBudget = (await this.service.profile(row.participant_id)).budget;
      } catch {
        continue;
      }
      const over = evaluateOverBudget(cart.total, hostProfile.budget, participantBudget);
      if (!over) {
        await this.db.query(
          'DELETE FROM group_budget_approvals WHERE token_hash = $1 AND participant_id = $2',
          [tokenHash, row.participant_id],
        );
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

  async assertNoPendingBudgetApprovals(hostUid: string): Promise<void> {
    const pending = await this.pendingBudgetApprovals(hostUid);
    if (!pending.length) return;
    const worst = pending.reduce((a, b) => (b.over_amount > a.over_amount ? b : a));
    throw new HttpError(
      409,
      `Waiting for participant approval: items exceed the ₹${worst.budget_limit} budget by ₹${worst.over_amount}. The participant must approve from their side before you can place this order.`,
    );
  }

  async setCartItem(hostUid: string, participantUid: string, dishId: string, quantity: number): Promise<Cart> {
    const sharedCity = await this.assertMatchingCity(hostUid, participantUid);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new HttpError(400, 'Choose a valid dish and quantity.');
    }
    const previousCart = await this.service.cart(hostUid);
    const previousQty = previousCart.items.find(item => item.dish_id === dishId)?.qty ?? 0;
    let updated: Cart;
    if (quantity === 0) {
      updated = await this.service.setCartItem(hostUid, dishId, 0);
      await this.db.query('DELETE FROM group_item_owners WHERE owner_id = $1 AND dish_id = $2', [
        hostUid,
        dishId,
      ]);
    } else {
      const participantCheck = await this.service.checkDishForUser(participantUid, dishId);
      if (!participantCheck.restaurant.is_open) {
        throw new HttpError(400, 'Restaurant is closed');
      }
      if (participantCheck.restaurant.city.toLowerCase() !== sharedCity.toLowerCase()) {
        throw new HttpError(400, 'Dish is unavailable for your preferences or city.');
      }
      if (participantCheck.blockReason) {
        throw new HttpError(400, `Dish is unavailable for your preferences: ${participantCheck.blockReason}`);
      }
      updated = await this.service.setCartItem(hostUid, dishId, quantity);
      await this.db.query(
        `INSERT INTO group_item_owners (owner_id, dish_id, added_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (owner_id, dish_id) DO UPDATE SET added_by = EXCLUDED.added_by`,
        [hostUid, dishId, participantUid],
      );
    }
    await this.syncBudgetApprovalAfterParticipantEdit(
      hostUid,
      participantUid,
      updated.total,
      quantity > previousQty,
    );
    return updated;
  }

  async splitBill(hostUid: string, viewerUid: string, cart: Cart): Promise<GroupSplitEntry[]> {
    await this.init();
    if (!cart.items.length) return [];
    const { rows } = await this.db.query<{ dish_id: string; added_by: string }>(
      'SELECT dish_id, added_by FROM group_item_owners WHERE owner_id = $1',
      [hostUid],
    );
    const owners = new Map(rows.map(row => [row.dish_id, row.added_by]));
    const guestLabels = new Map<string, string>();
    const entries = new Map<string, GroupSplitEntry>();
    for (const item of cart.items) {
      const actor = owners.get(item.dish_id) ?? hostUid;
      let label: string;
      if (actor === viewerUid) {
        label = 'You';
      } else if (actor === hostUid) {
        label = 'Host';
      } else {
        if (!guestLabels.has(actor)) guestLabels.set(actor, `Guest ${guestLabels.size + 1}`);
        label = guestLabels.get(actor)!;
      }
      let entry = entries.get(actor);
      if (!entry) {
        entry = { label, is_you: actor === viewerUid, total: 0, items: [] };
        entries.set(actor, entry);
      }
      const subtotal = item.price * item.qty;
      entry.total += subtotal;
      entry.items.push({ dish_id: item.dish_id, name: item.name, qty: item.qty, subtotal });
    }
    return [...entries.values()].sort((a, b) => Number(b.is_you) - Number(a.is_you));
  }
}
