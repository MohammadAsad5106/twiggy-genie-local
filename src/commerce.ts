import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  blockReason,
  estimateTravelMinutes,
  HIGH_VALUE_THRESHOLD_INR,
  loadDefaultCatalog,
  MAX_ITEM_QUANTITY,
  normalizeProfile,
  ORDER_STATUSES,
  parseJson,
  searchCatalog,
  toPublicRestaurant,
  type Approval,
  type Catalog,
  type Dish,
  type MenuResult,
  type OrderStatus,
  type Profile,
  type Restaurant,
  type SearchQuery,
  type SearchResult,
} from './catalog.js';
import { runInTransaction } from './db.js';
import { HttpError, isPlainObject } from './http/errors.js';

export type CartItem = {
  dish_id: string;
  name: string;
  restaurant_id: string;
  qty: number;
  price: number;
};

export type Cart = {
  items: CartItem[];
  total: number;
  restaurant_id: string | null;
};

export type Preview = Cart & {
  preview_id: string;
  eta_minutes: number;
  expires: number;
  budget: number | null;
  over_budget: boolean;
  second_confirmation_required: boolean;
  allergen_notice: string;
};

export type PlacedOrderResult = Cart & {
  outcome: 'placed';
  order_id: string;
  status: 'PLACED';
  restaurant_name: string;
  eta_minutes: number;
};

export type PlaceResult =
  | { outcome: 'budget_approved'; budget_approved: true; message: string }
  | { outcome: 'second_confirmation_required'; second_confirmation_required: true; message: string }
  | PlacedOrderResult;

export type TrackedOrder = {
  order_id: string;
  status: OrderStatus;
  cart: Cart;
};

export type AuthResult = {
  id: string;
  token: string;
  profile: Profile;
};

export type DishCheckResult = {
  dish: Dish;
  restaurant: Restaurant;
  blockReason: string | null;
};

export interface OrderingService {
  readonly groupMode?: 'participant';
  getCatalog(): Catalog;
  profile(uid: string): Profile;
  search(uid: string, query?: SearchQuery): SearchResult[];
  menu(uid: string, restaurantId: string): MenuResult;
  cart(uid: string): Cart;
  setCartItem(uid: string, dishId: string, quantity: number): Cart;
  preview(uid: string): Preview;
  place(uid: string, previewId: string, approval: Approval): PlaceResult;
  reject(uid: string, previewId: string): { rejected: true };
  invalidatePreviews(uid: string): void;
  recentOrders(uid: string, limit?: number): TrackedOrder[];
  repeatLast(uid: string): Preview;
  track(uid: string, orderId: string): TrackedOrder;
  cancel(uid: string, orderId: string): TrackedOrder;
}

export function isPreview(value: unknown): value is Preview {
  return (
    isPlainObject(value) &&
    typeof value.preview_id === 'string' &&
    Array.isArray(value.items) &&
    typeof value.total === 'number'
  );
}

export function isPlaceResult(value: unknown): value is PlaceResult {
  return (
    isPlainObject(value) &&
    (value.outcome === 'budget_approved' || value.outcome === 'second_confirmation_required' || value.outcome === 'placed')
  );
}

type UserRow = { id: string; password: string; profile: string };
type ProfileRow = { profile: string };
type CartRow = { dish_id: string; qty: number };
type PreviewRow = { id: string; user_id: string; cart: string; expires: number; stage: number; used: number };
type OrderRow = { id: string; cart: string; created: number; cancelled: number };

const MS_PER_SECOND = 1_000;
const PREVIEW_TTL_SECONDS = 300;
const PREVIEW_TTL_MS = PREVIEW_TTL_SECONDS * MS_PER_SECOND;
const ORDER_STAGE_STEP_MS = 20_000;
const MAX_PASSWORD_LENGTH = 256;
const ALLERGEN_NOTICE = 'Dataset labels do not guarantee allergen safety.';

const STAGE_INITIAL = 0;
const STAGE_BUDGET_APPROVED = 1;
const STAGE_FIRST_CONFIRMED = 2;
const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function generateId(): string {
  return randomBytes(24).toString('hex');
}

function isUniqueConstraintError(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message);
}

export class CommerceService implements OrderingService {
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly catalog: Catalog;

