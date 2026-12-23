import type { Catalog, Profile } from '../catalog.js';

export type ModelProfile = {
  city: string | null;
  diet: Profile['diet'];
  allergens: string[];
  budget: number | null;
};

export type AllergenConflict = {
  dish: string;
  allergen: string;
};

const ALLERGEN_REPLACEMENTS: ReadonlyArray<
  readonly [RegExp, (match: string, group: string) => string]
> = [
  [/\b(?:allergen|allergy)[\s-]*free\b/gi, () => 'allergen labels are not a safety guarantee'],
  [/\bno\s+allergens?\b(?!\s+(?:are\s+)?listed\b)/gi, () => 'no allergens listed in the dataset'],
  [
    /\b(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)[\s-]*free\b/gi,
    (_match, name) => `no ${name} listed in the dataset`,
  ],
  [
    /\bfree\s+(?:from|of)\s+(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)\b/gi,
    (_match, name) => `no ${name} listed in the dataset`,
  ],
  [
    /\b(?:contains?|contain)\s+no\s+(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)\b/gi,
    (_match, name) => `has no ${name} listed in the dataset`,
  ],
  [
    /\bno\s+(gluten|dairy|soy|egg|peanut|tree[ -]?nut|shellfish)\b(?!\s+(?:(?:is|are)\s+)?listed\b)/gi,
    (_match, name) => `no ${name} listed in the dataset`,
  ],
  [
    /\bsearch\s+without\s+(?:the\s+)?(?:vegetarian|vegan|jain|dietary|allergy|allergen)\s+(?:filter|restriction|constraint)\b/gi,
    () => 'explore another suitable dish',
  ],
  [
    /\bsearch\s+with\s+fewer\s+constraints\b/gi,
    () => 'try another dish or adjust a price or delivery-time limit',
  ],
];

const NEGATION_PREFIX_PATTERN = /\b(?:no|not|without|avoid|skip|exclude|don't|do not)\s+(?:the\s+)?$/;
const REGEX_ESCAPE_PATTERN = /[.*+?^${}()|[\]\\]/g;
const STREAM_BUFFER_THRESHOLD = 128;
const STREAM_TAIL_HOLD = 80;
const MIN_DISH_NAME_LENGTH = 5;
const NEGATION_LOOKBACK_CHARS = 30;

/** Narrow wording guard. Dataset labels cannot prove a dish is allergen-free. */
export function qualifyAllergenClaims(text: string): string {
  let result = text;
  for (const [pattern, replacer] of ALLERGEN_REPLACEMENTS) {
    result = result.replace(pattern, replacer);
  }
  return result;
}

/** Sanitize saved profile to recognized catalogue values for LLM prompt context. */
export function buildModelProfile(catalog: Catalog, profile: Profile): ModelProfile {
  const normalizedCity = profile.city.trim().toLowerCase();
  const city = catalog.restaurants.find(item => item.city.toLowerCase() === normalizedCity)?.city ?? null;
  const allergens = catalog.knownAllergens.filter(known =>
    profile.allergens.some(saved => saved.toLowerCase() === known.toLowerCase()),
  );
  return {
    city,
    diet: profile.diet,
    allergens,
    budget: profile.budget ?? null,
  };
}

/** Refuse requests explicitly naming a dish whose every dataset variant lists a saved allergen. */
export function findRequestedAllergen(
  catalog: Catalog,
  profile: Profile,
  message: string,
): AllergenConflict | null {
  if (!profile.allergens.length) return null;
  const text = message.toLowerCase();
  for (const [dishName, variants] of catalog.dishGroups) {
    if (dishName.length < MIN_DISH_NAME_LENGTH) continue;
    const escaped = dishName.replace(REGEX_ESCAPE_PATTERN, '\\$&');
    const match = new RegExp(`\\b${escaped}\\b`, 'i').exec(text);
    if (!match) continue;
    const prefix = text.slice(Math.max(0, match.index - NEGATION_LOOKBACK_CHARS), match.index);
    if (NEGATION_PREFIX_PATTERN.test(prefix)) continue;
    const matchedAllergen = profile.allergens.find(saved =>
      variants.every(variant => variant.allergens.some(item => item.toLowerCase() === saved.toLowerCase())),
    );
    if (matchedAllergen) {
      return { dish: dishName, allergen: matchedAllergen };
    }
  }
  return null;
}

/** Buffer a short tail so claims split across stream chunks are still qualified. */
export class AllergenTextStream {
  private pending = '';

  constructor(private readonly emit: (text: string) => void) {}

  push(text: string): void {
    this.pending += text;
    if (this.pending.length <= STREAM_BUFFER_THRESHOLD) return;
    this.pending = qualifyAllergenClaims(this.pending);
    const limit = this.pending.length - STREAM_TAIL_HOLD;
    const cut = this.pending.lastIndexOf(' ', limit);
    if (cut < 0) return;
    const safe = this.pending.slice(0, cut);
    this.pending = this.pending.slice(cut);
    if (safe) this.emit(safe);
  }

  flush(): void {
    if (this.pending) this.emit(qualifyAllergenClaims(this.pending));
    this.pending = '';
  }
}
