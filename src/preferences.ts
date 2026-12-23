import { blockReason, type Catalog, type Profile } from './catalog.js';
import type { CartItem, TrackedOrder } from './commerce.js';

export type UsualItem = {
  dish_id: string;
  name: string;
  qty: number;
  price: number;
  eligible_now: boolean;
  blocked_reason: string | null;
};

export type UsualOrder = {
  restaurant_id: string;
  restaurant_name: string;
  cuisine: string;
  order_count: number;
  items: UsualItem[];
  total: number;
  available_now: boolean;
  unavailable_reason: string | null;
  suggestion_prompt: string;
};

export type FavoriteDish = {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  times_ordered: number;
  typical_qty: number;
  price: number;
  eligible_now: boolean;
};

export type OrderPreferences = {
  total_orders: number;
  favorite_cuisines: string[];
  typical_spend: number | null;
  preferred_spice_level: number | null;
  usual_orders: UsualOrder[];
  favorite_dishes: FavoriteDish[];
};

const MAX_USUAL_ORDERS = 5;
const MAX_FAVORITE_DISHES = 5;
const MAX_FAVORITE_CUISINES = 3;

export function normalizeRestaurantQuery(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/['\u2019]s\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function restaurantMatchesQuery(restaurantName: string, rawQuery: string): boolean {
  const query = normalizeRestaurantQuery(rawQuery);
  if (!query) return true;
  const target = normalizeRestaurantQuery(restaurantName);
  if (target.includes(query)) return true;
  const tokens = query.split(' ').filter(token => token.length >= 2);
  return tokens.length > 0 && tokens.every(token => target.includes(token));
}

function itemSetSignature(items: readonly CartItem[]): string {
  return [...items]
    .sort((a, b) => a.dish_id.localeCompare(b.dish_id))
    .map(item => `${item.dish_id}:${item.qty}`)
    .join('|');
}

type ComboStats = {
  count: number;
  firstSeenIndex: number;
  items: readonly CartItem[];
};

type RestaurantStats = {
  restaurantId: string;
  orderCount: number;
  firstSeenIndex: number;
  combos: Map<string, ComboStats>;
};

type DishStats = {
  dishId: string;
  restaurantId: string;
  timesOrdered: number;
  totalQty: number;
  firstSeenIndex: number;
};

function evaluateUsualOrder(
  stats: RestaurantStats,
  catalog: Catalog,
  profile: Profile,
): UsualOrder | null {
  const restaurant = catalog.restaurantsById.get(stats.restaurantId);
  if (!restaurant) return null;

  const bestCombo = [...stats.combos.values()].sort(
    (a, b) => b.count - a.count || a.firstSeenIndex - b.firstSeenIndex,
  )[0];
  if (!bestCombo) return null;

  const inCity = restaurant.city.toLowerCase() === profile.city.trim().toLowerCase();
  const items: UsualItem[] = bestCombo.items.map(item => {
    const dish = catalog.dishesById.get(item.dish_id);
    if (!dish) {
      return {
        dish_id: item.dish_id,
        name: item.name,
        qty: item.qty,
        price: item.price,
        eligible_now: false,
        blocked_reason: 'Dish no longer available',
      };
    }
    const reason = blockReason(profile, dish);
    return {
      dish_id: dish.id,
      name: dish.name,
      qty: item.qty,
      price: dish.price,
      eligible_now: reason === null,
      blocked_reason: reason,
    };
  });

  let unavailableReason: string | null = null;
  if (!inCity) {
    unavailableReason = `Restaurant is in ${restaurant.city}, not your current city (${profile.city}).`;
  } else if (!restaurant.is_open) {
    unavailableReason = 'Restaurant is currently closed.';
  } else {
    const blockedItem = items.find(item => !item.eligible_now);
    if (blockedItem) {
      unavailableReason = `${blockedItem.name}: ${blockedItem.blocked_reason}`;
    }
  }

  const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
  return {
    restaurant_id: restaurant.id,
    restaurant_name: restaurant.name,
    cuisine: restaurant.cuisine,
    order_count: stats.orderCount,
    items,
    total,
    available_now: unavailableReason === null && items.length > 0,
    unavailable_reason: unavailableReason,
    suggestion_prompt: `Your usual from ${restaurant.name}?`,
  };
}

/**
 * Derive preference memory from past non-cancelled orders (newest first).
 * Never exposes order IDs or raw receipts; re-validates every dish against
 * the current catalog and customer profile.
 */
export function deriveOrderPreferences(
  orders: readonly TrackedOrder[],
  catalog: Catalog,
  profile: Profile,
  restaurantQuery?: string,
): OrderPreferences {
  const completed = orders.filter(order => order.status !== 'CANCELLED' && order.cart.items.length > 0);
  if (!completed.length) {
    return {
      total_orders: 0,
      favorite_cuisines: [],
      typical_spend: null,
      preferred_spice_level: null,
      usual_orders: [],
      favorite_dishes: [],
    };
  }

  const restaurantMap = new Map<string, RestaurantStats>();
  const dishMap = new Map<string, DishStats>();
  const cuisineCounts = new Map<string, number>();
  let totalSpend = 0;
  let spiceSum = 0;
  let spiceCount = 0;

  completed.forEach((order, index) => {
    totalSpend += order.cart.total;
    const restaurantId = order.cart.restaurant_id;
    if (restaurantId) {
      const restaurant = catalog.restaurantsById.get(restaurantId);
      if (restaurant) {
        cuisineCounts.set(restaurant.cuisine, (cuisineCounts.get(restaurant.cuisine) ?? 0) + 1);
      }
      let rStats = restaurantMap.get(restaurantId);
      if (!rStats) {
        rStats = { restaurantId, orderCount: 0, firstSeenIndex: index, combos: new Map() };
        restaurantMap.set(restaurantId, rStats);
      }
      rStats.orderCount++;
      const sig = itemSetSignature(order.cart.items);
      const combo = rStats.combos.get(sig);
      if (combo) combo.count++;
      else rStats.combos.set(sig, { count: 1, firstSeenIndex: index, items: order.cart.items });
    }

    for (const item of order.cart.items) {
      const dish = catalog.dishesById.get(item.dish_id);
      if (dish) {
        spiceSum += dish.spice_level * item.qty;
        spiceCount += item.qty;
      }
      const existing = dishMap.get(item.dish_id);
      if (existing) {
        existing.timesOrdered++;
        existing.totalQty += item.qty;
      } else {
        dishMap.set(item.dish_id, {
          dishId: item.dish_id,
          restaurantId: item.restaurant_id,
          timesOrdered: 1,
          totalQty: item.qty,
          firstSeenIndex: index,
        });
      }
    }
  });

  const filter = restaurantQuery?.trim();
  const usualOrders = [...restaurantMap.values()]
    .sort((a, b) => b.orderCount - a.orderCount || a.firstSeenIndex - b.firstSeenIndex)
    .map(stats => evaluateUsualOrder(stats, catalog, profile))
    .filter((entry): entry is UsualOrder => entry !== null)
    .filter(entry => !filter || restaurantMatchesQuery(entry.restaurant_name, filter))
    .slice(0, MAX_USUAL_ORDERS);

  const favoriteDishes = [...dishMap.values()]
    .sort((a, b) => b.timesOrdered - a.timesOrdered || a.firstSeenIndex - b.firstSeenIndex)
    .map(stats => {
      const dish = catalog.dishesById.get(stats.dishId);
      const restaurant = catalog.restaurantsById.get(stats.restaurantId);
      if (!dish || !restaurant) return null;
      if (filter && !restaurantMatchesQuery(restaurant.name, filter)) return null;
      const inCity = restaurant.city.toLowerCase() === profile.city.trim().toLowerCase();
      return {
        dish_id: dish.id,
        name: dish.name,
        restaurant_id: restaurant.id,
        restaurant_name: restaurant.name,
        times_ordered: stats.timesOrdered,
        typical_qty: Math.max(1, Math.round(stats.totalQty / stats.timesOrdered)),
        price: dish.price,
        eligible_now: inCity && restaurant.is_open && blockReason(profile, dish) === null,
      };
    })
    .filter((entry): entry is FavoriteDish => entry !== null)
    .slice(0, MAX_FAVORITE_DISHES);

  const favoriteCuisines = [...cuisineCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_FAVORITE_CUISINES)
    .map(([cuisine]) => cuisine);

  return {
    total_orders: completed.length,
    favorite_cuisines: favoriteCuisines,
    typical_spend: Math.round(totalSpend / completed.length),
    preferred_spice_level: spiceCount > 0 ? Math.round((spiceSum / spiceCount) * 10) / 10 : null,
    usual_orders: usualOrders,
    favorite_dishes: favoriteDishes,
  };
}
