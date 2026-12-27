import { Pool } from '@neondatabase/serverless';
import { createDatabaseFromPool, type Database } from '../db.js';

/**
 * Create a Workers-compatible PostgreSQL database backed by Neon's serverless
 * WebSocket pool. Implements the same Database interface as src/db.ts; the
 * query mapping and transaction skeleton are shared via createDatabaseFromPool.
 */
export function createNeonDatabase(connectionString: string): Database {
  return createDatabaseFromPool(new Pool({ connectionString }));
}