  constructor(
    dbOrPath: string | DatabaseSync = process.env.DB_PATH || 'genie.sqlite',
    catalog?: Catalog,
  ) {
    if (typeof dbOrPath === 'string') {
      this.db = new DatabaseSync(dbOrPath);
      this.ownsDb = true;
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
    this.catalog = catalog ?? loadDefaultCatalog();
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE,password TEXT,profile TEXT,token TEXT);
      CREATE TABLE IF NOT EXISTS cart(user_id TEXT,dish_id TEXT,qty INTEGER,PRIMARY KEY(user_id,dish_id));
      CREATE TABLE IF NOT EXISTS previews(id TEXT PRIMARY KEY,user_id TEXT,cart TEXT,expires INTEGER,stage INTEGER DEFAULT 0,used INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,user_id TEXT,preview_id TEXT UNIQUE,cart TEXT,created INTEGER,cancelled INTEGER DEFAULT 0);
    `);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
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
    const maxPrep = Math.max(...cart.items.map(item => this.requireDish(item.dish_id).prep_minutes));
    return maxPrep + estimateTravelMinutes(profile, restaurant);
  }

  private toTrackedOrder(row: OrderRow): TrackedOrder {
    const stageIndex = Math.min(
      ORDER_STATUSES.length - 1,
      Math.max(0, Math.floor((Date.now() - row.created) / ORDER_STAGE_STEP_MS)),
    );
    const status: OrderStatus = row.cancelled ? 'CANCELLED' : ORDER_STATUSES[stageIndex];
    return { order_id: row.id, status, cart: parseJson<Cart>(row.cart, 'order cart') };
  }

  register(email: string, password: string, rawProfile: unknown): AuthResult {
    if (!EMAIL_PATTERN.test(email) || password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      throw new HttpError(400, 'Use a valid email and a password between 8 and 256 characters');
    }
    const profile = normalizeProfile(rawProfile);
    const id = generateId();
    const salt = generateId();
    const hash = scryptSync(password, salt, 64).toString('hex');
    const token = generateId();
    try {
      this.db
        .prepare('INSERT INTO users VALUES(?,?,?,?,?)')
        .run(id, email.toLowerCase(), `${salt}:${hash}`, JSON.stringify(profile), digest(token));
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'An account with this email already exists');
      throw error;
    }
    return { id, token, profile };
  }

  login(email: string, password: string): AuthResult {
    if (password.length > MAX_PASSWORD_LENGTH) throw new HttpError(401, 'Invalid credentials');
    const row = this.db
      .prepare('SELECT id, password, profile FROM users WHERE email=?')
      .get(email.toLowerCase()) as UserRow | undefined;
    if (!row) throw new HttpError(401, 'Invalid credentials');
    const [salt, hash] = row.password.split(':');
    if (!salt || !hash || !timingSafeEqual(Buffer.from(hash, 'hex'), scryptSync(password, salt, 64))) {
      throw new HttpError(401, 'Invalid credentials');
    }
    const token = generateId();
    this.db.prepare('UPDATE users SET token=? WHERE id=?').run(digest(token), row.id);
    return { id: row.id, token, profile: parseJson<Profile>(row.profile, 'user profile') };
  }

  authenticateToken(token: string): { id: string; profile: Profile } {
    const row = this.db
      .prepare('SELECT id, profile FROM users WHERE token=?')
      .get(digest(token)) as { id: string; profile: string } | undefined;
    if (!row) throw new HttpError(401, 'Unauthorized');
    return { id: row.id, profile: parseJson<Profile>(row.profile, 'user profile') };
  }

  setProfile(uid: string, rawProfile: unknown): Profile {
    const profile = normalizeProfile(rawProfile);
    this.db.prepare('UPDATE users SET profile=? WHERE id=?').run(JSON.stringify(profile), uid);
    this.invalidatePreviews(uid);
    return profile;
  }

  invalidatePreviews(uid: string): void {
    this.db.prepare('UPDATE previews SET used=1 WHERE user_id=? AND used=0').run(uid);
  }

  reject(uid: string, previewId: string): { rejected: true } {
    const result = this.db
      .prepare('UPDATE previews SET used=1 WHERE id=? AND user_id=? AND used=0')
      .run(previewId, uid);
    if (!result.changes) throw new HttpError(404, 'Preview not found or already used');
    return { rejected: true };
  }

  profile(uid: string): Profile {
    const row = this.db.prepare('SELECT profile FROM users WHERE id=?').get(uid) as ProfileRow | undefined;
    if (!row) throw new HttpError(401, 'Unauthorized');
    return parseJson<Profile>(row.profile, 'user profile');
  }

  checkDishForUser(uid: string, dishId: string): DishCheckResult {
    const dish = this.requireDish(dishId);
    const restaurant = this.requireRestaurant(dish.restaurant_id);
    return { dish, restaurant, blockReason: blockReason(this.profile(uid), dish) };
  }

  search(uid: string, query?: SearchQuery): SearchResult[] {
    return searchCatalog(this.catalog, this.profile(uid), query);
  }

  menu(uid: string, restaurantId: string): MenuResult {
    const restaurant = this.requireRestaurant(restaurantId);
    const profile = this.profile(uid);
    const restaurantDishes = this.catalog.dishesByRestaurant.get(restaurantId) ?? [];
    const menuDishes = restaurantDishes.map(dish => ({
      ...dish,
      blocked_for_you: blockReason(profile, dish),
    }));
    return {
      restaurant: toPublicRestaurant(restaurant),
      dishes: menuDishes,
      allergen_notice: ALLERGEN_NOTICE,
    };
  }

  cart(uid: string): Cart {
    const rows = this.db
      .prepare('SELECT dish_id, qty FROM cart WHERE user_id=? ORDER BY dish_id')
      .all(uid) as CartRow[];
    const items = rows.map(row => {
      const dish = this.requireDish(row.dish_id);
      return {
        dish_id: dish.id,
        name: dish.name,
        restaurant_id: dish.restaurant_id,
        qty: row.qty,
        price: dish.price,
      };
    });
    const total = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    return { items, total, restaurant_id: items[0]?.restaurant_id ?? null };
  }

  setCartItem(uid: string, dishId: string, quantity: number): Cart {
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_ITEM_QUANTITY) {
      throw new HttpError(400, `Quantity must be an integer from 0 to ${MAX_ITEM_QUANTITY}`);
    }
    const dish = this.requireDish(dishId);
    if (quantity === 0) {
      this.db.prepare('DELETE FROM cart WHERE user_id=? AND dish_id=?').run(uid, dishId);
      this.invalidatePreviews(uid);
      return this.cart(uid);
    }
    const restaurant = this.requireRestaurant(dish.restaurant_id);
    if (!restaurant.is_open) throw new HttpError(400, 'Restaurant is closed');
    const profile = this.profile(uid);
    if (restaurant.city.toLowerCase() !== profile.city.trim().toLowerCase()) {
      throw new HttpError(400, 'Restaurant is unavailable in your current city');
    }
    const blocked = blockReason(profile, dish);
    if (blocked) throw new HttpError(400, blocked);
    const currentCart = this.cart(uid);
    if (currentCart.restaurant_id && currentCart.restaurant_id !== dish.restaurant_id) {
      throw new HttpError(400, 'Cart can contain only one restaurant');
    }
    this.db
      .prepare('INSERT INTO cart VALUES(?,?,?) ON CONFLICT(user_id,dish_id) DO UPDATE SET qty=excluded.qty')
      .run(uid, dishId, quantity);
    this.invalidatePreviews(uid);
    return this.cart(uid);
  }

  private validateCart(uid: string): { cart: Cart; restaurant: Restaurant; profile: Profile } {
    const currentCart = this.cart(uid);
    const profile = this.profile(uid);
    if (!currentCart.items.length || !currentCart.restaurant_id) {
      throw new HttpError(400, 'Cart is empty');
    }
    const restaurant = this.requireRestaurant(currentCart.restaurant_id);
    if (!restaurant.is_open) throw new HttpError(400, 'Restaurant is closed');
    if (restaurant.city.toLowerCase() !== profile.city.trim().toLowerCase()) {
      throw new HttpError(400, 'Cart restaurant is unavailable in your current city');
    }
    for (const item of currentCart.items) {
      const blocked = blockReason(profile, this.requireDish(item.dish_id));
      if (blocked) throw new HttpError(400, blocked);
    }
    return { cart: currentCart, restaurant, profile };
  }

  preview(uid: string): Preview {
    const { cart, restaurant, profile } = this.validateCart(uid);
    const eta_minutes = this.computeEta(cart, profile, restaurant);
    const preview_id = generateId();
    const expires = Date.now() + PREVIEW_TTL_MS;
    this.db
      .prepare('INSERT INTO previews(id,user_id,cart,expires) VALUES(?,?,?,?)')
      .run(preview_id, uid, JSON.stringify(cart), expires);
    return {
      preview_id,
      ...cart,
      eta_minutes,
      expires,
      budget: profile.budget ?? null,
      over_budget: profile.budget != null && cart.total > profile.budget,
      second_confirmation_required: cart.total > HIGH_VALUE_THRESHOLD_INR,
      allergen_notice: ALLERGEN_NOTICE,
    };
  }

  place(uid: string, previewId: string, approval: Approval): PlaceResult {
    return runInTransaction(this.db, () => {
      const row = this.db
        .prepare('SELECT * FROM previews WHERE id=? AND user_id=?')
        .get(previewId, uid) as PreviewRow | undefined;
      if (!row || row.used || row.expires <= Date.now()) {
        throw new HttpError(400, 'Preview invalid, expired or already used');
      }
      const { cart, restaurant, profile } = this.validateCart(uid);
      if (JSON.stringify(cart) !== row.cart) {
        throw new HttpError(409, 'Cart changed; create a new preview');
      }
      const gateResult = this.advanceApprovalStage(row, cart, profile, approval);
      if (gateResult) return gateResult;

      const order_id = generateId();
      this.db
        .prepare('INSERT INTO orders(id,user_id,preview_id,cart,created) VALUES(?,?,?,?,?)')
        .run(order_id, uid, previewId, row.cart, Date.now());
      this.db.prepare('UPDATE previews SET used=1 WHERE id=?').run(previewId);
      this.db.prepare('DELETE FROM cart WHERE user_id=?').run(uid);
      return {
        outcome: 'placed',
        order_id,
        status: 'PLACED',
        ...cart,
        restaurant_name: restaurant.name,
        eta_minutes: this.computeEta(cart, profile, restaurant),
      };
    });
  }

  private advanceApprovalStage(
    row: PreviewRow,
    cart: Cart,
    profile: Profile,
    approval: Approval,
  ): Extract<PlaceResult, { outcome: 'budget_approved' | 'second_confirmation_required' }> | null {
    const needsBudgetGate = row.stage === STAGE_INITIAL && profile.budget != null && cart.total > profile.budget;
    if (needsBudgetGate) {
      if (approval !== 'approve') throw new HttpError(400, 'Explicit budget approval required');
      this.db.prepare('UPDATE previews SET stage=? WHERE id=?').run(STAGE_BUDGET_APPROVED, row.id);
      return {
        outcome: 'budget_approved',
        budget_approved: true,
        message: 'Budget exception approved. Review and confirm the order separately.',
      };
    }

    const readyForOrderApproval = row.stage === STAGE_INITIAL || row.stage === STAGE_BUDGET_APPROVED;
    if (readyForOrderApproval && approval === 'approve') {
      if (cart.total > HIGH_VALUE_THRESHOLD_INR) {
        this.db.prepare('UPDATE previews SET stage=? WHERE id=?').run(STAGE_FIRST_CONFIRMED, row.id);
        return {
          outcome: 'second_confirmation_required',
          second_confirmation_required: true,
          message: 'Confirm this order a second time.',
        };
      }
      return null;
    }

    if (row.stage === STAGE_FIRST_CONFIRMED && approval === 'approve again') {
      return null;
    }
    throw new HttpError(400, 'Explicit approval required');
  }

  recentOrders(uid: string, limit = 1): TrackedOrder[] {
    const rows = this.db
      .prepare('SELECT id, cart, created, cancelled FROM orders WHERE user_id=? ORDER BY created DESC, rowid DESC LIMIT ?')
      .all(uid, limit) as OrderRow[];
    return rows.map(row => this.toTrackedOrder(row));
  }

  repeatLast(uid: string): Preview {
    return runInTransaction(this.db, () => {
      if (this.cart(uid).items.length) {
        throw new HttpError(400, 'Your cart already has items. Empty it before repeating your last order.');
      }
      const [lastOrder] = this.recentOrders(uid);
      if (!lastOrder) throw new HttpError(404, 'You have no previous orders.');
      const restaurant = lastOrder.cart.restaurant_id
        ? this.catalog.restaurantsById.get(lastOrder.cart.restaurant_id)
        : undefined;
      if (restaurant?.city.toLowerCase() !== this.profile(uid).city.trim().toLowerCase()) {
        throw new HttpError(400, 'That restaurant is unavailable in your current city.');
      }
      for (const item of lastOrder.cart.items) {
        this.setCartItem(uid, item.dish_id, item.qty);
      }
      return this.preview(uid);
    });
  }

  track(uid: string, orderId: string): TrackedOrder {
    const row = this.db
      .prepare('SELECT id, cart, created, cancelled FROM orders WHERE id=? AND user_id=?')
      .get(orderId, uid) as OrderRow | undefined;
    if (!row) throw new HttpError(404, 'Order not found');
    return this.toTrackedOrder(row);
  }

  cancel(uid: string, orderId: string): TrackedOrder {
    const order = this.track(uid, orderId);
    if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
      throw new HttpError(400, 'Order is no longer eligible for cancellation');
    }
    this.db.prepare('UPDATE orders SET cancelled=1 WHERE id=? AND user_id=?').run(orderId, uid);
    return { ...order, status: 'CANCELLED' };
  }
}
