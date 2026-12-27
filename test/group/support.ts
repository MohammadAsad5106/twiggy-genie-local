import { SessionStore } from '../../src/agent/session.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { CommerceService, type Clock } from '../../src/commerce.js';
import type { Database } from '../../src/db.js';
import { GroupOrderStore } from '../../src/group/group.js';
import { TEST_PASSWORD, TEST_PROFILE } from '../support/http.js';
import { createMemoryDatabase } from '../support/memory-db.js';

export type GroupTestSetup = {
  db: Database;
  service: CommerceService;
  groups: GroupOrderStore;
  sessions: SessionStore;
  host: string;
  guest: string;
};

export type GroupTestOptions = { now?: Clock };

/** In-process host/guest pair sharing one commerce service, clock and database. */
export async function setup(options?: GroupTestOptions): Promise<GroupTestSetup> {
  const db = createMemoryDatabase();
  const service = new CommerceService(db, loadDefaultCatalog(), undefined, { now: options?.now });
  const groups = new GroupOrderStore(service, db, { now: options?.now });
  const sessions = new SessionStore();
  const host = (await service.register('host@example.test', TEST_PASSWORD, TEST_PROFILE)).id;
  const guest = (await service.register('guest@example.test', TEST_PASSWORD, TEST_PROFILE)).id;
  return { db, service, groups, sessions, host, guest };
}
