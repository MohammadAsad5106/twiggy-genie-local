import { readFileSync } from 'node:fs';
import { HttpError, isPlainObject } from './http/errors.js';
import { normalizeSearchTerm } from './search-policy.js';

export const DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'] as const;
export const APPROVALS = ['approve', 'approve again'] as const;
export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
] as const;

export const MAX_ITEM_QUANTITY = 20;
export const HIGH_VALUE_THRESHOLD_INR = 2_000;

export type Diet = (typeof DIETS)[number];
export type VegType = 'veg' | 'egg' | 'nonveg';
export type Approval = (typeof APPROVALS)[number];
export type OrderStatus = (typeof ORDER_STATUSES)[number] | 'CANCELLED';

export type Profile = {
  city: string;
  address?: string | null;
  diet: Diet;
  allergens: string[];
  budget?: number | null;
  lat?: number | null;
  lng?: number | null;
};

export type Restaurant = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  is_open: boolean;
};

export type PublicRestaurant = Omit<Restaurant, 'description'>;

export type Dish = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: VegType;
  jain_friendly: boolean;
  allergens: string[];
  price: number;
  prep_minutes: number;
  spice_level: number;
};

export type Catalog = {
  restaurants: readonly Restaurant[];
  dishes: readonly Dish[];
  restaurantsById: ReadonlyMap<string, Restaurant>;
  dishesById: ReadonlyMap<string, Dish>;
  dishesByRestaurant: ReadonlyMap<string, readonly Dish[]>;
  dishGroups: ReadonlyMap<string, readonly Dish[]>;
  knownAllergens: readonly string[];
};

export type SearchQuery = {
  query?: string;
  city?: string;
  cuisine?: string;
  min_price?: number;
  max_price?: number;
  max_eta_minutes?: number;
  min_spice?: number;
  max_spice?: number;
  veg_only?: boolean;
  include_over_budget?: boolean;
  min_rating?: number;
  limit?: number;
};

export type MatchingDish = Dish & { eta_minutes: number };
export type SearchResult = PublicRestaurant & { matching_dishes: MatchingDish[] };
export type MenuDish = Dish & { blocked_for_you: string | null };
export type MenuResult = {
  restaurant: PublicRestaurant;
  dishes: MenuDish[];
  allergen_notice: string;
};

const EARTH_DIAMETER_KM = 12_742;
const MAX_ADDRESS_LENGTH = 300;
const DEFAULT_TRAVEL_MINUTES = 20;
const BASE_TRAVEL_MINUTES = 5;
const MINUTES_PER_KM = 3;
const MAX_MATCHING_DISHES = 5;
const DEFAULT_SEARCH_LIMIT = 10;

const VALID_DIETS: ReadonlySet<string> = new Set(DIETS);

const STOP_WORDS = new Set([
  'dish', 'dishes', 'items', 'options', 'something', 'food', 'order', 'want', 'some',
  'spicy', 'hot', 'fiery', 'teekha', 'under', 'above', 'veg', 'vegetarian', 'vegan',
  'jain', 'please', 'nice', 'light', 'meal', 'dinner', 'lunch', 'breakfast', 'the',
  'and', 'for', 'with', 'without', 'from', 'that', 'arrives', 'minutes', 'minute',
  'rupees', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
]);

const SPICY_PATTERN = /\b(?:spicy|hot|fiery|teekha)\b/i;
const ALLERGEN_NEGATION_PATTERN =
  /\b(?:no|without|avoid|allergic to|free of)\s+(?:peanuts?|dairy|gluten|soy|eggs?|shellfish|tree[ -]?nuts?)\b/g;
const ALLERGEN_FREE_PATTERN =
  /\b(?:peanuts?|dairy|gluten|soy|eggs?|shellfish|tree[ -]?nuts?)[ -]+free\b/g;

export function parseJson<T>(raw: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new HttpError(500, `Failed to parse ${context}: ${detail}`, { cause: error });
  }
}

