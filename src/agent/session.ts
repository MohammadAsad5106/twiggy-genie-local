import type { Preview } from '../commerce.js';
import type { Database } from '../db.js';

const MS_PER_SECOND = 1_000;
const IDLE_MINUTES = 15;
const SECONDS_PER_MINUTE = 60;
export const IDLE_MS = IDLE_MINUTES * SECONDS_PER_MINUTE * MS_PER_SECOND;
const MAX_HISTORY_MESSAGES = 40;

export type AssistantToolCall = {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
};

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | {
      role: 'assistant';
      content: string | null;
      reasoning_content?: string;
      reasoning?: string;
      tool_calls?: AssistantToolCall[];
    }
  | { role: 'tool'; tool_call_id: string; content: string };

export type PendingPreview = {
  preview: Preview;
  awaitingSecondConfirmation: boolean;
  budgetApproved?: boolean;
};

export type Session = {
  page: string;
  messages: ChatMessage[];
  pending?: PendingPreview;
  lastOrderId?: string;
  expires: number;
  timer?: NodeJS.Timeout;
};

export function trimHistory(items: readonly ChatMessage[]): ChatMessage[] {
  let start = Math.max(0, items.length - MAX_HISTORY_MESSAGES);
  while (start < items.length && items[start].role !== 'user') {
    start++;
  }
  return items.slice(start);
}

// A user has one active ordering conversation. A new browser page gets a new
// identity so an empty chat cannot silently continue a previous page.
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private schemaReady: Promise<void> | null = null;

  constructor(
    private readonly idleMs = IDLE_MS,
    private readonly db?: Database,
  ) {}

  init(): Promise<void> {
    if (!this.db) return Promise.resolve();
    if (!this.schemaReady) {
      this.schemaReady = this.db
        .query(`
          CREATE TABLE IF NOT EXISTS chat_sessions (
            user_id TEXT PRIMARY KEY,
            page TEXT NOT NULL DEFAULT '',
            payload TEXT NOT NULL,
            expires BIGINT NOT NULL
          )
        `)
        .then(() => undefined)
        .catch(error => {
          this.schemaReady = null;
          throw error;
        });
    }
    return this.schemaReady;
  }

  async hydrate(uid: string): Promise<Session | undefined> {
    const cached = this.peekSession(uid);
    if (cached || !this.db) return cached;
    await this.init();
    const { rows } = await this.db.query<{ page: string; payload: string; expires: number | string }>(
      'SELECT page, payload, expires FROM chat_sessions WHERE user_id = $1',
      [uid],
    );
    const row = rows[0];
    if (!row) return undefined;
    const expires = Number(row.expires);
    if (expires <= Date.now()) {
      await this.db.query('DELETE FROM chat_sessions WHERE user_id = $1', [uid]);
      return undefined;
    }
    try {
      const parsed = JSON.parse(row.payload) as {
        messages?: ChatMessage[];
        pending?: PendingPreview;
        lastOrderId?: string;
      };
      const session: Session = {
        page: row.page ?? '',
        messages: Array.isArray(parsed.messages) ? parsed.messages : [],
        pending: parsed.pending,
        lastOrderId: parsed.lastOrderId,
        expires,
      };
      const remaining = Math.max(1, expires - Date.now());
      session.timer = setTimeout(() => this.clearSession(uid), remaining).unref();
      this.sessions.set(uid, session);
      return session;
    } catch {
      return undefined;
    }
  }

  async persist(uid: string): Promise<void> {
    if (!this.db) return;
    await this.init();
    const session = this.peekSession(uid);
    if (!session) {
      await this.db.query('DELETE FROM chat_sessions WHERE user_id = $1', [uid]);
      return;
    }
    const payload = JSON.stringify({
      messages: session.messages,
      ...(session.pending ? { pending: session.pending } : {}),
      ...(session.lastOrderId ? { lastOrderId: session.lastOrderId } : {}),
    });
    await this.db.query(
      `INSERT INTO chat_sessions (user_id, page, payload, expires)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO UPDATE SET
         page = EXCLUDED.page,
         payload = EXCLUDED.payload,
         expires = EXCLUDED.expires`,
      [uid, session.page, payload, session.expires],
    );
  }

  peekSession(uid: string): Session | undefined {
    const session = this.sessions.get(uid);
    if (!session || session.expires <= Date.now()) return undefined;
    return session;
  }

  touchSession(uid: string, page?: string): Session {
    let session = this.sessions.get(uid);
    const now = Date.now();
    if (!session || session.expires <= now || (page !== undefined && session.page !== page)) {
      this.clearSession(uid);
      session = { page: page ?? session?.page ?? '', messages: [], expires: 0 };
      this.sessions.set(uid, session);
    }
    clearTimeout(session.timer);
    session.expires = now + this.idleMs;
    session.timer = setTimeout(() => this.clearSession(uid), this.idleMs).unref();
    return session;
  }

  clearSession(uid: string): void {
    const session = this.sessions.get(uid);
    clearTimeout(session?.timer);
    this.sessions.delete(uid);
    if (this.db) {
      void this.init()
        .then(() => this.db?.query('DELETE FROM chat_sessions WHERE user_id = $1', [uid]))
        .catch(() => {
          // Best-effort cleanup of persisted session state.
        });
    }
  }

  clearPendingPreview(uid: string): void {
    const session = this.peekSession(uid);
    if (session) delete session.pending;
  }

  // Drop prior chat and pending approval, but retain a reference to the order
  // placed in this page until the session expires or a new chat starts.
  rememberOrder(uid: string, orderId: string): void {
    const page = this.peekSession(uid)?.page ?? '';
    this.clearSession(uid);
    this.touchSession(uid, page).lastOrderId = orderId;
  }

  recordExternalTurn(uid: string, message: string, reply: string): void {
    const session = this.touchSession(uid);
    session.messages = trimHistory([
      ...session.messages,
      { role: 'user', content: message },
      { role: 'assistant', content: reply, reasoning_content: '' },
    ]);
  }

  close(): void {
    for (const session of this.sessions.values()) {
      clearTimeout(session.timer);
    }
    this.sessions.clear();
  }
}
