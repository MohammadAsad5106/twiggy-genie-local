import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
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
import { createDatabase, type Database, type Queryable } from './db.js';
import { HttpError, isPlainObject } from './http/errors.js';
import { deriveOrderPreferences, type OrderPreferences } from './preferences.js';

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

export type OrderSnapshot = TrackedOrder & {
  created: number;
  restaurant_name: string | null;
  eta_minutes: number | null;
};

export type UsualOrderPreview = {
  preview: Preview;
  restaurant_name: string;
};

export type SwapOptions = {
  less_spicy?: boolean;
  cheaper?: boolean;
  veg_only?: boolean;
  same_restaurant?: boolean;
  limit?: number;
};

export type SwapAlternative = {
  dish_id: string;
  name: string;
  restaurant_id: string;
  restaurant_name: string;
  price: number;
  spice_level: number;
  veg_type: Dish['veg_type'];
  eta_minutes: number;
};

export type OrderChangeEvent = {
  type: 'placed' | 'cancelled' | 'advanced';
  uid: string;
  orderId: string;
};

export type OrderChangeListener = (event: OrderChangeEvent) => void;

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
  profile(uid: string): Promise<Profile>;
  search(uid: string, query?: SearchQuery): Promise<SearchResult[]>;
  menu(uid: string, restaurantId: string): Promise<MenuResult>;
  cart(uid: string): Promise<Cart>;
  setCartItem(uid: string, dishId: string, quantity: number): Promise<Cart>;
  preview(uid: string): Promise<Preview>;
  place(uid: string, previewId: string, approval: Approval): Promise<PlaceResult>;
  reject(uid: string, previewId: string): Promise<{ rejected: true }>;
  invalidatePreviews(uid: string): Promise<void>;
  recentOrders(uid: string, limit?: number): Promise<TrackedOrder[]>;
  orderPreferences(uid: string, restaurantQuery?: string): Promise<OrderPreferences>;
  orderUsual(uid: string, restaurantQuery?: string): Promise<UsualOrderPreview>;
  repeatLast(uid: string): Promise<Preview>;
  track(uid: string, orderId: string): Promise<TrackedOrder>;
  cancel(uid: string, orderId: string): Promise<TrackedOrder>;
  findSwapAlternatives?(uid: string, dishId: string, options?: SwapOptions): Promise<SwapAlternative[]>;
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
type CartRow = { dish_id: string; qty: number | string };
type PreviewRow = {
  id: string;
  user_id: string;
  cart: string;
  expires: number | string;
  stage: number | string;
  used: number | string;
};
type OrderRow = { id: string; cart: string; created: number | string; cancelled: number | string };

const MS_PER_SECOND = 1_000;
const PREVIEW_TTL_SECONDS = 300;
const PREVIEW_TTL_MS = PREVIEW_TTL_SECONDS * MS_PER_SECOND;
export const DEFAULT_ORDER_STAGE_STEP_MS = 20_000;
const PREFERENCE_HISTORY_LIMIT = 50;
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
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === '23505') {
    return true;
  }
  return error instanceof Error && /duplicate key value violates unique constraint/i.test(error.message);
}

export class CommerceService implements OrderingService {
  private readonly db: Database;
  private readonly ownsDb: boolean;
  private readonly catalog: Catalog;
  private readonly orderStageStepMs: number;
  private readonly orderListeners = new Set<OrderChangeListener>();
  private schemaReady: Promise<void> | null = null;

  constructor(
    dbOrUrl: string | Database = process.env.DATABASE_URL || '',
    catalog?: Catalog,
    orderStageStepMs = DEFAULT_ORDER_STAGE_STEP_MS,
  ) {
    if (typeof dbOrUrl === 'string') {
      this.db = createDatabase(dbOrUrl);
      this.ownsDb = true;
    } else {
      this.db = dbOrUrl;
      this.ownsDb = false;
    }
    this.catalog = catalog ?? loadDefaultCatalog();
    this.orderStageStepMs = orderStageStepMs;
  }

