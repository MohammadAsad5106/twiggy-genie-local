import { AccountStore, generateId, type AuthResult } from './auth.js';
import {
  blockReason,
  HIGH_VALUE_THRESHOLD_INR,
  isOverBudget,
  MAX_ITEM_QUANTITY,
  sameCity,
  searchCatalog,
  toPublicRestaurant,
  type Approval,
  type Catalog,
  type Dish,
  type MenuResult,
  type Profile,
  type Restaurant,
  type SearchQuery,
  type SearchResult,
} from './catalog.js';
import type { Database, Queryable } from './db.js';
import { HttpError } from './errors.js';
import { lazyInit } from './init.js';
import { estimateOrderEta, OrderHistory, type Clock } from './order-history.js';
import type {
  Cart,
  NextApproval,
  OrderChangeListener,
  OrderPreferences,
  OrderingService,
  OrderSnapshot,
  PlaceResult,
  Preview,
  TrackedOrder,
  UsualOrderPreview,
} from './order-model.js';
import { deriveOrderPreferences } from './preferences.js';

export type { AuthResult } from './auth.js';
export type { Clock } from './order-history.js';
export { isPlaceResult, isPreview } from './order-guards.js';

export type {
  Cart,
  CartItem,
  NextApproval,
  OrderChangeEvent,
  OrderChangeListener,
  OrderingService,
  OrderPreferences,
  OrderSnapshot,
  PlaceResult,
  Preview,
  TrackedOrder,
  UsualOrderPreview,
} from './order-model.js';

export type DishCheckResult = {
  dish: Dish;
  restaurant: Restaurant;
  blockReason: string | null;
};

type CartRow = { dish_id: string; qty: number | string };
type PreviewRow = {
  id: string;
  user_id: string;
  cart: string;
  expires: number | string;
  stage: number | string;
  used: number | string;
};

type ApprovalGateResult = Extract<
  PlaceResult,
  { outcome: 'budget_approved' | 'second_confirmation_required' }
>;

const MS_PER_SECOND = 1_000;
const PREVIEW_TTL_SECONDS = 300;
const PREVIEW_TTL_MS = PREVIEW_TTL_SECONDS * MS_PER_SECOND;
export const DEFAULT_ORDER_STAGE_STEP_MS = 20_000;
const PREFERENCE_HISTORY_LIMIT = 50;
const ALLERGEN_NOTICE = 'Dataset labels do not guarantee allergen safety.';

const STAGE_INITIAL = 0;
const STAGE_BUDGET_APPROVED = 1;
const STAGE_FIRST_CONFIRMED = 2;

/**
 * The approval ladder, computed only here so the transports and chat agent read
 * one service-owned value instead of re-deriving the budget and high-value gates.
 */
function nextApprovalFor(
  stage: number,
  total: number,
  budget: number | null | undefined,
): NextApproval {
  if (stage === STAGE_INITIAL && isOverBudget(total, budget)) return 'approve_budget';
  if (stage === STAGE_FIRST_CONFIRMED) return 'confirm_again';
  return total > HIGH_VALUE_THRESHOLD_INR ? 'confirm_order' : 'place';
}

export class CommerceService implements OrderingService {
  private readonly db: Database;
  private readonly catalog: Catalog;
  private readonly accounts: AccountStore;
  private readonly history: OrderHistory;
  private readonly now: Clock;
  readonly init: () => Promise<void>;

  constructor(
    db: Database,
    catalog: Catalog,
    orderStageStepMs = DEFAULT_ORDER_STAGE_STEP_MS,
    options: { now?: Clock } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.db = db;
    this.catalog = catalog;
    this.accounts = new AccountStore(db);
    this.history = new OrderHistory(catalog, orderStageStepMs, { now: this.now });
    this.init = lazyInit(() => this.initSchema());
  }

  getOrderStageStepMs(): number {
    return this.history.getOrderStageStepMs();
  }

  onOrderChange(listener: OrderChangeListener): () => void {
    return this.history.onOrderChange(listener);
  }

