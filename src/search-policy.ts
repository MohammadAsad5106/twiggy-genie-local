// Only rewrite whole category phrases. "Sweet House" is a real restaurant.
const DESSERT_CATEGORY_PATTERN =
  /^(?:desserts?|desser|deserts?|sweets?|sweet treats?|mithai|meetha|mitha|\u092e\u093f\u0920\u093e\u0908|\u092e\u0940\u0920\u093e)$/iu;
const KNOWN_CUISINE_PATTERN =
  /^(?:south indian|north indian|chinese|street food|healthy|seafood|biryani)$/i;
const STRICT_MINIMUM_PATTERN =
  /\b(?:strict(?:ly)?|only|minimum|min|at least|no less than|nothing (?:below|under)|not (?:below|under)|no cheaper|or more|above|se kam nahi)\b|\u0938\u0947 \u0915\u092e \u0928\u0939\u0940\u0902/i;

const SYNONYM_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bbiriyani\b/gi, 'biryani'],
  [/\bbriyani\b/gi, 'biryani'],
  [/\bpanir\b/gi, 'paneer'],
  [/\bchiken\b/gi, 'chicken'],
  [/\bdahi\b/gi, 'curd'],
  [/\bbhindi\b/gi, 'okra'],
  [/\bteekha\b/gi, 'spicy'],
  [/\btikha\b/gi, 'spicy'],
  [/\bchole\b/gi, 'chana'],
];

export function normalizeSearchTerm(text: string): string {
  const term = text.trim().replace(/\s+/g, ' ');
  const core = term
    .replace(/^(?:something|some|any)\s+/i, '')
    .replace(/\s+(?:dishes?|dish|foods?|items?|options?|cuisine)$/i, '');
  if (DESSERT_CATEGORY_PATTERN.test(core)) return 'Desserts';
  if (KNOWN_CUISINE_PATTERN.test(core)) return core;
  let normalized = term;
  for (const [pattern, replacement] of SYNONYM_REPLACEMENTS) {
    normalized = normalized.replace(pattern, replacement);
  }
  return normalized;
}

// Apply flexible budgets to chat only. Direct API filters remain literal.
export function buildBudgetFallbackArgs<T extends { min_price?: number; max_price?: number }>(
  message: string,
  args: T,
): Omit<T, 'min_price'> | undefined {
  const { min_price, max_price, ...rest } = args;
  if (
    typeof min_price !== 'number' ||
    typeof max_price !== 'number' ||
    min_price <= 0 ||
    min_price > max_price
  ) {
    return undefined;
  }
  if (STRICT_MINIMUM_PATTERN.test(message)) return undefined;
  return { ...rest, max_price } as Omit<T, 'min_price'>;
}
