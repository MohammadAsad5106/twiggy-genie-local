import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { normalizeProfile, parseJson, type Profile } from './catalog.js';
import type { Database, Queryable } from './db.js';
import { HttpError, isPlainObject } from './errors.js';
import { lazyInit } from './init.js';

export type AuthResult = {
  id: string;
  token: string;
  profile: Profile;
};

type UserRow = { id: string; password: string; profile: string };
type ProfileRow = { profile: string };

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const MAX_PASSWORD_LENGTH = 256;
const TOKEN_BYTES = 24;
const PASSWORD_KEY_LENGTH = 64;

const USERS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    profile TEXT NOT NULL,
    token TEXT
  )
`;

/** Random URL-safe identifier used for user ids, password salts and bearer tokens. */
export function generateId(): string {
  return randomBytes(TOKEN_BYTES).toString('hex');
}

/** Store tokens as a digest so a database leak does not expose usable credentials. */
function digestToken(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashPassword(password: string, salt: string): string {
  return scryptSync(password, salt, PASSWORD_KEY_LENGTH).toString('hex');
}

/** Constant-time verification of a stored `salt:hash` credential. */
function passwordMatches(password: string, credential: string): boolean {
  const [salt, hash] = credential.split(':');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'hex');
  const actual = scryptSync(password, salt, PASSWORD_KEY_LENGTH);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505') {
    return true;
  }
  return error instanceof Error && /duplicate key value violates unique constraint/i.test(error.message);
}

/**
 * Owns the `users` table: registration, password hashing, sign-in, bearer-token
 * authentication and profile reads/writes. CommerceService composes it so the
 * ordering service never touches credential handling directly.
 */
export class AccountStore {
  readonly init: () => Promise<void>;

  constructor(private readonly db: Database) {
    this.init = lazyInit(() => this.initSchema());
  }

  private async initSchema(): Promise<void> {
    await this.db.query(USERS_SCHEMA_SQL);
  }

  async register(email: string, password: string, rawProfile: unknown): Promise<AuthResult> {
    await this.init();
    if (!EMAIL_PATTERN.test(email) || password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      throw new HttpError(400, 'Use a valid email and a password between 8 and 256 characters');
    }
    const profile = normalizeProfile(rawProfile);
    const id = generateId();
    const salt = generateId();
    const hash = hashPassword(password, salt);
    const token = generateId();
    try {
      await this.db.query(
        'INSERT INTO users (id, email, password, profile, token) VALUES ($1, $2, $3, $4, $5)',
        [id, email.toLowerCase(), `${salt}:${hash}`, JSON.stringify(profile), digestToken(token)],
      );
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'An account with this email already exists');
      throw error;
    }
    return { id, token, profile };
  }

  async createEvalToken(rawProfile: unknown): Promise<AuthResult> {
    const profileInput =
      isPlainObject(rawProfile) && rawProfile.allergens === undefined
        ? { ...rawProfile, allergens: [] }
        : rawProfile;
    const email = `eval-${generateId()}@twiggy.test`;
    const password = generateId();
    return this.register(email, password, profileInput);
  }

  async login(email: string, password: string): Promise<AuthResult> {
    await this.init();
    if (password.length > MAX_PASSWORD_LENGTH) throw new HttpError(401, 'Invalid credentials');
    const { rows } = await this.db.query<UserRow>(
      'SELECT id, password, profile FROM users WHERE email = $1',
      [email.toLowerCase()],
    );
    const row = rows[0];
    if (!row || !passwordMatches(password, row.password)) {
      throw new HttpError(401, 'Invalid credentials');
    }
    const token = generateId();
    await this.db.query('UPDATE users SET token = $1 WHERE id = $2', [digestToken(token), row.id]);
    return { id: row.id, token, profile: parseJson<Profile>(row.profile, 'user profile') };
  }

  async authenticateToken(token: string): Promise<{ id: string; profile: Profile }> {
    await this.init();
    const { rows } = await this.db.query<{ id: string; profile: string }>(
      'SELECT id, profile FROM users WHERE token = $1',
      [digestToken(token)],
    );
    const row = rows[0];
    if (!row) throw new HttpError(401, 'Unauthorized');
    return { id: row.id, profile: parseJson<Profile>(row.profile, 'user profile') };
  }

  async profileWith(q: Queryable, uid: string): Promise<Profile> {
    const { rows } = await q.query<ProfileRow>('SELECT profile FROM users WHERE id = $1', [uid]);
    const row = rows[0];
    if (!row) throw new HttpError(401, 'Unauthorized');
    return parseJson<Profile>(row.profile, 'user profile');
  }

  async profile(uid: string): Promise<Profile> {
    await this.init();
    return this.profileWith(this.db, uid);
  }

  async setProfile(uid: string, rawProfile: unknown): Promise<Profile> {
    await this.init();
    const profile = normalizeProfile(rawProfile);
    await this.db.query('UPDATE users SET profile = $1 WHERE id = $2', [JSON.stringify(profile), uid]);
    return profile;
  }
}
