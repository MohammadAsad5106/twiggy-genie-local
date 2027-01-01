import type { OrderStatus } from '../catalog.js';
import type { CartItem } from '../commerce.js';
import { GroupLinkedStore } from './group-linked-store.js';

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

export type GroupCompletionResult = {
  group_code: string | null;
  participant_ids: string[];
};

type PlacedOrderParticipantRow = {
  order_id: string;
  participant_id: string;
  owner_id: string;
  group_code: string;
  created: number | string;
};

const MS_PER_SECOND = 1_000;
const RECENT_SHARED_ORDER_TTL_MS = 60 * 60 * MS_PER_SECOND;
const PLACED_ORDER_COLUMNS = 'order_id, participant_id, owner_id, group_code, created';

/**
 * Orders placed through a shared cart (`group_placed_orders`) and the read
 * models participants see for them: live status, restaurant, items and totals.
 */
export class GroupPlacedOrderStore extends GroupLinkedStore {
  async initSchema(): Promise<void> {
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
  }

  /** Record the completed shared order for every member, then close the link. */
  async completeWithOrder(hostUid: string, orderId: string): Promise<GroupCompletionResult> {
    const now = this.now();
    return this.db.transaction(async tx => {
      const members = await this.links.memberLinkRowsForOwner(tx, hostUid, now);
      const participant_ids: string[] = [];
      let group_code: string | null = null;
      for (const member of members) {
        const code = member.token_hash.slice(0, 8).toUpperCase();
        group_code = code;
        participant_ids.push(member.user_id);
        await tx.query(
          'INSERT INTO group_placed_orders (order_id, participant_id, owner_id, group_code, created) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (order_id, participant_id) DO NOTHING',
          [orderId, member.user_id, hostUid, code, now],
        );
      }
      await this.links.deleteOwnerGroups(tx, hostUid);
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

  private async recentRows(participantUid: string): Promise<PlacedOrderParticipantRow[]> {
    const cutoff = this.now() - RECENT_SHARED_ORDER_TTL_MS;
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      `SELECT ${PLACED_ORDER_COLUMNS} FROM group_placed_orders WHERE participant_id = $1 AND created > $2 ORDER BY created DESC LIMIT 10`,
      [participantUid, cutoff],
    );
    return rows;
  }

  async participantIdsForOrder(
    orderId: string,
  ): Promise<Array<{ participantId: string; ownerId: string; groupCode: string }>> {
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      `SELECT ${PLACED_ORDER_COLUMNS} FROM group_placed_orders WHERE order_id = $1`,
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
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      `SELECT ${PLACED_ORDER_COLUMNS} FROM group_placed_orders WHERE order_id = $1 AND participant_id = $2`,
      [orderId, participantUid],
    );
    const row = rows[0];
    if (!row) return null;
    return { ownerId: row.owner_id, groupCode: row.group_code };
  }

  async activePlacedOrderRefsForParticipant(
    participantUid: string,
  ): Promise<Array<{ orderId: string; ownerId: string; groupCode: string }>> {
    const rows = await this.recentRows(participantUid);
    return rows.map(row => ({
      orderId: row.order_id,
      ownerId: row.owner_id,
      groupCode: row.group_code,
    }));
  }

  async latestPlacedOrderForParticipant(participantUid: string): Promise<SharedPlacedOrder | null> {
    const { rows } = await this.db.query<PlacedOrderParticipantRow>(
      `SELECT ${PLACED_ORDER_COLUMNS} FROM group_placed_orders WHERE participant_id = $1 ORDER BY created DESC LIMIT 1`,
      [participantUid],
    );
    const row = rows[0];
    if (!row) return null;
    const order = await this.toSharedPlacedOrder(row);
    if (!order) return null;
    const active = order.status !== 'DELIVERED' && order.status !== 'CANCELLED';
    if (!active && this.now() - order.created >= RECENT_SHARED_ORDER_TTL_MS) return null;
    return order;
  }
}
