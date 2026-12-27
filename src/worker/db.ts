import { Pool } from '@neondatabase/serverless';
import type { Database, Queryable, QueryResult } from '../db.js';

/**
 * Create a Workers-compatible PostgreSQL database backed by Neon's serverless
 * WebSocket pool. Implements the same Database interface as src/db.ts.
 */
export function createNeonDatabase(connectionString: string): Database {
  const pool = new Pool({ connectionString });

  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<T>> {
      const res = await pool.query(sql, params ? [...params] : undefined);
      return { rows: res.rows as T[], rowCount: res.rowCount };
    },

    async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: Queryable = {
          async query<R = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ): Promise<QueryResult<R>> {
            const res = await client.query(sql, params ? [...params] : undefined);
            return { rows: res.rows as R[], rowCount: res.rowCount };
          },
        };
        const result = await work(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve the original failure when PostgreSQL has already rolled back.
        }
        throw error;
      } finally {
        client.release();
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}
