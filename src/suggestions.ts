import type { OrderingService } from './commerce.js';

export type MealPeriod = 'breakfast' | 'lunch' | 'evening snack' | 'dinner' | 'late night';
export type WeatherCondition = 'rainy' | 'hot' | 'cool' | 'mild';

export type TimeSuggestionItem = {
  dish_id: string;
  name: string;
  restaurant: string;
  restaurant_id: string;
  price: number;
  eta_minutes: number;
  rating: number;
  time_match: boolean;
};

export type TimeSuggestionsResult = {
  period: MealPeriod;
  local_time: string;
  time_zone: 'Asia/Kolkata';
  suggestions: TimeSuggestionItem[];
};

export type WeatherSuggestionItem = TimeSuggestionItem & { weather_match?: boolean };

export type WeatherSuggestionsResult = {
  period: MealPeriod;
  local_time: string;
  time_zone: 'Asia/Kolkata';
  suggestions: WeatherSuggestionItem[];
  weather: {
    temperature_c: number;
    condition: WeatherCondition;
    source: 'Open-Meteo' | 'wttr.in';
    location: 'city centre';
  } | null;
  weather_unavailable?: string;
};

export type TimeSuggestionsOptions = {
  now?: Date;
  limit?: number;
};

export type WeatherSuggestionsOptions = {
  now?: Date;
  limit?: number;
  fetcher?: typeof fetch;
  weatherApiBase?: string;
};

const DEFAULT_SUGGESTION_LIMIT = 6;
const WEATHER_CANDIDATE_POOL = 100;
const WEATHER_TIMEOUT_MS = 8_000;
const WEATHER_CACHE_TTL_MS = 10 * 60 * 1_000;
const OPEN_METEO_HOST = 'api.open-meteo.com';
const OPEN_METEO_PATH = '/v1/forecast';
const WTTR_RAIN_CODES = new Set([176, 263, 266, 293, 296, 299, 302, 305, 308, 353, 356, 359, 386, 389]);

type CachedWeather = { snapshot: WeatherSnapshot; expires: number };
const weatherCache = new Map<string, CachedWeather>();

const PERIOD_KEYWORDS: Record<MealPeriod, RegExp> = {
  breakfast: /\b(idli|dosa|poha|upma|uttapam|paratha)\b/i,
  lunch: /\b(thali|rice|biryani|curry|meal|dal)\b/i,
  'evening snack': /\b(chaat|samosa|pakora|roll|sandwich|vada)\b/i,
  dinner: /\b(thali|biryani|curry|rice|roti|paneer)\b/i,
  'late night': /\b(thali|biryani|curry|rice|roti|paneer|roll|sandwich)\b/i,
};

const CITY_COORDINATES: Readonly<Partial<Record<string, readonly [number, number]>>> = {
  bengaluru: [12.9716, 77.5946],
  mumbai: [19.076, 72.8777],
  delhi: [28.6139, 77.209],
  hyderabad: [17.385, 78.4867],
  pune: [18.5204, 73.8567],
  chennai: [13.0827, 80.2707],
};

const HOT_THRESHOLD_C = 30;
const COOL_THRESHOLD_C = 22;

function mealPeriodForHour(hour: number): MealPeriod {
  if (hour >= 5 && hour < 11) return 'breakfast';
  if (hour >= 11 && hour < 16) return 'lunch';
  if (hour >= 16 && hour < 19) return 'evening snack';
  if (hour >= 19 && hour < 22) return 'dinner';
  return 'late night';
}

// Single owner of the hot/cool cut-offs, shared by the Open-Meteo classifier
// and the wttr.in fallback so the two providers cannot drift apart.
function conditionForTemperature(temperature: number): WeatherCondition {
  if (temperature >= HOT_THRESHOLD_C) return 'hot';
  if (temperature <= COOL_THRESHOLD_C) return 'cool';
  return 'mild';
}

function classifyWeather(temperature: number, code: number): WeatherCondition {
  const isRain = (code >= 51 && code <= 67) || (code >= 80 && code <= 82) || (code >= 95 && code <= 99);
  if (isRain) return 'rainy';
  return conditionForTemperature(temperature);
}

function weatherKeywordPattern(condition: WeatherCondition): RegExp | undefined {
  if (condition === 'rainy' || condition === 'cool') return /\b(soup|chai|tea|pakora|samosa|curry)\b/i;
  if (condition === 'hot') return /\b(lassi|juice|salad|curd|ice cream|kulfi)\b/i;
  return undefined;
}

type WeatherSnapshot = { temperature: number; condition: WeatherCondition; source: 'Open-Meteo' | 'wttr.in' };

