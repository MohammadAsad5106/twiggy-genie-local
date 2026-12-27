import { createHash, randomBytes } from 'node:crypto';
import { sameCity } from '../catalog.js';
import type { CommerceService } from '../commerce.js';
import type { Database, Queryable } from '../db.js';
import { HttpError } from '../errors.js';
import { GroupStore, type GroupStoreClockOptions } from './group-db.js';

export type GroupMembership = {
  owner: string;
  role: 'participant';
  code: string;
};

/**
 * Result of joining a group link, using the same role vocabulary as
 * `GET /api/cart` (`shared_role` / `group_code`) plus the switch-host flag.
 */
export type GroupJoinResult = {
  shared_role: 'host' | 'participant' | null;
  group_code: string;
  switch_required: boolean;
};

export type GroupLinkRow = { owner_id: string; token_hash: string };
export type GroupMemberLinkRow = GroupLinkRow & { user_id: string };

const MS_PER_SECOND = 1_000;
const SECONDS_PER_DAY = 24 * 60 * 60;
const GROUP_LINK_TTL_MS = SECONDS_PER_DAY * MS_PER_SECOND;
const GROUP_TOKEN_PATTERN = /^[a-f0-9]{64}$/;

export function hashToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Shared group links (`group_orders`) and participant membership
 * (`group_members`), including the city check every participant action needs.
 */
export class GroupLinkStore extends GroupStore {
  constructor(
    private readonly service: CommerceService,
    db: Database,
    options: GroupStoreClockOptions = {},
  ) {
    super(db, options);
  }

  async initSchema(): Promise<void> {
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

  /** Drop only this host's link. ON DELETE CASCADE removes its members automatically. */
  async deleteOwnerGroups(q: Queryable, hostUid: string): Promise<void> {
    await q.query('DELETE FROM group_orders WHERE owner_id = $1', [hostUid]);
  }

  /** Housekeeping for links whose TTL passed, independent of any one host. */
  async deleteExpiredGroups(q: Queryable, now: number): Promise<void> {
    await q.query('DELETE FROM group_orders WHERE expires <= $1', [now]);
  }

  async create(hostUid: string): Promise<{ token: string; expires: number }> {
    const token = randomBytes(32).toString('hex');
    const now = this.now();
    const expires = now + GROUP_LINK_TTL_MS;
    await this.db.transaction(async tx => {
      await this.deleteOwnerGroups(tx, hostUid);
      await this.deleteExpiredGroups(tx, now);
      await tx.query('INSERT INTO group_orders (token_hash, owner_id, expires) VALUES ($1, $2, $3)', [
        hashToken(token),
        hostUid,
        expires,
      ]);
    });
    return { token, expires };
  }

  async revoke(hostUid: string): Promise<{ ok: true }> {
    await this.db.transaction(async tx => {
      await this.deleteOwnerGroups(tx, hostUid);
    });
    return { ok: true };
  }

  async membershipRow(q: Queryable, participantUid: string): Promise<GroupLinkRow | null> {
    const { rows } = await q.query<GroupLinkRow>(
      'SELECT g.owner_id, g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash = m.token_hash WHERE m.user_id = $1 AND g.expires > $2',
      [participantUid, this.now()],
    );
    return rows[0] ?? null;
  }

  async membership(participantUid: string): Promise<GroupMembership | null> {
    const row = await this.membershipRow(this.db, participantUid);
    if (!row) return null;
    return {
      owner: row.owner_id,
      role: 'participant',
      code: row.token_hash.slice(0, 8).toUpperCase(),
    };
  }

  /** Token hash of the host's active link, or null when they are not hosting. */
  async activeTokenHashWith(q: Queryable, hostUid: string): Promise<string | null> {
    const { rows } = await q.query<{ token_hash: string }>(
      'SELECT token_hash FROM group_orders WHERE owner_id = $1 AND expires > $2',
      [hostUid, this.now()],
    );
    return rows[0]?.token_hash ?? null;
  }

  async groupCodeWith(q: Queryable, hostUid: string): Promise<string | null> {
    const tokenHash = await this.activeTokenHashWith(q, hostUid);
    return tokenHash ? tokenHash.slice(0, 8).toUpperCase() : null;
  }

  async groupCode(hostUid: string): Promise<string | null> {
    return this.groupCodeWith(this.db, hostUid);
  }

  async activeOwner(uid: string): Promise<string | null> {
    const member = await this.membership(uid);
    if (member) return member.owner;
    return (await this.activeTokenHashWith(this.db, uid)) ? uid : null;
  }

  async requireGroupOwnerWith(q: Queryable, token: string): Promise<string> {
    if (!GROUP_TOKEN_PATTERN.test(token)) {
      throw new HttpError(400, 'Invalid or expired group link');
    }
    const { rows } = await q.query<{ owner_id: string }>(
      'SELECT owner_id FROM group_orders WHERE token_hash = $1 AND expires > $2',
      [hashToken(token), this.now()],
    );
    const row = rows[0];
    if (!row) throw new HttpError(400, 'Invalid or expired group link');
    return row.owner_id;
  }

  async requireGroupOwner(token: string): Promise<string> {
    return this.requireGroupOwnerWith(this.db, token);
  }

  async requireMatchingCity(hostUid: string, participantUid: string): Promise<string> {
    const [hostProfile, participantProfile] = await Promise.all([
      this.service.profile(hostUid),
      this.service.profile(participantUid),
    ]);
    if (!sameCity(hostProfile.city, participantProfile.city)) {
      throw new HttpError(400, 'Your city must match the host\u2019s city.');
    }
    return hostProfile.city;
  }

  async join(token: string, uid: string, switchHost = false): Promise<GroupJoinResult> {
    const initialHostUid = await this.requireGroupOwner(token);
    if (initialHostUid !== uid) {
      await this.requireMatchingCity(initialHostUid, uid);
    }
    return this.db.transaction(async tx => {
      const hostUid = await this.requireGroupOwnerWith(tx, token);
      const code = await this.groupCodeWith(tx, hostUid);
      if (!code) throw new HttpError(400, 'Invalid or expired group link');
      if (hostUid === uid) {
        return { shared_role: 'host', group_code: code, switch_required: false };
      }

      const hosting = (await this.groupCodeWith(tx, uid)) !== null;
      if (hosting && !switchHost) {
        return { shared_role: null, group_code: code, switch_required: true };
      }

      if (hosting) await this.deleteOwnerGroups(tx, uid);
      await tx.query(
        'INSERT INTO group_members (user_id, token_hash) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET token_hash = EXCLUDED.token_hash',
        [uid, hashToken(token)],
      );
      return { shared_role: 'participant', group_code: code, switch_required: false };
    });
  }

  async removeMember(q: Queryable, participantUid: string): Promise<void> {
    await q.query('DELETE FROM group_members WHERE user_id = $1', [participantUid]);
  }

  /** Active members of this host's link, used when a shared order completes. */
  async memberLinkRowsForOwner(q: Queryable, hostUid: string, now: number): Promise<GroupMemberLinkRow[]> {
    const { rows } = await q.query<GroupMemberLinkRow>(
      'SELECT m.user_id, g.token_hash FROM group_members m JOIN group_orders g ON g.token_hash = m.token_hash WHERE g.owner_id = $1 AND g.expires > $2',
      [hostUid, now],
    );
    return rows;
  }
}