export function buildCatalog(restaurants: readonly Restaurant[], dishes: readonly Dish[]): Catalog {
  const restaurantsById = new Map<string, Restaurant>();
  for (const restaurant of restaurants) {
    restaurantsById.set(restaurant.id, restaurant);
  }
  const dishesById = new Map<string, Dish>();
  const dishesByRestaurant = new Map<string, Dish[]>();
  const dishGroups = new Map<string, Dish[]>();
  const allergenSet = new Set<string>();
  for (const dish of dishes) {
    dishesById.set(dish.id, dish);
    const byRest = dishesByRestaurant.get(dish.restaurant_id);
    if (byRest) byRest.push(dish);
    else dishesByRestaurant.set(dish.restaurant_id, [dish]);

    const baseName = dish.name.replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase();
    const group = dishGroups.get(baseName);
    if (group) group.push(dish);
    else dishGroups.set(baseName, [dish]);

    for (const allergen of dish.allergens) allergenSet.add(allergen);
  }
  return {
    restaurants,
    dishes,
    restaurantsById,
    dishesById,
    dishesByRestaurant,
    dishGroups,
    knownAllergens: [...allergenSet],
  };
}

let defaultCatalog: Catalog | null = null;

export function loadDefaultCatalog(): Catalog {
  if (!defaultCatalog) {
    const restaurantsRaw = readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8');
    const dishesRaw = readFileSync(new URL('../data/dishes.json', import.meta.url), 'utf8');
    const restaurants = parseJson<unknown>(restaurantsRaw, 'restaurants catalog');
    const dishes = parseJson<unknown>(dishesRaw, 'dishes catalog');
    if (!Array.isArray(restaurants) || !Array.isArray(dishes)) {
      throw new HttpError(500, 'Catalog files must contain JSON arrays');
    }
    defaultCatalog = buildCatalog(restaurants as Restaurant[], dishes as Dish[]);
  }
  return defaultCatalog;
}

// Descriptions are untrusted free text and are not needed to search or order.
export function toPublicRestaurant(restaurant: Restaurant): PublicRestaurant {
  const { description: _description, ...rest } = restaurant;
  return rest;
}

function hasValidCoordinates(lat: unknown, lng: unknown): boolean {
  if (lat == null && lng == null) return true;
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  return Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
}

export function validateProfile(input: unknown): asserts input is Profile {
  if (!isPlainObject(input)) throw new HttpError(400, 'Invalid profile');
  const { city, address, diet, allergens, budget, lat, lng } = input;
  const validCity = typeof city === 'string' && city.trim().length > 0;
  const validAddress =
    address == null || (typeof address === 'string' && address.trim().length <= MAX_ADDRESS_LENGTH);
  const validDiet = typeof diet === 'string' && VALID_DIETS.has(diet);
  const validAllergens = Array.isArray(allergens) && allergens.every(item => typeof item === 'string');
  const validBudget = budget == null || (typeof budget === 'number' && Number.isFinite(budget) && budget > 0);
  if (!validCity || !validAddress || !validDiet || !validAllergens || !validBudget || !hasValidCoordinates(lat, lng)) {
    throw new HttpError(400, 'Invalid profile');
  }
}

export function normalizeProfile(input: unknown): Profile {
  validateProfile(input);
  const normalizedAddress =
    typeof input.address === 'string' ? input.address.trim() || null : input.address;
  return {
    city: input.city.trim(),
    diet: input.diet,
    allergens: input.allergens.map(item => item.trim()).filter(Boolean),
    ...(input.address !== undefined ? { address: normalizedAddress } : {}),
    ...(input.budget !== undefined ? { budget: input.budget } : {}),
    ...(input.lat !== undefined ? { lat: input.lat } : {}),
    ...(input.lng !== undefined ? { lng: input.lng } : {}),
  };
}

export function estimateTravelMinutes(profile: Profile, restaurant: Restaurant): number {
  if (profile.lat == null || profile.lng == null) return DEFAULT_TRAVEL_MINUTES;
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = toRadians(restaurant.lat - profile.lat);
  const dLng = toRadians(restaurant.lng - profile.lng);
  const haversine =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(profile.lat)) * Math.cos(toRadians(restaurant.lat)) * Math.sin(dLng / 2) ** 2;
  const distanceKm = EARTH_DIAMETER_KM * Math.asin(Math.sqrt(Math.min(1, haversine)));
  return Math.round(BASE_TRAVEL_MINUTES + MINUTES_PER_KM * distanceKm);
}

export function dietBlockReason(profile: Profile, dish: Dish): string | null {
  if (profile.diet === 'jain' && (!dish.jain_friendly || dish.veg_type !== 'veg')) {
    return 'Not Jain-friendly';
  }
  if (profile.diet === 'veg' && dish.veg_type !== 'veg') {
    return 'Not vegetarian';
  }
  if (profile.diet === 'eggetarian' && dish.veg_type === 'nonveg') {
    return 'Not eggetarian';
  }
  return null;
}

