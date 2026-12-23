import pg from 'pg';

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

function resolveSslConfig(connectionString: string): boolean | { rejectUnauthorized: false } {
  const envSslMode = process.env.PGSSLMODE?.trim().toLowerCase();
  if (envSslMode === 'disable') return false;
  if (envSslMode && envSslMode !== 'prefer') return { rejectUnauthorized: false };
  try {
    const parsed = new URL(connectionString);
    const sslmode = parsed.searchParams.get('sslmode')?.toLowerCase();
    if (sslmode === 'disable') return false;
    if (sslmode && sslmode !== 'prefer') return { rejectUnauthorized: false };
    const host = parsed.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return false;
    return { rejectUnauthorized: false };
  } catch {
    return false;
  }
}

export function createPostgresDatabase(connectionString: string): Database {
  const pool = new pg.Pool({
    connectionString,
    ssl: resolveSslConfig(connectionString),
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  return {
    async query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<T>> {
      const res = await pool.query(sql, params ? [...params] : undefined);
      return { rows: res.rows as T[], rowCount: res.rowCount };
    },

    async transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: Queryable = {
          async query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<R>> {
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

type PGliteLike = {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  close(): Promise<void>;
};

export function createMemoryDatabase(): Database {
  let instancePromise: Promise<PGliteLike> | null = null;
  let txQueue: Promise<void> = Promise.resolve();

  const getInstance = (): Promise<PGliteLike> => {
    if (!instancePromise) {
      instancePromise = import('@electric-sql/pglite').then(({ PGlite }) => new PGlite() as unknown as PGliteLike);
    }
    return instancePromise;
  };

  const runSerialized = async <T>(work: (pg: PGliteLike) => Promise<T>): Promise<T> => {
    const previous = txQueue;
    let release!: () => void;
    txQueue = new Promise<void>(resolve => {
      release = resolve;
    });
    await previous;
    try {
      const pg = await getInstance();
      return await work(pg);
    } finally {
      release();
    }
  };

  const execQuery = async <T = Record<string, unknown>>(
    pg: PGliteLike,
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<T>> => {
    const res = await pg.query<T>(sql, params ? [...params] : undefined);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  };

  return {
    query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<T>> {
      return runSerialized(pg => execQuery<T>(pg, sql, params));
    },

    transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
      return runSerialized(async pg => {
        await pg.query('BEGIN');
        const tx: Queryable = {
          query: <R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) =>
            execQuery<R>(pg, sql, params),
        };
        try {
          const result = await work(tx);
          await pg.query('COMMIT');
          return result;
        } catch (error) {
          try {
            await pg.query('ROLLBACK');
          } catch {
            // Preserve the original failure when PostgreSQL has already rolled back.
          }
          throw error;
        }
      });
    },

    async close(): Promise<void> {
      if (!instancePromise) return;
      const pg = await instancePromise;
      await pg.close();
    },
  };
}

export function createDatabase(connectionString?: string): Database {
  const target = connectionString ?? process.env.DATABASE_URL?.trim();
  if (!target) {
    throw new Error('DATABASE_URL is required (set a PostgreSQL connection string, e.g. from Neon or Render).');
  }
  if (target === ':memory:') {
    return createMemoryDatabase();
  }
  return createPostgresDatabase(target);
}

export function runInTransaction<T>(db: Database, work: (tx: Queryable) => Promise<T>): Promise<T> {
  return db.transaction(work);
}