  private async initSchema(): Promise<void> {
    await this.accounts.init();
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS cart (
        user_id TEXT NOT NULL,
        dish_id TEXT NOT NULL,
        qty INTEGER NOT NULL,
        PRIMARY KEY (user_id, dish_id)
      )
    `);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS previews (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        cart TEXT NOT NULL,
        expires BIGINT NOT NULL,
        stage INTEGER NOT NULL DEFAULT 0,
        used INTEGER NOT NULL DEFAULT 0
      )
    `);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS orders (
        seq BIGSERIAL UNIQUE,
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        preview_id TEXT UNIQUE NOT NULL,
        cart TEXT NOT NULL,
        created BIGINT NOT NULL,
        cancelled INTEGER NOT NULL DEFAULT 0
      )
    `);
  }

  getCatalog(): Catalog {
    return this.catalog;
  }

  private requireDish(dishId: string): Dish {
    const dish = this.catalog.dishesById.get(dishId);
    if (!dish) throw new HttpError(404, 'Dish not found');
    return dish;
  }

  private requireRestaurant(restaurantId: string): Restaurant {
    const restaurant = this.catalog.restaurantsById.get(restaurantId);
    if (!restaurant) throw new HttpError(404, 'Restaurant not found');
    return restaurant;
  }

  private computeEta(cart: Cart, profile: Profile, restaurant: Restaurant): number {
    return estimateOrderEta(this.catalog, cart, profile, restaurant);
  }

  register(email: string, password: string, rawProfile: unknown): Promise<AuthResult> {
    return this.accounts.register(email, password, rawProfile);
  }

  createEvalToken(rawProfile: unknown): Promise<AuthResult> {
    return this.accounts.createEvalToken(rawProfile);
  }

  login(email: string, password: string): Promise<AuthResult> {
    return this.accounts.login(email, password);
  }

  authenticateToken(token: string): Promise<{ id: string; profile: Profile }> {
    return this.accounts.authenticateToken(token);
  }

  async setProfile(uid: string, rawProfile: unknown): Promise<Profile> {
    await this.init();
    const profile = await this.accounts.setProfile(uid, rawProfile);
    await this.invalidatePreviewsWith(this.db, uid);
    return profile;
  }

  private async invalidatePreviewsWith(q: Queryable, uid: string): Promise<void> {
    await q.query('UPDATE previews SET used = 1 WHERE user_id = $1 AND used = 0', [uid]);
  }

  async invalidatePreviews(uid: string): Promise<void> {
    await this.init();
    await this.invalidatePreviewsWith(this.db, uid);
  }

  async reject(uid: string, previewId: string): Promise<{ rejected: true }> {
    await this.init();
    const result = await this.db.query(
      'UPDATE previews SET used = 1 WHERE id = $1 AND user_id = $2 AND used = 0',
      [previewId, uid],
    );
    if (!result.rowCount) throw new HttpError(404, 'Preview not found or already used');
    return { rejected: true };
  }

  private profileWith(q: Queryable, uid: string): Promise<Profile> {
    return this.accounts.profileWith(q, uid);
  }

  async profile(uid: string): Promise<Profile> {
    await this.init();
    return this.profileWith(this.db, uid);
  }

  async checkDishForUser(uid: string, dishId: string): Promise<DishCheckResult> {
    await this.init();
    const dish = this.requireDish(dishId);
    const restaurant = this.requireRestaurant(dish.restaurant_id);
    const userProfile = await this.profileWith(this.db, uid);
    return { dish, restaurant, blockReason: blockReason(userProfile, dish) };
  }

  async search(uid: string, query?: SearchQuery): Promise<SearchResult[]> {
    await this.init();
    const userProfile = await this.profileWith(this.db, uid);
    return searchCatalog(this.catalog, userProfile, query);
  }

  async menu(uid: string, restaurantId: string): Promise<MenuResult> {
    await this.init();
    const restaurant = this.requireRestaurant(restaurantId);
    const profile = await this.profileWith(this.db, uid);
    const restaurantDishes = this.catalog.dishesByRestaurant.get(restaurantId) ?? [];
    return {
      restaurant: toPublicRestaurant(restaurant),
      dishes: restaurantDishes.map(dish => ({ ...dish, blocked_for_you: blockReason(profile, dish) })),
      allergen_notice: ALLERGEN_NOTICE,
    };
  }

  private async cartWith(q: Queryable, uid: string): Promise<Cart> {
    const { rows } = await q.query<CartRow>(
      'SELECT dish_id, qty FROM cart WHERE user_id = $1 ORDER BY dish_id',
      [uid],
    );
    const items = rows.map(row => {
      const dish = this.requireDish(row.dish_id);
      return {
        dish_id: dish.id,
        name: dish.name,
        restaurant_id: dish.restaurant_id,
        qty: Number(row.qty),
        price: dish.price,
      };
    });
    const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    return { items, total, restaurant_id: items[0]?.restaurant_id ?? null };
  }

  async cart(uid: string): Promise<Cart> {
    await this.init();
    return this.cartWith(this.db, uid);
  }

  private async setCartItemWith(q: Queryable, uid: string, dishId: string, quantity: number): Promise<Cart> {
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new HttpError(400, `Quantity must be an integer from 0 to ${MAX_ITEM_QUANTITY}`);
    }
    const dish = this.requireDish(dishId);
    if (quantity === 0) {
      await q.query('DELETE FROM cart WHERE user_id = $1 AND dish_id = $2', [uid, dishId]);
      await this.invalidatePreviewsWith(q, uid);
      return this.cartWith(q, uid);
    }
    const restaurant = this.requireRestaurant(dish.restaurant_id);
    const profile = await this.profileWith(q, uid);
    this.requireServiceableRestaurant(restaurant, profile, 'Restaurant is unavailable in your current city');
    const blocked = blockReason(profile, dish);
    if (blocked) throw new HttpError(400, blocked);
    const currentCart = await this.cartWith(q, uid);
    if (currentCart.restaurant_id && currentCart.restaurant_id !== dish.restaurant_id) {
      throw new HttpError(400, 'Cart can contain only one restaurant');
    }
    await q.query(
      'INSERT INTO cart (user_id, dish_id, qty) VALUES ($1, $2, $3) ON CONFLICT (user_id, dish_id) DO UPDATE SET qty = EXCLUDED.qty',
      [uid, dishId, quantity],
    );
    await this.invalidatePreviewsWith(q, uid);
    return this.cartWith(q, uid);
  }

  async setCartItem(uid: string, dishId: string, quantity: number): Promise<Cart> {
    await this.init();
    return this.setCartItemWith(this.db, uid, dishId, quantity);
  }

  private requireServiceableRestaurant(restaurant: Restaurant, profile: Profile, unavailableMessage: string): void {
    if (!restaurant.is_open) throw new HttpError(400, 'Restaurant is closed');
    if (!sameCity(restaurant.city, profile.city)) {
      throw new HttpError(400, unavailableMessage);
    }
  }

  private async validateCartWith(
    q: Queryable,
    uid: string,
  ): Promise<{ cart: Cart; restaurant: Restaurant; profile: Profile }> {
    const currentCart = await this.cartWith(q, uid);
    const profile = await this.profileWith(q, uid);
    if (!currentCart.items.length || !currentCart.restaurant_id) {
      throw new HttpError(400, 'Cart is empty');
    }
    const restaurant = this.requireRestaurant(currentCart.restaurant_id);
    this.requireServiceableRestaurant(
      restaurant,
      profile,
      'Cart restaurant is unavailable in your current city',
    );
    for (const item of currentCart.items) {
      const blocked = blockReason(profile, this.requireDish(item.dish_id));
      if (blocked) throw new HttpError(400, blocked);
    }
    return { cart: currentCart, restaurant, profile };
  }

  private async setPreviewStage(tx: Queryable, previewId: string, stage: number): Promise<void> {
    await tx.query('UPDATE previews SET stage = $1 WHERE id = $2', [stage, previewId]);
  }

  private async previewWith(q: Queryable, uid: string): Promise<Preview> {
    const { cart, restaurant, profile } = await this.validateCartWith(q, uid);
    const eta_minutes = this.computeEta(cart, profile, restaurant);
    const preview_id = generateId();
    const expires = this.now() + PREVIEW_TTL_MS;
    await q.query('INSERT INTO previews (id, user_id, cart, expires) VALUES ($1, $2, $3, $4)', [
      preview_id,
      uid,
      JSON.stringify(cart),
      expires,
    ]);
    return {
      preview_id,
      ...cart,
      eta_minutes,
      expires,
      budget: profile.budget ?? null,
      over_budget: isOverBudget(cart.total, profile.budget),
      second_confirmation_required: cart.total > HIGH_VALUE_THRESHOLD_INR,
      next_approval: nextApprovalFor(STAGE_INITIAL, cart.total, profile.budget),
      allergen_notice: ALLERGEN_NOTICE,
    };
  }

  async preview(uid: string): Promise<Preview> {
    await this.init();
    return this.previewWith(this.db, uid);
  }

  async place(uid: string, previewId: string, approval: Approval): Promise<PlaceResult> {
    await this.init();
    const result = await this.db.transaction(async tx => {
      const { rows } = await tx.query<PreviewRow>(
        'SELECT id, user_id, cart, expires, stage, used FROM previews WHERE id = $1 AND user_id = $2 FOR UPDATE',
        [previewId, uid],
      );
      const row = rows[0];
      if (!row || Number(row.used) || Number(row.expires) <= this.now()) {
        throw new HttpError(400, 'Preview invalid, expired or already used');
      }
      const { cart, restaurant, profile } = await this.validateCartWith(tx, uid);
      if (JSON.stringify(cart) !== row.cart) {
        throw new HttpError(409, 'Cart changed; create a new preview');
      }
      const gateResult = await this.advanceApprovalStage(tx, row, cart, profile, approval);
      if (gateResult) return gateResult;

      const order_id = generateId();
      await tx.query(
        'INSERT INTO orders (id, user_id, preview_id, cart, created) VALUES ($1, $2, $3, $4, $5)',
        [order_id, uid, previewId, row.cart, this.now()],
      );
      await tx.query('UPDATE previews SET used = 1 WHERE id = $1', [previewId]);
      await tx.query('DELETE FROM cart WHERE user_id = $1', [uid]);
      return {
        outcome: 'placed' as const,
        order_id,
        status: 'PLACED' as const,
        ...cart,
        restaurant_name: restaurant.name,
        eta_minutes: this.computeEta(cart, profile, restaurant),
      };
    });
    if (result.outcome === 'placed') {
      this.history.emit({ type: 'placed', uid, orderId: result.order_id });
    }
    return result;
  }

  private async advanceApprovalStage(
    tx: Queryable,
    row: PreviewRow,
    cart: Cart,
    profile: Profile,
    approval: Approval,
  ): Promise<ApprovalGateResult | null> {
    const stage = Number(row.stage);
    const needsBudgetGate = stage === STAGE_INITIAL && isOverBudget(cart.total, profile.budget);
    if (needsBudgetGate) {
      if (approval !== 'approve') throw new HttpError(400, 'Explicit budget approval required');
      await this.setPreviewStage(tx, row.id, STAGE_BUDGET_APPROVED);
      return {
        outcome: 'budget_approved',
        budget_approved: true,
        next_approval: nextApprovalFor(STAGE_BUDGET_APPROVED, cart.total, profile.budget),
        message: 'Budget exception approved. Review and confirm the order separately.',
      };
    }

    const readyForOrderApproval = stage === STAGE_INITIAL || stage === STAGE_BUDGET_APPROVED;
    if (readyForOrderApproval && approval === 'approve') {
      if (cart.total > HIGH_VALUE_THRESHOLD_INR) {
        await this.setPreviewStage(tx, row.id, STAGE_FIRST_CONFIRMED);
        return {
          outcome: 'second_confirmation_required',
          second_confirmation_required: true,
          next_approval: nextApprovalFor(STAGE_FIRST_CONFIRMED, cart.total, profile.budget),
          message: 'Confirm this order a second time.',
        };
      }
      return null;
    }

    if (stage === STAGE_FIRST_CONFIRMED && approval === 'approve again') {
      return null;
    }
    throw new HttpError(400, 'Explicit approval required');
  }

  async recentOrders(uid: string, limit = 1): Promise<TrackedOrder[]> {
    await this.init();
    return this.history.recent(this.db, uid, limit);
  }

  async orderPreferences(uid: string, restaurantQuery?: string): Promise<OrderPreferences> {
    await this.init();
    const [orders, userProfile] = await Promise.all([
      this.history.recent(this.db, uid, PREFERENCE_HISTORY_LIMIT),
      this.profileWith(this.db, uid),
    ]);
    return deriveOrderPreferences(orders, this.catalog, userProfile, restaurantQuery);
  }

  private async requireEmptyCart(tx: Queryable, uid: string, message: string): Promise<void> {
    if ((await this.cartWith(tx, uid)).items.length) throw new HttpError(400, message);
  }

  async orderUsual(uid: string, restaurantQuery?: string): Promise<UsualOrderPreview> {
    await this.init();
    return this.db.transaction(async tx => {
      await this.requireEmptyCart(tx, uid, 'Your cart already has items. Empty it before ordering your usual.');
      const orders = await this.history.recent(tx, uid, PREFERENCE_HISTORY_LIMIT);
      const userProfile = await this.profileWith(tx, uid);
      const prefs = deriveOrderPreferences(orders, this.catalog, userProfile, restaurantQuery);
      const match = prefs.usual_orders[0];
      if (!match) {
        throw new HttpError(
          404,
          restaurantQuery
            ? `You have no past orders matching "${restaurantQuery}".`
            : 'You have no previous orders yet.',
        );
      }
      if (!match.available_now) {
        throw new HttpError(400, match.unavailable_reason ?? 'Your usual order is currently unavailable.');
      }
      for (const item of match.items) {
        await this.setCartItemWith(tx, uid, item.dish_id, item.qty);
      }
      return { preview: await this.previewWith(tx, uid), restaurant_name: match.restaurant_name };
    });
  }

  async orderSnapshot(uid: string, orderId: string): Promise<OrderSnapshot> {
    await this.init();
    const row = await this.history.loadRow(this.db, uid, orderId);
    return this.history.snapshot(row, await this.profileWith(this.db, uid));
  }

  async activeOrders(uid: string): Promise<OrderSnapshot[]> {
    await this.init();
    const rows = await this.history.activeRows(this.db, uid);
    if (!rows.length) return [];
    const userProfile = await this.profileWith(this.db, uid);
    return rows
      .map(row => this.history.snapshot(row, userProfile))
      .filter(order => order.status !== 'DELIVERED' && order.status !== 'CANCELLED');
  }

  async repeatLast(uid: string): Promise<Preview> {
    await this.init();
    return this.db.transaction(async tx => {
      await this.requireEmptyCart(tx, uid, 'Your cart already has items. Empty it before repeating your last order.');
      const [lastOrder] = await this.history.recent(tx, uid);
      if (!lastOrder) throw new HttpError(404, 'You have no previous orders.');
      const restaurant = lastOrder.cart.restaurant_id
        ? this.catalog.restaurantsById.get(lastOrder.cart.restaurant_id)
        : undefined;
      const userProfile = await this.profileWith(tx, uid);
      if (!restaurant || !sameCity(restaurant.city, userProfile.city)) {
        throw new HttpError(400, 'That restaurant is unavailable in your current city.');
      }
      for (const item of lastOrder.cart.items) {
        await this.setCartItemWith(tx, uid, item.dish_id, item.qty);
      }
      return this.previewWith(tx, uid);
    });
  }

  async track(uid: string, orderId: string): Promise<TrackedOrder> {
    await this.init();
    return this.history.tracked(await this.history.loadRow(this.db, uid, orderId));
  }

  async cancel(uid: string, orderId: string): Promise<TrackedOrder> {
    await this.init();
    const order = await this.track(uid, orderId);
    if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
      throw new HttpError(400, 'Order is no longer eligible for cancellation');
    }
    await this.db.query('UPDATE orders SET cancelled = 1 WHERE id = $1 AND user_id = $2', [orderId, uid]);
    this.history.emit({ type: 'cancelled', uid, orderId });
    return { ...order, status: 'CANCELLED' };
  }
}
