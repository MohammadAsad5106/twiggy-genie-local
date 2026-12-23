import type { Approval, Catalog, MenuResult, Profile, SearchQuery, SearchResult } from '../catalog.js';
import type { Cart, CommerceService, OrderingService, PlaceResult, Preview, TrackedOrder } from '../commerce.js';
import { HttpError } from '../http/errors.js';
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

  private ensureActiveMembership(uid: string): void {
    if (uid !== this.participantUid) {
      throw new HttpError(403, 'Participant service is bound to a different user.');
    }
    if (this.groups.membership(this.participantUid)?.owner !== this.hostUid) {
      throw new HttpError(400, 'The shared order has ended.');
    }
  }

  getCatalog(): Catalog {
    return this.service.getCatalog();
  }

  profile(uid: string): Profile {
    return this.service.profile(uid);
  }

  search(uid: string, query: SearchQuery = {}): SearchResult[] {
    this.ensureActiveMembership(uid);
    return this.groups.searchForParticipant(this.hostUid, this.participantUid, query);
  }

  menu(uid: string, restaurantId: string): MenuResult {
    this.ensureActiveMembership(uid);
    return this.groups.menuForParticipant(this.hostUid, this.participantUid, restaurantId);
  }

  cart(uid: string): Cart {
    this.ensureActiveMembership(uid);
    return this.service.cart(this.hostUid);
  }

  setCartItem(uid: string, dishId: string, quantity: number): Cart {
    this.ensureActiveMembership(uid);
    const updated = this.groups.setCartItem(this.hostUid, this.participantUid, dishId, quantity);
    // Notify caller to invalidate only the host's pending preview without coupling to SessionStore.
    this.onCartMutated?.(this.hostUid);
    return updated;
  }

  preview(_uid: string): Preview {
    throw new HttpError(403, HOST_ONLY_MESSAGE);
  }

  place(_uid: string, _previewId: string, _approval: Approval): PlaceResult {
    throw new HttpError(403, HOST_ONLY_MESSAGE);
  }

  reject(_uid: string, _previewId: string): { rejected: true } {
    throw new HttpError(403, HOST_ONLY_MESSAGE);
  }

  invalidatePreviews(_uid: string): void {
    throw new HttpError(403, HOST_ONLY_MESSAGE);
  }

  repeatLast(_uid: string): Preview {
    throw new HttpError(403, HOST_ONLY_MESSAGE);
  }

  recentOrders(uid: string, limit?: number): TrackedOrder[] {
    return this.service.recentOrders(uid, limit);
  }

  track(uid: string, orderId: string): TrackedOrder {
    return this.service.track(uid, orderId);
  }

  cancel(uid: string, orderId: string): TrackedOrder {
    return this.service.cancel(uid, orderId);
  }
}

export function groupService(
  service: CommerceService,
  groups: GroupOrders,
  user: string,
  onCartMutated?: (hostUid: string) => void,
): OrderingService {
  const member = groups.membership(user);
  if (!member) return service;
  return new ParticipantOrderingService(service, groups, member.owner, user, onCartMutated);
}
