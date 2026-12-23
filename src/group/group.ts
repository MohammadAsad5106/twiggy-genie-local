import { createHash, randomBytes } from 'node:crypto';
import {
  MAX_ITEM_QUANTITY,
  type MenuResult,
  type SearchQuery,
  type SearchResult,
} from '../catalog.js';
import type { Cart, CommerceService } from '../commerce.js';
import type { Database, Queryable } from '../db.js';
import { HttpError } from '../http/errors.js';

type GroupMemberRow = { owner_id: string; token_hash: string };
type TokenHashRow = { token_hash: string };
type OwnerRow = { owner_id: string };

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
const GROUP_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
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
  }

  private async deleteOwnerGroups(q: Queryable, hostUid: string, now?: number): Promise<void> {
    // ON DELETE CASCADE on group_members(token_hash) removes linked members automatically.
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
    await this.db.query('DELETE FROM group_members WHERE user_id = $1', [participantUid]);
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

  async setCartItem(hostUid: string, participantUid: string, dishId: string, quantity: number): Promise<Cart> {
    const sharedCity = await this.assertMatchingCity(hostUid, participantUid);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new HttpError(400, 'Choose a valid dish and quantity.');
    }
    if (quantity === 0) {
      return this.service.setCartItem(hostUid, dishId, 0);
    }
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
    return this.service.setCartItem(hostUid, dishId, quantity);
  }
}
