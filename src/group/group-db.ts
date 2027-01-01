import type { Clock } from '../commerce.js';
import type { Database } from '../db.js';

export type GroupStoreClockOptions = { now?: Clock };

/**
 * Shared scaffold for the group stores: every store reads and writes through the
 * same database and resolves the same injectable clock, so the field and
 * constructor wiring lives here once instead of being copied into each store.
 */
export abstract class GroupStore {
  protected readonly now: Clock;

  protected constructor(
    protected readonly db: Database,
    options: GroupStoreClockOptions = {},
  ) {
    this.now = options.now ?? Date.now;
  }
}
