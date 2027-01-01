import { HttpError } from './errors.js';

/**
 * Runtime-neutral guard that keeps one agent turn at a time per user (and per
 * shared group owner) across the Node server and the Workers Durable Object.
 * Every method takes the same `owners` list so a solo request passes `[]` and a
 * shared-order request passes each owner whose cart it touches.
 */
export type LockOwners = readonly (string | null)[];

export class OrderLockCoordinator {
  private readonly activeUsers = new Set<string>();
  private readonly activeGroups = new Set<string>();

  isBusy(uid: string, owners: LockOwners = []): boolean {
    if (this.activeUsers.has(uid) || this.activeGroups.has(uid)) return true;
    for (const owner of owners) {
      if (owner && (this.activeGroups.has(owner) || this.activeUsers.has(owner))) {
        return true;
      }
    }
    return false;
  }

  assertIdle(uid: string, owners: LockOwners = []): void {
    if (this.isBusy(uid, owners)) {
      throw new HttpError(409, 'A response is already in progress for this order');
    }
  }

  async withLock<T>(uid: string, owners: LockOwners, work: () => Promise<T>): Promise<T> {
    this.assertIdle(uid, owners);
    const claimed = owners.filter((owner): owner is string => Boolean(owner));
    this.activeUsers.add(uid);
    for (const owner of claimed) this.activeGroups.add(owner);
    try {
      return await work();
    } finally {
      this.activeUsers.delete(uid);
      for (const owner of claimed) this.activeGroups.delete(owner);
    }
  }
}
