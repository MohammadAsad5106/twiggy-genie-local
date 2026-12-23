import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  MAX_ITEM_QUANTITY,
  type MenuResult,
  type SearchQuery,
  type SearchResult,
} from '../catalog.js';
import type { Cart, CommerceService } from '../commerce.js';
import { runInTransaction } from '../db.js';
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
  constructor(
    private readonly service: CommerceService,
    private readonly db: DatabaseSync,
  ) {
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS group_orders (
        token_hash TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS group_members (
        user_id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL REFERENCES group_orders(token_hash) ON DELETE CASCADE
      );
    `);
  }

  private deleteOwnerGroups(hostUid: string, now?: number): void {
    // ON DELETE CASCADE on group_members(token_hash) removes linked members automatically.
    if (now !== undefined) {
      this.db.prepare('DELETE FROM group_orders WHERE owner_id=? OR expires<=?').run(hostUid, now);
      return;
    }
    this.db.prepare('DELETE FROM group_orders WHERE owner_id=?').run(hostUid);
  }

  create(hostUid: string): { token: string; expires: number } {
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expires = now + GROUP_LINK_TTL_MS;
    runInTransaction(this.db, () => {
      this.deleteOwnerGroups(hostUid, now);
      this.db.prepare('INSERT INTO group_orders VALUES(?,?,?)').run(hashToken(token), hostUid, expires);
    });
    return { token, expires };
  }

  revoke(hostUid: string): { ok: true } {
    runInTransaction(this.db, () => {
      this.deleteOwnerGroups(hostUid);
    });
    return { ok: true };
  }

  membership(participantUid: string): GroupMembership | null {
    const row = this.db
      .prepare(
        'SELECT g.owner_id, g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash=m.token_hash WHERE m.user_id=? AND g.expires>?',
      )
      .get(participantUid, Date.now()) as GroupMemberRow | undefined;
    if (!row) return null;
    return {
      owner: row.owner_id,
      role: 'participant',
      code: row.token_hash.slice(0, 8).toUpperCase(),
    };
  }

  groupCode(hostUid: string): string | null {
    const row = this.db
      .prepare('SELECT token_hash FROM group_orders WHERE owner_id=? AND expires>?')
      .get(hostUid, Date.now()) as TokenHashRow | undefined;
    return row ? row.token_hash.slice(0, 8).toUpperCase() : null;
  }

  activeOwner(uid: string): string | null {
    const member = this.membership(uid);
    if (member) return member.owner;
    const host = this.db
      .prepare('SELECT owner_id FROM group_orders WHERE owner_id=? AND expires>?')
      .get(uid, Date.now()) as OwnerRow | undefined;
    return host ? uid : null;
  }

  requireGroupOwner(token: string): string {
    if (!GROUP_TOKEN_PATTERN.test(token)) {
      throw new HttpError(400, 'Invalid or expired group link');
    }
    const row = this.db
      .prepare('SELECT owner_id FROM group_orders WHERE token_hash=? AND expires>?')
      .get(hashToken(token), Date.now()) as OwnerRow | undefined;
    if (!row) throw new HttpError(400, 'Invalid or expired group link');
    return row.owner_id;
  }

  assertMatchingCity(hostUid: string, participantUid: string): string {
    const hostProfile = this.service.profile(hostUid);
    const participantProfile = this.service.profile(participantUid);
    if (hostProfile.city.trim().toLowerCase() !== participantProfile.city.trim().toLowerCase()) {
      throw new HttpError(400, 'Your city must match the host\u2019s city.');
    }
    return hostProfile.city;
  }

  join(token: string, uid: string, switchHost = false): GroupJoinResult {
    return runInTransaction(this.db, () => {
      const hostUid = this.requireGroupOwner(token);
      const code = this.groupCode(hostUid);
      if (hostUid === uid) return { role: 'host', code };

      this.assertMatchingCity(hostUid, uid);
      const hosting = this.groupCode(uid) !== null;
      if (hosting && !switchHost) return { role: 'switch_required', code };

      if (hosting) this.deleteOwnerGroups(uid);
      this.db
        .prepare(
          'INSERT INTO group_members VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET token_hash=excluded.token_hash',
        )
        .run(uid, hashToken(token));
      return { role: 'participant', code };
    });
  }

  leave(participantUid: string): { ok: true } {
    this.db.prepare('DELETE FROM group_members WHERE user_id=?').run(participantUid);
    return { ok: true };
  }

  searchForParticipant(hostUid: string, participantUid: string, query: SearchQuery = {}): SearchResult[] {
    const sharedCity = this.assertMatchingCity(hostUid, participantUid);
    if (query.city && query.city.trim().toLowerCase() !== sharedCity.toLowerCase()) {
      throw new HttpError(400, 'Search must use the shared order city.');
    }
    const cart = this.service.cart(hostUid);
    return this.service
      .search(participantUid, { ...query, city: sharedCity })
      .filter(restaurant => !cart.restaurant_id || restaurant.id === cart.restaurant_id)
      .map(restaurant => {
        const hostDishes = this.service.menu(hostUid, restaurant.id).dishes;
        const allowedForHost = new Set(
          hostDishes.filter(dish => !dish.blocked_for_you).map(dish => dish.id),
        );
        return {
          ...restaurant,
          matching_dishes: restaurant.matching_dishes.filter(dish => allowedForHost.has(dish.id)),
        };
      })
      .filter(restaurant => restaurant.matching_dishes.length > 0);
  }

  menuForParticipant(hostUid: string, participantUid: string, restaurantId: string): MenuResult {
    const sharedCity = this.assertMatchingCity(hostUid, participantUid);
    const cart = this.service.cart(hostUid);
    const participantMenu = this.service.menu(participantUid, restaurantId);
    if (
      participantMenu.restaurant.city.toLowerCase() !== sharedCity.toLowerCase() ||
      (cart.restaurant_id && cart.restaurant_id !== restaurantId)
    ) {
      throw new HttpError(400, 'Restaurant is unavailable for this shared order.');
    }
    const hostMenu = this.service.menu(hostUid, restaurantId);
    const hostBlocks = new Map(hostMenu.dishes.map(dish => [dish.id, dish.blocked_for_you]));
    return {
      ...participantMenu,
      dishes: participantMenu.dishes.map(dish => ({
        ...dish,
        blocked_for_you: dish.blocked_for_you ?? hostBlocks.get(dish.id) ?? null,
      })),
    };
  }

  setCartItem(hostUid: string, participantUid: string, dishId: string, quantity: number): Cart {
    const sharedCity = this.assertMatchingCity(hostUid, participantUid);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new HttpError(400, 'Choose a valid dish and quantity.');
    }
    if (quantity === 0) {
      return this.service.setCartItem(hostUid, dishId, 0);
    }
    const participantCheck = this.service.checkDishForUser(participantUid, dishId);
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
