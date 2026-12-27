import type { Preview } from '../commerce.js';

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

  constructor(private readonly idleMs = IDLE_MS) {}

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
    session.timer = setTimeout(() => this.clearSession(uid), this.idleMs);
    if (typeof session.timer.unref === 'function') session.timer.unref();
    return session;
  }

  clearSession(uid: string): void {
    const session = this.sessions.get(uid);
    clearTimeout(session?.timer);
    this.sessions.delete(uid);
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
