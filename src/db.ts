export type QueryResult<T = Record<string, unknown>> = {
  rows: T[];
  rowCount: number | null;
};

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<T>>;
}

export interface Database extends Queryable {
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Minimal result shape returned by node-postgres and Neon serverless pools. */
type DriverResult = { rows: unknown[]; rowCount: number | null };

export interface PoolClientLike {
  query(sql: string, params?: unknown[]): Promise<DriverResult>;
  release(): void;
}

export interface PoolLike {
  query(sql: string, params?: unknown[]): Promise<DriverResult>;
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
}

type DriverQueryable = Pick<PoolLike, 'query'>;

function toQueryable(source: DriverQueryable): Queryable {
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<T>> {
      const res = await source.query(sql, params ? [...params] : undefined);
      return { rows: res.rows as T[], rowCount: res.rowCount };
    },
  };
}

/**
 * Run `work` inside BEGIN/COMMIT on an already-bound queryable and roll back on
 * failure, preserving the original error when the database has already aborted
 * the transaction. Shared by every driver adapter, including the test-only
 * PGlite adapter in test/support/memory-db.ts.
 */
export async function runTransaction<T>(tx: Queryable, work: (tx: Queryable) => Promise<T>): Promise<T> {
  await tx.query('BEGIN');
  try {
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await tx.query('ROLLBACK');
    } catch {
      // Preserve the original failure when PostgreSQL has already rolled back.
    }
    throw error;
  }
}

/**
 * Build a `Database` from any pooled client. Adapters (node-postgres in
 * src/db-postgres.ts, Neon in src/worker/db.ts) only construct their own pool;
 * query mapping and the transaction/release skeleton live here.
 */
export function createDatabaseFromPool(pool: PoolLike): Database {
  const queryable = toQueryable(pool);
  return {
    query: queryable.query,

    async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        return await runTransaction(toQueryable(client), work);
      } finally {
        client.release();
      }
    },

    async close(): Promise<void> {
      await pool.end();
    },
  };
}