export function blockReason(profile: Profile, dish: Dish): string | null {
  const dietBlock = dietBlockReason(profile, dish);
  if (dietBlock) return dietBlock;
  const matchedAllergen = dish.allergens.find(allergen =>
    profile.allergens.some(saved => saved.toLowerCase() === allergen.toLowerCase()),
  );
  return matchedAllergen ? `Contains listed allergen: ${matchedAllergen}` : null;
}

function extractQueryWords(query: string): string[] {
  return query
    .toLowerCase()
    .replace(ALLERGEN_NEGATION_PATTERN, ' ')
    .replace(ALLERGEN_FREE_PATTERN, ' ')
    .split(/[^a-z]+/)
    .filter(word => word.length >= 3 && !STOP_WORDS.has(word));
}

function isWithinEditDistanceOne(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

function tokenMatchesTarget(word: string, target: string): boolean {
  if (target.includes(word)) return true;
  if (word.length < 5) return false;
  return target
    .split(/[^a-z]+/)
    .some(token => token.length >= 4 && isWithinEditDistanceOne(word, token));
}

function matchesQueryWords(dish: Dish, restaurant: Restaurant, words: string[]): boolean {
  if (!words.length) return true;
  const dishTarget = `${dish.name} ${restaurant.cuisine}`.toLowerCase();
  if (words.every(word => tokenMatchesTarget(word, dishTarget))) return true;
  const restaurantName = restaurant.name.toLowerCase();
  return words.length > 1 && words.every(word => tokenMatchesTarget(word, restaurantName));
}

function matchesPriceAndSpice(dish: Dish, profile: Profile, filters: SearchQuery, minSpice?: number): boolean {
  if (filters.max_price != null && dish.price > filters.max_price) return false;
  if (filters.min_price != null && dish.price < filters.min_price) return false;
  if (!filters.include_over_budget && profile.budget != null && dish.price > profile.budget) return false;
  if (minSpice != null && dish.spice_level < minSpice) return false;
  if (filters.max_spice != null && dish.spice_level > filters.max_spice) return false;
  return true;
}

function matchesRestaurant(restaurant: Restaurant, targetCity: string, cuisine: string, filters: SearchQuery): boolean {
  if (!restaurant.is_open) return false;
  if (restaurant.city.toLowerCase() !== targetCity) return false;
  if (cuisine && !restaurant.cuisine.toLowerCase().includes(cuisine)) return false;
  return filters.min_rating == null || restaurant.rating >= filters.min_rating;
}

function matchesDish(
  dish: Dish,
  restaurant: Restaurant,
  profile: Profile,
  filters: SearchQuery,
  words: string[],
  travelMinutes: number,
  minSpice?: number,
): boolean {
  if (blockReason(profile, dish)) return false;
  if (filters.veg_only && dish.veg_type !== 'veg') return false;
  if (!matchesQueryWords(dish, restaurant, words)) return false;
  if (!matchesPriceAndSpice(dish, profile, filters, minSpice)) return false;
  return filters.max_eta_minutes == null || dish.prep_minutes + travelMinutes <= filters.max_eta_minutes;
}

export function searchCatalog(catalog: Catalog, profile: Profile, query?: SearchQuery): SearchResult[] {
  const filters = query ?? {};
  const text = normalizeSearchTerm(String(filters.query ?? ''));
  const cuisine = normalizeSearchTerm(String(filters.cuisine ?? '')).toLowerCase();
  const words = extractQueryWords(text);
  const minSpice = filters.min_spice ?? (SPICY_PATTERN.test(text) ? 3 : undefined);
  const targetCity = String(filters.city || profile.city).trim().toLowerCase();

  const results: SearchResult[] = [];
  for (const restaurant of catalog.restaurants) {
    if (!matchesRestaurant(restaurant, targetCity, cuisine, filters)) continue;
    const travelMinutes = estimateTravelMinutes(profile, restaurant);
    const restaurantDishes = catalog.dishesByRestaurant.get(restaurant.id) ?? [];
    const matches = restaurantDishes
      .filter(dish => matchesDish(dish, restaurant, profile, filters, words, travelMinutes, minSpice))
      .slice(0, MAX_MATCHING_DISHES)
      .map(dish => ({ ...dish, eta_minutes: dish.prep_minutes + travelMinutes }));
    if (matches.length) {
      results.push({ ...toPublicRestaurant(restaurant), matching_dishes: matches });
    }
  }

  return results
    .sort((a, b) => b.rating - a.rating)
    .slice(0, filters.limit ?? DEFAULT_SEARCH_LIMIT);
}
