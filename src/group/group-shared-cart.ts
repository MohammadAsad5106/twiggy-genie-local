import { MAX_ITEM_QUANTITY, sameCity, type MenuResult, type SearchQuery, type SearchResult } from '../catalog.js';
import type { Cart, CommerceService } from '../commerce.js';
import { HttpError } from '../errors.js';
import type { GroupBudgetApprovalStore } from './group-budget-approvals.js';
import type { GroupLinkStore } from './group-links.js';

/**
 * Cart-side actions a participant takes on the host's cart: shared search,
 * menus that respect both diets, and quantity edits that keep over-budget
 * approvals in step.
 */
export class GroupSharedCart {
  constructor(
    private readonly service: CommerceService,
    private readonly links: GroupLinkStore,
    private readonly approvals: GroupBudgetApprovalStore,
  ) {}

  async searchForParticipant(
    hostUid: string,
    participantUid: string,
    query: SearchQuery = {},
  ): Promise<SearchResult[]> {
    const sharedCity = await this.links.requireMatchingCity(hostUid, participantUid);
    if (query.city && !sameCity(query.city, sharedCity)) {
      throw new HttpError(400, 'Search must use the shared order city.');
    }
    const cart = await this.service.cart(hostUid);
    const results = (await this.service.search(participantUid, { ...query, city: sharedCity })).filter(
      restaurant => !cart.restaurant_id || restaurant.id === cart.restaurant_id,
    );
    const filtered: SearchResult[] = [];
    for (const restaurant of results) {
      const hostDishes = (await this.service.menu(hostUid, restaurant.id)).dishes;
      const allowedForHost = new Set(hostDishes.filter(dish => !dish.blocked_for_you).map(dish => dish.id));
      const matchingDishes = restaurant.matching_dishes.filter(dish => allowedForHost.has(dish.id));
      if (matchingDishes.length > 0) {
        filtered.push({ ...restaurant, matching_dishes: matchingDishes });
      }
    }
    return filtered;
  }

  async menuForParticipant(
    hostUid: string,
    participantUid: string,
    restaurantId: string,
  ): Promise<MenuResult> {
    const sharedCity = await this.links.requireMatchingCity(hostUid, participantUid);
    const cart = await this.service.cart(hostUid);
    const participantMenu = await this.service.menu(participantUid, restaurantId);
    if (
      !sameCity(participantMenu.restaurant.city, sharedCity) ||
      (cart.restaurant_id && cart.restaurant_id !== restaurantId)
    ) {
      throw new HttpError(400, 'Restaurant is unavailable for this shared order.');
    }
    const hostMenu = await this.service.menu(hostUid, restaurantId);
    const hostBlocks = new Map(hostMenu.dishes.map(dish => [dish.id, dish.blocked_for_you]));
    return {
      ...participantMenu,
      dishes: participantMenu.dishes.map(dish => ({
        ...dish,
        blocked_for_you: dish.blocked_for_you ?? hostBlocks.get(dish.id) ?? null,
      })),
    };
  }

  async setCartItem(
    hostUid: string,
    participantUid: string,
    dishId: string,
    quantity: number,
  ): Promise<Cart> {
    const sharedCity = await this.links.requireMatchingCity(hostUid, participantUid);
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new HttpError(400, 'Choose a valid dish and quantity.');
    }
    const previousCart = await this.service.cart(hostUid);
    const previousQty = previousCart.items.find(item => item.dish_id === dishId)?.qty ?? 0;
    let updated: Cart;
    if (quantity === 0) {
      updated = await this.service.setCartItem(hostUid, dishId, 0);
    } else {
      const participantCheck = await this.service.checkDishForUser(participantUid, dishId);
      if (!participantCheck.restaurant.is_open) {
        throw new HttpError(400, 'Restaurant is closed');
      }
      if (!sameCity(participantCheck.restaurant.city, sharedCity)) {
        throw new HttpError(400, 'Dish is unavailable for your preferences or city.');
      }
      if (participantCheck.blockReason) {
        throw new HttpError(400, `Dish is unavailable for your preferences: ${participantCheck.blockReason}`);
      }
      updated = await this.service.setCartItem(hostUid, dishId, quantity);
    }
    await this.approvals.syncAfterParticipantEdit(
      hostUid,
      participantUid,
      updated.total,
      quantity > previousQty,
    );
    return updated;
  }
}