async function fetchWttrFallback(city: string, fetcher: typeof fetch): Promise<WeatherSnapshot> {
  const url = `https://wttr.in/${encodeURIComponent(city)}?format=j1`;
  const response = await fetcher(url, { signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`wttr.in returned HTTP ${response.status}`);
  const body = (await response.json()) as {
    current_condition?: Array<{ temp_C?: string; weatherCode?: string }>;
  };
  const current = body.current_condition?.[0];
  const temperature = Number(current?.temp_C);
  const code = Number(current?.weatherCode);
  if (!Number.isFinite(temperature) || !Number.isFinite(code)) {
    throw new Error('wttr.in returned invalid numeric fields');
  }
  const condition = WTTR_RAIN_CODES.has(code) ? 'rainy' : conditionForTemperature(temperature);
  return { temperature, condition, source: 'wttr.in' };
}

async function fetchWeatherSnapshot(
  city: string,
  coordinates: readonly [number, number],
  fetcher: typeof fetch,
  weatherApiBase?: string,
  allowFallback = false,
): Promise<WeatherSnapshot> {
  const forecastUrl = weatherApiBase
    ? new URL(weatherApiBase)
    : new URL(OPEN_METEO_PATH, `https://${OPEN_METEO_HOST}`);
  forecastUrl.searchParams.set('latitude', String(coordinates[0]));
  forecastUrl.searchParams.set('longitude', String(coordinates[1]));
  forecastUrl.searchParams.set('current', 'temperature_2m,weather_code');

  try {
    const response = await fetcher(forecastUrl, { signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`Weather provider returned HTTP ${response.status}`);
    const body = (await response.json()) as { current?: { temperature_2m?: number; weather_code?: number } };
    const temperature = body.current?.temperature_2m;
    const code = body.current?.weather_code;
    if (
      typeof temperature !== 'number' ||
      !Number.isFinite(temperature) ||
      typeof code !== 'number' ||
      !Number.isFinite(code)
    ) {
      throw new Error('Weather provider returned invalid numeric fields');
    }
    return { temperature, condition: classifyWeather(temperature, code), source: 'Open-Meteo' };
  } catch (openMeteoError) {
    if (!allowFallback) throw openMeteoError;
    return fetchWttrFallback(city, fetcher);
  }
}

// All supported cities are in India; use their local time rather than the server's timezone.
export async function timeSuggestions(service: OrderingService, uid: string, options?: TimeSuggestionsOptions): Promise<TimeSuggestionsResult> {
  const opts = options ?? {};
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? DEFAULT_SUGGESTION_LIMIT;
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
  const hour = Number(localTime.split(':')[0]);
  const period = mealPeriodForHour(hour);
  const pattern = PERIOD_KEYWORDS[period];

  const items: TimeSuggestionItem[] = (await service.search(uid, { limit: 20 }))
    .flatMap(restaurant =>
      restaurant.matching_dishes.map(dish => ({
        dish_id: dish.id,
        name: dish.name,
        restaurant: restaurant.name,
        restaurant_id: restaurant.id,
        price: dish.price,
        eta_minutes: dish.eta_minutes,
        rating: restaurant.rating,
        time_match: pattern.test(dish.name),
      })),
    );
  items.sort((a, b) => Number(b.time_match) - Number(a.time_match) || b.rating - a.rating || a.price - b.price);
  return {
    period,
    local_time: localTime,
    time_zone: 'Asia/Kolkata',
    suggestions: items.slice(0, limit),
  };
}

function limitBaseSuggestions(base: TimeSuggestionsResult, limit: number): TimeSuggestionsResult {
  return { ...base, suggestions: base.suggestions.slice(0, limit) };
}

async function resolveWeatherSnapshot(
  city: string,
  coordinates: readonly [number, number],
  fetcher: typeof fetch,
  options: WeatherSuggestionsOptions,
  useLiveCache: boolean,
): Promise<WeatherSnapshot> {
  const cached = useLiveCache ? weatherCache.get(city) : undefined;
  if (cached && cached.expires > Date.now()) return cached.snapshot;
  const snapshot = await fetchWeatherSnapshot(city, coordinates, fetcher, options.weatherApiBase, useLiveCache);
  if (useLiveCache) {
    weatherCache.set(city, { snapshot, expires: Date.now() + WEATHER_CACHE_TTL_MS });
  }
  return snapshot;
}

function withWeather(
  base: TimeSuggestionsResult,
  snapshot: WeatherSnapshot,
  limit: number,
): WeatherSuggestionsResult {
  const pattern = weatherKeywordPattern(snapshot.condition);
  const suggestions = base.suggestions
    .map(item => ({ ...item, weather_match: Boolean(pattern?.test(item.name)) }))
    .sort((a, b) => Number(b.weather_match) - Number(a.weather_match))
    .slice(0, limit);
  return {
    ...base,
    suggestions,
    weather: {
      temperature_c: snapshot.temperature,
      condition: snapshot.condition,
      source: snapshot.source,
      location: 'city centre',
    },
  };
}

function withoutWeather(
  fallback: TimeSuggestionsResult,
  weatherUnavailable: string,
): WeatherSuggestionsResult {
  return { ...fallback, weather: null, weather_unavailable: weatherUnavailable };
}

export async function weatherSuggestions(service: OrderingService, uid: string, options?: WeatherSuggestionsOptions): Promise<WeatherSuggestionsResult> {
  const opts = options ?? {};
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? DEFAULT_SUGGESTION_LIMIT;
  const fetcher = opts.fetcher ?? fetch;
  const base = await timeSuggestions(service, uid, { now, limit: WEATHER_CANDIDATE_POOL });
  const fallback = limitBaseSuggestions(base, limit);
  const city = (await service.profile(uid)).city.trim().toLowerCase();
  const coordinates = CITY_COORDINATES[city];
  if (!coordinates) {
    return withoutWeather(
      fallback,
      'Weather is unavailable for this city; these suggestions use the time of day.',
    );
  }
  try {
    const useLiveCache = !opts.fetcher && !opts.weatherApiBase;
    const snapshot = await resolveWeatherSnapshot(city, coordinates, fetcher, opts, useLiveCache);
    return withWeather(base, snapshot, limit);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    process.stderr.write(`[suggestions] Weather lookup failed (${city}): ${detail}\n`);
    return withoutWeather(
      fallback,
      'Weather is temporarily unavailable; these suggestions use the time of day.',
    );
  }
}
