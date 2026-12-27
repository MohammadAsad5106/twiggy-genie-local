import type { Approval, Catalog, MenuResult, Profile, SearchQuery, SearchResult } from '../catalog.js';
import type { Cart, CommerceService, OrderingService, PlaceResult, Preview, TrackedOrder, UsualOrderPreview } from '../commerce.js';
import { HttpError } from '../errors.js';
import type { OrderPreferences } from '../order-model.js';
import type { GroupOrderStore } from './group.js';

const HOST_ONLY_MESSAGE = 'Only the host can review or place the shared order.';

/**
 * Shared plumbing for the two shared-order roles: every uid-taking call must be
 * the user the adapter is bound to (403 otherwise) before it reaches the
 * underlying commerce service. Subclasses add the role's extra gating and
 * replace the calls that must not reach the plain service.
 */
abstract class BoundOrderingService implements OrderingService {
  constructor(protected readonly service: CommerceService) {}

  protected abstract requireActor(uid: string): Promise<void>;

  getCatalog(): Catalog {
    return this.service.getCatalog();
  }

  async profile(uid: string): Promise<Profile> {
    await this.requireActor(uid);
    return this.service.profile(uid);
  }

  async search(uid: string, query?: SearchQuery): Promise<SearchResult[]> {
    await this.requireActor(uid);
    return this.service.search(uid, query);
  }

  async menu(uid: string, restaurantId: string): Promise<MenuResult> {
    await this.requireActor(uid);
    return this.service.menu(uid, restaurantId);
  }

  async cart(uid: string): Promise<Cart> {
    await this.requireActor(uid);
    return this.service.cart(uid);
  }

  async setCartItem(uid: string, dishId: string, quantity: number): Promise<Cart> {
    await this.requireActor(uid);
    return this.service.setCartItem(uid, dishId, quantity);
  }

  async preview(uid: string): Promise<Preview> {
    await this.requireActor(uid);
    return this.service.preview(uid);
  }

  async place(uid: string, previewId: string, approval: Approval): Promise<PlaceResult> {
    await this.requireActor(uid);
    return this.service.place(uid, previewId, approval);
  }

  async reject(uid: string, previewId: string): Promise<{ rejected: true }> {
    await this.requireActor(uid);
    return this.service.reject(uid, previewId);
  }

  async invalidatePreviews(uid: string): Promise<void> {
    await this.requireActor(uid);
    return this.service.invalidatePreviews(uid);
  }

  async recentOrders(uid: string, limit?: number): Promise<TrackedOrder[]> {
    await this.requireActor(uid);
    return this.service.recentOrders(uid, limit);
  }

  async orderPreferences(uid: string, restaurantQuery?: string): Promise<OrderPreferences> {
    await this.requireActor(uid);
    return this.service.orderPreferences(uid, restaurantQuery);
  }

  async orderUsual(uid: string, restaurantQuery?: string): Promise<UsualOrderPreview> {
    await this.requireActor(uid);
    return this.service.orderUsual(uid, restaurantQuery);
  }

  async repeatLast(uid: string): Promise<Preview> {
    await this.requireActor(uid);
    return this.service.repeatLast(uid);
  }

  async track(uid: string, orderId: string): Promise<TrackedOrder> {
    await this.requireActor(uid);
    return this.service.track(uid, orderId);
  }

  async cancel(uid: string, orderId: string): Promise<TrackedOrder> {
    await this.requireActor(uid);
    return this.service.cancel(uid, orderId);
  }
}

/**
 * Participant adapter implementing OrderingService without JS Proxy indirection.
 * The participant remains the actor for preferences and order history; only the
 * shared cart, search and menu are delegated to the group store.
 */
export class ParticipantOrderingService extends BoundOrderingService {
  readonly groupMode = 'participant' as const;

  constructor(
    service: CommerceService,
    private readonly groups: GroupOrderStore,
    private readonly hostUid: string,
    private readonly participantUid: string,
    private readonly onCartMutated?: (hostUid: string) => void,
  ) {
    super(service);
  }

  protected async requireActor(uid: string): Promise<void> {
    if (uid !== this.participantUid) {
      throw new HttpError(403, 'Participant service is bound to a different user.');
    }
    const membership = await this.groups.membership(this.participantUid);
    if (membership?.owner !== this.hostUid) {
      throw new HttpError(400, 'The shared order has ended.');
    }
  }

  async search(uid: string, query: SearchQuery = {}): Promise<SearchResult[]> {
    await this.requireActor(uid);
    return this.groups.searchForParticipant(this.hostUid, this.participantUid, query);
  }

  async menu(uid: string, restaurantId: string): Promise<MenuResult> {
    await this.requireActor(uid);
    return this.groups.menuForParticipant(this.hostUid, this.participantUid, restaurantId);
  }

  async cart(uid: string): Promise<Cart> {
    await this.requireActor(uid);
    return this.service.cart(this.hostUid);
  }

  async setCartItem(uid: string, dishId: string, quantity: number): Promise<Cart> {
    await this.requireActor(uid);
    const updated = await this.groups.setCartItem(this.hostUid, this.participantUid, dishId, quantity);
    // Notify caller to invalidate only the host's pending preview without coupling to SessionStore.
    this.onCartMutated?.(this.hostUid);
    return updated;
  }

  preview(_uid: string): Promise<Preview> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  place(_uid: string, _previewId: string, _approval: Approval): Promise<PlaceResult> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  reject(_uid: string, _previewId: string): Promise<{ rejected: true }> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  invalidatePreviews(_uid: string): Promise<void> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  orderUsual(_uid: string, _restaurantQuery?: string): Promise<UsualOrderPreview> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  repeatLast(_uid: string): Promise<Preview> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }
}

/** Host-side adapter: the host is the only user who may place the shared order. */
export class HostGroupOrderingService extends BoundOrderingService {
  constructor(
    service: CommerceService,
    private readonly groups: GroupOrderStore,
    private readonly hostUid: string,
  ) {
    super(service);
  }

  protected async requireActor(uid: string): Promise<void> {
    if (uid !== this.hostUid) {
      throw new HttpError(403, 'Host service is bound to a different user.');
    }
  }

  async place(uid: string, previewId: string, approval: Approval): Promise<PlaceResult> {
    await this.requireActor(uid);
    await this.groups.assertNoPendingBudgetApprovals(this.hostUid);
    return this.service.place(uid, previewId, approval);
  }
}

export async function groupService(
  service: CommerceService,
  groups: GroupOrderStore,
  user: string,
  onCartMutated?: (hostUid: string) => void,
): Promise<OrderingService> {
  const member = await groups.membership(user);
  if (member) {
    return new ParticipantOrderingService(service, groups, member.owner, user, onCartMutated);
  }
  if (await groups.groupCode(user)) {
    return new HostGroupOrderingService(service, groups, user);
  }
  return service;
}
