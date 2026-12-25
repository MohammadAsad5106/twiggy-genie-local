import { z } from 'zod';
import {
  APPROVALS,
  MAX_ITEM_QUANTITY,
  ORDER_STATUSES,
  type MenuResult,
  type SearchResult,
} from './catalog.js';
import type {
  Cart,
  OrderingService,
  PlaceResult,
  Preview,
  SwapAlternative,
  TrackedOrder,
} from './commerce.js';
import { formatZodError, HttpError } from './http/errors.js';
import type { OrderPreferences } from './preferences.js';
import {
  timeSuggestions,
  weatherSuggestions,
  type TimeSuggestionsResult,
  type WeatherSuggestionsResult,
} from './suggestions.js';

const vegTypeSchema = z.enum(['veg', 'egg', 'nonveg']);
const orderStatusSchema = z.enum([...ORDER_STATUSES, 'CANCELLED']);
const mealPeriodSchema = z.enum(['breakfast', 'lunch', 'evening snack', 'dinner', 'late night']);

const publicRestaurantSchema = z.object({
  id: z.string(),
  name: z.string(),
  city: z.string(),
  cuisine: z.string(),
  lat: z.number(),
  lng: z.number(),
  rating: z.number(),
  is_open: z.boolean(),
  open_hours: z.string().optional(),
  price_band: z.number().optional(),
});

const dishSchema = z.object({
  id: z.string(),
  restaurant_id: z.string(),
  name: z.string(),
  veg_type: vegTypeSchema,
  jain_friendly: z.boolean(),
  allergens: z.array(z.string()),
  price: z.number(),
  prep_minutes: z.number(),
  spice_level: z.number(),
  rating: z.number().optional(),
});

const matchingDishSchema = dishSchema.extend({ eta_minutes: z.number() });
const menuDishSchema = dishSchema.extend({ blocked_for_you: z.string().nullable() });

const searchResultSchema = publicRestaurantSchema.extend({
  matching_dishes: z.array(matchingDishSchema),
});

const cartItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant_id: z.string(),
  qty: z.number(),
  price: z.number(),
});

const cartSchema = z.object({
  items: z.array(cartItemSchema),
  total: z.number(),
  restaurant_id: z.string().nullable(),
});

const previewSchema = cartSchema.extend({
  preview_id: z.string(),
  eta_minutes: z.number(),
  expires: z.number(),
  budget: z.number().nullable(),
  over_budget: z.boolean(),
  second_confirmation_required: z.boolean(),
  allergen_notice: z.string(),
});

const trackedOrderSchema = z.object({
  order_id: z.string(),
  status: orderStatusSchema,
  cart: cartSchema,
});

const placeResultSchema = z.object({
  outcome: z.enum(['budget_approved', 'second_confirmation_required', 'placed']),
  budget_approved: z.boolean().optional(),
  second_confirmation_required: z.boolean().optional(),
  message: z.string().optional(),
  order_id: z.string().optional(),
  status: z.literal('PLACED').optional(),
  restaurant_name: z.string().optional(),
  eta_minutes: z.number().optional(),
  items: z.array(cartItemSchema).optional(),
  total: z.number().optional(),
  restaurant_id: z.string().nullable().optional(),
});

const timeSuggestionItemSchema = z.object({
  dish_id: z.string(),
  name: z.string(),
  restaurant: z.string(),
  restaurant_id: z.string(),
  price: z.number(),
  eta_minutes: z.number(),
  rating: z.number(),
  time_match: z.boolean(),
});

const timeSuggestionsOutputSchema = z.object({
  period: mealPeriodSchema,
  local_time: z.string(),
  time_zone: z.literal('Asia/Kolkata'),
  suggestions: z.array(timeSuggestionItemSchema),
});

const weatherSuggestionsOutputSchema = z.object({
  period: mealPeriodSchema,
  local_time: z.string(),
  time_zone: z.literal('Asia/Kolkata'),
  suggestions: z.array(timeSuggestionItemSchema.extend({ weather_match: z.boolean().optional() })),
  weather: z
    .object({
      temperature_c: z.number(),
      condition: z.enum(['rainy', 'hot', 'cool', 'mild']),
      source: z.enum(['Open-Meteo', 'wttr.in']),
      location: z.literal('city centre'),
    })
    .nullable(),
  weather_unavailable: z.string().optional(),
});

