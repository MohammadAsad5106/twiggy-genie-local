import type {
  Approval,
  Catalog,
  MenuResult,
  OrderStatus,
  Profile,
  SearchQuery,
  SearchResult,
} from './catalog.js';

/**
 * Runtime-neutral ordering model shared by the commerce service, preference
 * memory, group adapters, the agent and the HTTP/Worker transports. It depends
 * only on the pure catalog domain so no consumer has to import the service
 * implementation (which would create import cycles).
 */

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

/**
 * The next customer action the service will accept for a preview. It is the
 * single approval ladder both transports and the chat agent branch on instead
 * of re-deriving the budget and high-value gates from flags.
 */
export type NextApproval = 'approve_budget' | 'confirm_order' | 'confirm_again' | 'place';

/**
 * The exact reply that approves anything. Every confirmation path (chat turn,
 * MCP `place_order`, the review UI) must use this one pattern.
 */
export const STRICT_YES_PATTERN = /^\s*yes\s*$/i;

export type Preview = Cart & {
  preview_id: string;
  eta_minutes: number;
  expires: number;
  budget: number | null;
  over_budget: boolean;
  second_confirmation_required: boolean;
  next_approval: NextApproval;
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
  | {
      outcome: 'budget_approved';
      budget_approved: true;
      next_approval: NextApproval;
      message: string;
    }
  | {
      outcome: 'second_confirmation_required';
      second_confirmation_required: true;
      next_approval: NextApproval;
      message: string;
    }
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

export type OrderChangeEvent = {
  type: 'placed' | 'cancelled';
  uid: string;
  orderId: string;
};

export type OrderChangeListener = (event: OrderChangeEvent) => void;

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
}
