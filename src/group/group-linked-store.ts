import type { CommerceService } from '../commerce.js';
import type { Database } from '../db.js';
import { GroupStore, type GroupStoreClockOptions } from './group-db.js';
import type { GroupLinkStore } from './group-links.js';

/**
 * Base for the stores that act on one host's shared order: they all read the
 * commerce service and resolve membership through the group link store.
 */
export abstract class GroupLinkedStore extends GroupStore {
  constructor(
    protected readonly service: CommerceService,
    protected readonly links: GroupLinkStore,
    db: Database,
    options: GroupStoreClockOptions = {},
  ) {
    super(db, options);
  }
}