const orderPreferencesOutputSchema = z.object({
  total_orders: z.number(),
  favorite_cuisines: z.array(z.string()),
  typical_spend: z.number().nullable(),
  preferred_spice_level: z.number().nullable(),
  usual_orders: z.array(
    z.object({
      restaurant_id: z.string(),
      restaurant_name: z.string(),
      cuisine: z.string(),
      order_count: z.number(),
      items: z.array(
        z.object({
          dish_id: z.string(),
          name: z.string(),
          qty: z.number(),
          price: z.number(),
          eligible_now: z.boolean(),
          blocked_reason: z.string().nullable(),
        }),
      ),
      total: z.number(),
      available_now: z.boolean(),
      unavailable_reason: z.string().nullable(),
      suggestion_prompt: z.string(),
    }),
  ),
  favorite_dishes: z.array(
    z.object({
      dish_id: z.string(),
      name: z.string(),
      restaurant_id: z.string(),
      restaurant_name: z.string(),
      times_ordered: z.number(),
      typical_qty: z.number(),
      price: z.number(),
      eligible_now: z.boolean(),
    }),
  ),
});

export const outputSchemas = {
  suggest_by_time: timeSuggestionsOutputSchema,
  suggest_by_weather: weatherSuggestionsOutputSchema,
  get_usual_orders: orderPreferencesOutputSchema,
  search_restaurants: z.object({ results: z.array(searchResultSchema) }),
  get_menu: z.object({
    restaurant: publicRestaurantSchema,
    dishes: z.array(menuDishSchema),
    allergen_notice: z.string(),
  }),
  find_swap_alternatives: z.object({
    results: z.array(
      z.object({
        dish_id: z.string(),
        name: z.string(),
        restaurant_id: z.string(),
        restaurant_name: z.string(),
        price: z.number(),
        spice_level: z.number(),
        veg_type: vegTypeSchema,
        eta_minutes: z.number(),
      }),
    ),
  }),
  add_to_cart: cartSchema,
  view_cart: cartSchema,
  preview_order: previewSchema,
  place_order: placeResultSchema,
  track_order: trackedOrderSchema,
  cancel_order: trackedOrderSchema,
} as const;

export const definitions = {
  suggest_by_time: {
    description:
      'Suggest eligible available dishes for the current local time, using the customer\u2019s saved city and food preferences.',
    schema: z.object({}),
  },
  suggest_by_weather: {
    description:
      'Suggest eligible dishes for current weather and time in the saved city. If weather is unavailable, use the stated fallback.',
    schema: z.object({}),
  },
  get_usual_orders: {
    description:
      'Get the customer\u2019s preference memory from past non-cancelled orders: favorite cuisines, typical spend, favorite dishes, and usual order per restaurant (validated against current diet, allergens, city and availability). Pass restaurant_name when the customer mentions a specific restaurant (e.g. "Meghana\u2019s").',
    schema: z.object({
      restaurant_name: z.string().optional(),
    }),
  },
  search_restaurants: {
    description:
      'Search eligible dishes. Use cuisine for categories: South Indian, North Indian, Chinese, Street Food, Biryani, Healthy, Seafood, Desserts. For sweets, dessert, mithai or meetha use cuisine="Desserts" and omit query. Use query only for a specific dish or restaurant name, e.g. "gulab jamun" or "Sweet House". Never search phrases like "sweet dishes", "desser dishes", "food options" or whole sentences. For general requests omit query and cuisine. Use min_spice for spicy requests, max_eta_minutes for speed and structured price fields for budget. Use include_over_budget only when the customer asks to consider spending over their saved budget.',
    schema: z.object({
      query: z.string().optional(),
      city: z.string().optional(),
      cuisine: z.string().optional(),
      min_price: z.number().nonnegative().optional(),
      max_price: z.number().positive().optional(),
      max_eta_minutes: z.number().positive().optional(),
      min_spice: z.number().int().min(1).max(5).optional(),
      max_spice: z.number().int().min(1).max(5).optional(),
      veg_only: z.boolean().optional(),
      include_over_budget: z.boolean().optional(),
      min_rating: z.number().min(0).max(5).optional(),
      limit: z.number().int().min(1).max(MAX_ITEM_QUANTITY).optional(),
    }),
  },
  get_menu: {
    description: 'Get a restaurant menu with dietary blocks',
    schema: z.object({ restaurant_id: z.string() }),
  },
  find_swap_alternatives: {
    description:
      'Find eligible dietary-safe swap alternatives for a dish (e.g. less spicy, cheaper, veg-only, or same restaurant).',
    schema: z.object({
      dish_id: z.string(),
      less_spicy: z.boolean().optional(),
      cheaper: z.boolean().optional(),
      veg_only: z.boolean().optional(),
      same_restaurant: z.boolean().optional(),
      limit: z.number().int().min(1).max(10).optional(),
    }),
  },
  add_to_cart: {
    description: 'Set absolute dish quantity in the cart; zero removes the dish',
    schema: z.object({
      dish_id: z.string(),
      quantity: z.number().int().min(0).max(MAX_ITEM_QUANTITY),
    }),
  },
  view_cart: {
    description: 'View the current cart',
    schema: z.object({}),
  },
  preview_order: {
    description: 'Preview the current cart before explicit customer approval',
    schema: z.object({}),
  },
  place_order: {
    description:
      'Place an approved preview. If over budget, the first approve accepts the budget exception only; obtain a separate order approval. Above \u20b92,000 obtain another separate confirmation.',
    schema: z.object({
      preview_id: z.string(),
      approval: z.enum(APPROVALS),
    }),
  },
  track_order: {
    description: 'Track your order',
    schema: z.object({ order_id: z.string() }),
  },
  cancel_order: {
    description: 'Cancel your eligible order',
    schema: z.object({ order_id: z.string() }),
  },
} as const;