  getOrderStageStepMs(): number {
    return this.orderStageStepMs;
  }

  onOrderChange(listener: OrderChangeListener): () => void {
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  }

  private emitOrderChange(event: OrderChangeEvent): void {
    for (const listener of this.orderListeners) {
      try {
        listener(event);
      } catch {
        // Never let a stream subscriber error break commerce operations.
      }
    }
  }

  init(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.initSchema().catch(error => {
        this.schemaReady = null;
        throw error;
      });
    }
    return this.schemaReady;
  }

  private async initSchema(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        password TEXT NOT NULL,
        profile TEXT NOT NULL,
        token TEXT
      )
    `);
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
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        key_hash TEXT UNIQUE NOT NULL,
        created BIGINT NOT NULL
      )
    `);
  }

  async close(): Promise<void> {
    if (this.ownsDb) await this.db.close();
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
    const created = Number(row.created);
    const cancelled = Number(row.cancelled);
    const stageIndex = Math.min(
      ORDER_STATUSES.length - 1,
      Math.max(0, Math.floor((Date.now() - created) / this.orderStageStepMs)),
    );
    const status: OrderStatus = cancelled ? 'CANCELLED' : ORDER_STATUSES[stageIndex];
    return { order_id: row.id, status, cart: parseJson<Cart>(row.cart, 'order cart') };
  }

  private toOrderSnapshot(row: OrderRow, profile?: Profile): OrderSnapshot {
    const tracked = this.toTrackedOrder(row);
    const restaurant = tracked.cart.restaurant_id
      ? this.catalog.restaurantsById.get(tracked.cart.restaurant_id)
      : undefined;
    let eta_minutes: number | null = null;
    if (restaurant && profile && tracked.cart.items.length) {
      try {
        eta_minutes = this.computeEta(tracked.cart, profile, restaurant);
      } catch {
        eta_minutes = null;
      }
    }
    return {
      ...tracked,
      created: Number(row.created),
      restaurant_name: restaurant?.name ?? null,
      eta_minutes,
    };
  }

  async register(email: string, password: string, rawProfile: unknown): Promise<AuthResult> {
    await this.init();
    if (!EMAIL_PATTERN.test(email) || password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      throw new HttpError(400, 'Use a valid email and a password between 8 and 256 characters');
    }
    const profile = normalizeProfile(rawProfile);
    const id = generateId();
    const salt = generateId();
    const hash = scryptSync(password, salt, 64).toString('hex');
    const token = generateId();
    try {
      await this.db.query(
        'INSERT INTO users (id, email, password, profile, token) VALUES ($1, $2, $3, $4, $5)',
        [id, email.toLowerCase(), `${salt}:${hash}`, JSON.stringify(profile), digest(token)],
      );
    } catch (error) {
      if (isUniqueConstraintError(error)) throw new HttpError(409, 'An account with this email already exists');
      throw error;
    }
    return { id, token, profile };
  }

  async login(email: string, password: string): Promise<AuthResult> {
    await this.init();
    if (password.length > MAX_PASSWORD_LENGTH) throw new HttpError(401, 'Invalid credentials');
    const { rows } = await this.db.query<UserRow>(
      'SELECT id, password, profile FROM users WHERE email = $1',
      [email.toLowerCase()],
    );
    const row = rows[0];
    if (!row) throw new HttpError(401, 'Invalid credentials');
    const [salt, hash] = row.password.split(':');
    if (!salt || !hash || !timingSafeEqual(Buffer.from(hash, 'hex'), scryptSync(password, salt, 64))) {
      throw new HttpError(401, 'Invalid credentials');
    }
    const token = generateId();
    await this.db.query('UPDATE users SET token = $1 WHERE id = $2', [digest(token), row.id]);
    return { id: row.id, token, profile: parseJson<Profile>(row.profile, 'user profile') };
  }

  async createApiKey(uid: string, name: string): Promise<{ id: string; name: string; key: string; created: number }> {
    await this.init();
    const label = name.trim();
    if (!label || label.length > 64) {
      throw new HttpError(400, 'API key name must be between 1 and 64 characters');
    }
    const id = generateId();
    const key = `tgk_${generateId()}`;
    const created = Date.now();
    await this.db.query(
      'INSERT INTO api_keys (id, user_id, name, key_hash, created) VALUES ($1, $2, $3, $4, $5)',
      [id, uid, label, digest(key), created],
    );
    return { id, name: label, key, created };
  }

  async listApiKeys(uid: string): Promise<Array<{ id: string; name: string; created: number }>> {
    await this.init();
    const { rows } = await this.db.query<{ id: string; name: string; created: number | string }>(
      'SELECT id, name, created FROM api_keys WHERE user_id = $1 ORDER BY created DESC',
      [uid],
    );
    return rows.map(row => ({ id: row.id, name: row.name, created: Number(row.created) }));
  }

  async revokeApiKey(uid: string, keyId: string): Promise<{ revoked: true }> {
    await this.init();
    const result = await this.db.query('DELETE FROM api_keys WHERE id = $1 AND user_id = $2', [keyId, uid]);
    if (!result.rowCount) throw new HttpError(404, 'API key not found');
    return { revoked: true };
  }

  async authenticateToken(token: string): Promise<{ id: string; profile: Profile }> {
    await this.init();
    const hashed = digest(token);
    if (token.startsWith('tgk_')) {
      const { rows } = await this.db.query<{ id: string; profile: string }>(
        'SELECT u.id, u.profile FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = $1',
        [hashed],
      );
      const row = rows[0];
      if (!row) throw new HttpError(401, 'Unauthorized');
      return { id: row.id, profile: parseJson<Profile>(row.profile, 'user profile') };
    }
    const { rows } = await this.db.query<{ id: string; profile: string }>(
      'SELECT id, profile FROM users WHERE token = $1',
      [hashed],
    );
    const row = rows[0];
    if (!row) throw new HttpError(401, 'Unauthorized');
    return { id: row.id, profile: parseJson<Profile>(row.profile, 'user profile') };
  }

  async setProfile(uid: string, rawProfile: unknown): Promise<Profile> {
    await this.init();
    const profile = normalizeProfile(rawProfile);
    await this.db.query('UPDATE users SET profile = $1 WHERE id = $2', [JSON.stringify(profile), uid]);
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

  private async profileWith(q: Queryable, uid: string): Promise<Profile> {
    const { rows } = await q.query<ProfileRow>('SELECT profile FROM users WHERE id = $1', [uid]);
    const row = rows[0];
    if (!row) throw new HttpError(401, 'Unauthorized');
    return parseJson<Profile>(row.profile, 'user profile');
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
    if (!restaurant.is_open) throw new HttpError(400, 'Restaurant is closed');
    const profile = await this.profileWith(q, uid);
    if (restaurant.city.toLowerCase() !== profile.city.trim().toLowerCase()) {
      throw new HttpError(400, 'Restaurant is unavailable in your current city');
    }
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

  private async previewWith(q: Queryable, uid: string): Promise<Preview> {
    const { cart, restaurant, profile } = await this.validateCartWith(q, uid);
    const eta_minutes = this.computeEta(cart, profile, restaurant);
    const preview_id = generateId();
    const expires = Date.now() + PREVIEW_TTL_MS;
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
      over_budget: profile.budget != null && cart.total > profile.budget,
      second_confirmation_required: cart.total > HIGH_VALUE_THRESHOLD_INR,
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
      if (!row || Number(row.used) || Number(row.expires) <= Date.now()) {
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
        [order_id, uid, previewId, row.cart, Date.now()],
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
      this.emitOrderChange({ type: 'placed', uid, orderId: result.order_id });
    }
    return result;
  }

  private async advanceApprovalStage(
    tx: Queryable,
    row: PreviewRow,
    cart: Cart,
    profile: Profile,
    approval: Approval,
  ): Promise<Extract<PlaceResult, { outcome: 'budget_approved' | 'second_confirmation_required' }> | null> {
    const stage = Number(row.stage);
    const needsBudgetGate = stage === STAGE_INITIAL && profile.budget != null && cart.total > profile.budget;
    if (needsBudgetGate) {
      if (approval !== 'approve') throw new HttpError(400, 'Explicit budget approval required');
      await tx.query('UPDATE previews SET stage = $1 WHERE id = $2', [STAGE_BUDGET_APPROVED, row.id]);
      return {
        outcome: 'budget_approved',
        budget_approved: true,
        message: 'Budget exception approved. Review and confirm the order separately.',
      };
    }

    const readyForOrderApproval = stage === STAGE_INITIAL || stage === STAGE_BUDGET_APPROVED;
    if (readyForOrderApproval && approval === 'approve') {
      if (cart.total > HIGH_VALUE_THRESHOLD_INR) {
        await tx.query('UPDATE previews SET stage = $1 WHERE id = $2', [STAGE_FIRST_CONFIRMED, row.id]);
        return {
          outcome: 'second_confirmation_required',
          second_confirmation_required: true,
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

  private async recentOrdersWith(q: Queryable, uid: string, limit = 1): Promise<TrackedOrder[]> {
    const { rows } = await q.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE user_id = $1 ORDER BY created DESC, seq DESC LIMIT $2',
      [uid, limit],
    );
    return rows.map(row => this.toTrackedOrder(row));
  }

  async recentOrders(uid: string, limit = 1): Promise<TrackedOrder[]> {
    await this.init();
    return this.recentOrdersWith(this.db, uid, limit);
  }

  async orderPreferences(uid: string, restaurantQuery?: string): Promise<OrderPreferences> {
    await this.init();
    const [orders, userProfile] = await Promise.all([
      this.recentOrdersWith(this.db, uid, PREFERENCE_HISTORY_LIMIT),
      this.profileWith(this.db, uid),
    ]);
    return deriveOrderPreferences(orders, this.catalog, userProfile, restaurantQuery);
  }

  async orderUsual(uid: string, restaurantQuery?: string): Promise<UsualOrderPreview> {
    await this.init();
    return this.db.transaction(async tx => {
      if ((await this.cartWith(tx, uid)).items.length) {
        throw new HttpError(400, 'Your cart already has items. Empty it before ordering your usual.');
      }
      const orders = await this.recentOrdersWith(tx, uid, PREFERENCE_HISTORY_LIMIT);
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
    const { rows } = await this.db.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE id = $1 AND user_id = $2',
      [orderId, uid],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'Order not found');
    const userProfile = await this.profileWith(this.db, uid);
    return this.toOrderSnapshot(row, userProfile);
  }

  async activeOrders(uid: string): Promise<OrderSnapshot[]> {
    await this.init();
    const cutoff = Date.now() - this.orderStageStepMs * (ORDER_STATUSES.length - 1);
    const { rows } = await this.db.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE user_id = $1 AND cancelled = 0 AND created > $2 ORDER BY created DESC, seq DESC LIMIT 10',
      [uid, cutoff],
    );
    if (!rows.length) return [];
    const userProfile = await this.profileWith(this.db, uid);
    return rows
      .map(row => this.toOrderSnapshot(row, userProfile))
      .filter(order => order.status !== 'DELIVERED' && order.status !== 'CANCELLED');
  }

  async repeatLast(uid: string): Promise<Preview> {
    await this.init();
    return this.db.transaction(async tx => {
      if ((await this.cartWith(tx, uid)).items.length) {
        throw new HttpError(400, 'Your cart already has items. Empty it before repeating your last order.');
      }
      const [lastOrder] = await this.recentOrdersWith(tx, uid);
      if (!lastOrder) throw new HttpError(404, 'You have no previous orders.');
      const restaurant = lastOrder.cart.restaurant_id
        ? this.catalog.restaurantsById.get(lastOrder.cart.restaurant_id)
        : undefined;
      const userProfile = await this.profileWith(tx, uid);
      if (restaurant?.city.toLowerCase() !== userProfile.city.trim().toLowerCase()) {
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
    const { rows } = await this.db.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE id = $1 AND user_id = $2',
      [orderId, uid],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'Order not found');
    return this.toTrackedOrder(row);
  }

  async findSwapAlternatives(uid: string, dishId: string, options?: SwapOptions): Promise<SwapAlternative[]> {
    await this.init();
    const targetDish = this.requireDish(dishId);
    const profile = await this.profileWith(this.db, uid);
    const opts = options ?? {};
    const limit = Math.max(1, Math.min(10, opts.limit ?? 5));
    const userCity = profile.city.trim().toLowerCase();
    const candidates: SwapAlternative[] = [];

    for (const restaurant of this.catalog.restaurants) {
      if (!restaurant.is_open) continue;
      if (restaurant.city.toLowerCase() !== userCity) continue;
      if (opts.same_restaurant && restaurant.id !== targetDish.restaurant_id) continue;
      const travel = estimateTravelMinutes(profile, restaurant);
      for (const dish of this.catalog.dishesByRestaurant.get(restaurant.id) ?? []) {
        if (dish.id === targetDish.id) continue;
        if (blockReason(profile, dish)) continue;
        if (opts.veg_only && dish.veg_type !== 'veg') continue;
        if (opts.less_spicy && dish.spice_level >= targetDish.spice_level) continue;
        if (opts.cheaper && dish.price >= targetDish.price) continue;
        candidates.push({
          dish_id: dish.id,
          name: dish.name,
          restaurant_id: restaurant.id,
          restaurant_name: restaurant.name,
          price: dish.price,
          spice_level: dish.spice_level,
          veg_type: dish.veg_type,
          eta_minutes: dish.prep_minutes + travel,
        });
      }
    }

    candidates.sort((a, b) => {
      const sameA = a.restaurant_id === targetDish.restaurant_id ? 1 : 0;
      const sameB = b.restaurant_id === targetDish.restaurant_id ? 1 : 0;
      if (sameA !== sameB) return sameB - sameA;
      if (opts.less_spicy && a.spice_level !== b.spice_level) return a.spice_level - b.spice_level;
      if (opts.cheaper && a.price !== b.price) return a.price - b.price;
      return Math.abs(a.price - targetDish.price) - Math.abs(b.price - targetDish.price);
    });
    return candidates.slice(0, limit);
  }

  async advanceOrder(uid: string, orderId: string): Promise<OrderSnapshot> {
    await this.init();
    const { rows } = await this.db.query<OrderRow>(
      'SELECT id, cart, created, cancelled FROM orders WHERE id = $1 AND user_id = $2',
      [orderId, uid],
    );
    const row = rows[0];
    if (!row) throw new HttpError(404, 'Order not found');
    const current = this.toTrackedOrder(row);
    if (current.status === 'CANCELLED') {
      throw new HttpError(400, 'Cancelled orders cannot be advanced');
    }
    const idx = ORDER_STATUSES.indexOf(current.status);
    if (idx < ORDER_STATUSES.length - 1) {
      const nextCreated = Date.now() - (idx + 1) * this.orderStageStepMs - 50;
      await this.db.query('UPDATE orders SET created = $1 WHERE id = $2 AND user_id = $3', [
        nextCreated,
        orderId,
        uid,
      ]);
      this.emitOrderChange({ type: 'advanced', uid, orderId });
    }
    return this.orderSnapshot(uid, orderId);
  }

  async cancel(uid: string, orderId: string): Promise<TrackedOrder> {
    await this.init();
    const order = await this.track(uid, orderId);
    if (order.status !== 'PLACED' && order.status !== 'ACCEPTED') {
      throw new HttpError(400, 'Order is no longer eligible for cancellation');
    }
    await this.db.query('UPDATE orders SET cancelled = 1 WHERE id = $1 AND user_id = $2', [orderId, uid]);
    this.emitOrderChange({ type: 'cancelled', uid, orderId });
    return { ...order, status: 'CANCELLED' };
  }
}
