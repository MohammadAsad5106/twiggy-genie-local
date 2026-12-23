import type { Approval, Catalog, MenuResult, Profile, SearchQuery, SearchResult } from '../catalog.js';
import type { Cart, CommerceService, OrderingService, PlaceResult, Preview, TrackedOrder, UsualOrderPreview } from '../commerce.js';
import { HttpError } from '../http/errors.js';
import type { OrderPreferences } from '../preferences.js';
import type { GroupOrders } from './group.js';

const HOST_ONLY_MESSAGE = 'Only the host can review or place the shared order.';

/**
 * Explicit participant adapter implementing OrderingService without JS Proxy indirection.
 * The participant remains the actor for preferences and order history; only the shared cart is delegated.
 */
export class ParticipantOrderingService implements OrderingService {
  readonly groupMode = 'participant' as const;

  constructor(
    private readonly service: CommerceService,
    private readonly groups: GroupOrders,
    private readonly hostUid: string,
    private readonly participantUid: string,
    private readonly onCartMutated?: (hostUid: string) => void,
  ) {}

  private async ensureActiveMembership(uid: string): Promise<void> {
    if (uid !== this.participantUid) {
      throw new HttpError(403, 'Participant service is bound to a different user.');
    }
    const membership = await this.groups.membership(this.participantUid);
    if (membership?.owner !== this.hostUid) {
      throw new HttpError(400, 'The shared order has ended.');
    }
  }

  getCatalog(): Catalog {
    return this.service.getCatalog();
  }

  profile(uid: string): Promise<Profile> {
    return this.service.profile(uid);
  }

  async search(uid: string, query: SearchQuery = {}): Promise<SearchResult[]> {
    await this.ensureActiveMembership(uid);
    return this.groups.searchForParticipant(this.hostUid, this.participantUid, query);
  }

  async menu(uid: string, restaurantId: string): Promise<MenuResult> {
    await this.ensureActiveMembership(uid);
    return this.groups.menuForParticipant(this.hostUid, this.participantUid, restaurantId);
  }

  async cart(uid: string): Promise<Cart> {
    await this.ensureActiveMembership(uid);
    return this.service.cart(this.hostUid);
  }

  async setCartItem(uid: string, dishId: string, quantity: number): Promise<Cart> {
    await this.ensureActiveMembership(uid);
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

  repeatLast(_uid: string): Promise<Preview> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  orderPreferences(uid: string, restaurantQuery?: string): Promise<OrderPreferences> {
    return this.service.orderPreferences(uid, restaurantQuery);
  }

  orderUsual(_uid: string, _restaurantQuery?: string): Promise<UsualOrderPreview> {
    return Promise.reject(new HttpError(403, HOST_ONLY_MESSAGE));
  }

  recentOrders(uid: string, limit?: number): Promise<TrackedOrder[]> {
    return this.service.recentOrders(uid, limit);
  }

  track(uid: string, orderId: string): Promise<TrackedOrder> {
    return this.service.track(uid, orderId);
  }

  cancel(uid: string, orderId: string): Promise<TrackedOrder> {
    return this.service.cancel(uid, orderId);
  }
}

export async function groupService(
  service: CommerceService,
  groups: GroupOrders,
  user: string,
  onCartMutated?: (hostUid: string) => void,
): Promise<OrderingService> {
  const member = await groups.membership(user);
  if (!member) return service;
  return new ParticipantOrderingService(service, groups, member.owner, user, onCartMutated);
}
