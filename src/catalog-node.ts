import { readFileSync } from 'node:fs';
import {
  buildCatalog,
  parseJson,
  type Catalog,
  type Dish,
  type Restaurant,
} from './catalog.js';
import { HttpError } from './errors.js';

/**
 * Node-only catalog loader. It reads the bundled JSON with node:fs, so it must
 * never be imported by the Worker bundle (src/worker/**), which builds its
 * catalog from imported JSON modules instead.
 */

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
