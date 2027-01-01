import dishesData from '../../data/dishes.json';
import restaurantsData from '../../data/restaurants.json';
import type { LlmConfig } from '../agent/llm-config.js';
import { createAppRuntime, type AppRuntime } from '../app/runtime.js';
import { buildCatalog, type Dish, type Restaurant } from '../catalog.js';
import type { Database } from '../db.js';
import { seedDemoUsers } from '../demo-users.js';
import { WorkerOrderStreamManager } from './order-stream.js';

/** The single runtime a GenieHub Durable Object owns for its whole lifetime. */
export type WorkerRuntime = AppRuntime<WorkerOrderStreamManager>;

/**
 * Build and warm the Worker's runtime: shared services, the bundled catalog and
 * the demo users. The Durable Object keeps the returned runtime and reuses it
 * for every later request.
 */
export async function createWorkerRuntime(
  db: Database,
  resolveLlm: () => LlmConfig,
): Promise<WorkerRuntime> {
  const runtime = createAppRuntime<WorkerOrderStreamManager>({
    db,
    catalog: buildCatalog(
      restaurantsData as unknown as Restaurant[],
      dishesData as unknown as Dish[],
    ),
    resolveLlm,
    createOrderStream: (service, groups) => new WorkerOrderStreamManager(service, groups),
  });
  await runtime.service.init();
  await runtime.groups.init();
  await seedDemoUsers(runtime.service, runtime.db);
  return runtime;
}