export type ToolName = keyof typeof definitions;

export type ToolResultMap = {
  suggest_by_time: TimeSuggestionsResult;
  suggest_by_weather: WeatherSuggestionsResult;
  get_usual_orders: OrderPreferences;
  search_restaurants: SearchResult[];
  get_menu: MenuResult;
  find_swap_alternatives: SwapAlternative[];
  add_to_cart: Cart;
  view_cart: Cart;
  preview_order: Preview;
  place_order: PlaceResult;
  track_order: TrackedOrder;
  cancel_order: TrackedOrder;
};

export type AnyToolResult = ToolResultMap[ToolName];

function parseInput<T extends z.ZodTypeAny>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new HttpError(400, `Invalid arguments: ${formatZodError(parsed.error)}`);
  }
  return parsed.data;
}

export function runTool<K extends ToolName>(
  service: OrderingService,
  uid: string,
  name: K,
  input: unknown,
): Promise<ToolResultMap[K]>;
export function runTool(
  service: OrderingService,
  uid: string,
  name: string,
  input: unknown,
): Promise<AnyToolResult>;
export async function runTool(service: OrderingService, uid: string, name: string, input: unknown): Promise<AnyToolResult> {
  switch (name) {
    case 'suggest_by_time': {
      parseInput(definitions.suggest_by_time.schema, input);
      return timeSuggestions(service, uid);
    }
    case 'suggest_by_weather': {
      parseInput(definitions.suggest_by_weather.schema, input);
      return await weatherSuggestions(service, uid);
    }
    case 'get_usual_orders': {
      const args = parseInput(definitions.get_usual_orders.schema, input);
      return service.orderPreferences(uid, args.restaurant_name);
    }
    case 'search_restaurants': {
      const args = parseInput(definitions.search_restaurants.schema, input);
      return service.search(uid, args);
    }
    case 'get_menu': {
      const args = parseInput(definitions.get_menu.schema, input);
      return service.menu(uid, args.restaurant_id);
    }
    case 'find_swap_alternatives': {
      const args = parseInput(definitions.find_swap_alternatives.schema, input);
      if (!service.findSwapAlternatives) {
        throw new HttpError(400, 'Swap alternatives are unavailable in this mode');
      }
      return service.findSwapAlternatives(uid, args.dish_id, {
        less_spicy: args.less_spicy,
        cheaper: args.cheaper,
        veg_only: args.veg_only,
        same_restaurant: args.same_restaurant,
        limit: args.limit,
      });
    }
    case 'add_to_cart': {
      const args = parseInput(definitions.add_to_cart.schema, input);
      return service.setCartItem(uid, args.dish_id, args.quantity);
    }
    case 'view_cart': {
      parseInput(definitions.view_cart.schema, input);
      return service.cart(uid);
    }
    case 'preview_order': {
      parseInput(definitions.preview_order.schema, input);
      return service.preview(uid);
    }
    case 'place_order': {
      const args = parseInput(definitions.place_order.schema, input);
      return service.place(uid, args.preview_id, args.approval);
    }
    case 'track_order': {
      const args = parseInput(definitions.track_order.schema, input);
      return service.track(uid, args.order_id);
    }
    case 'cancel_order': {
      const args = parseInput(definitions.cancel_order.schema, input);
      return service.cancel(uid, args.order_id);
    }
    default:
      throw new HttpError(404, `Unknown tool: ${name}`);
  }
}
