import {
  runTransaction,
  type Database,
  type Queryable,
  type QueryResult,
} from '../../src/db.js';

/**
 * Test-only in-memory `Database` backed by PGlite. PGlite is a devDependency, so
 * this adapter lives outside `src/` and shipped code never imports it; tests and
 * eval/run.ts pass the result as the `db` option instead of a `databaseUrl`.
 */

type PGliteLike = {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  close(): Promise<void>;
};

/** Mutable state a single in-memory database keeps between queries. */
type MemoryDatabaseState = {
  instancePromise: Promise<PGliteLike> | null;
  txQueue: Promise<void>;
};

async function loadPglite(): Promise<PGliteLike> {
  const { PGlite } = await import('@electric-sql/pglite');
  return new PGlite() as unknown as PGliteLike;
}

function getInstance(state: MemoryDatabaseState): Promise<PGliteLike> {
  state.instancePromise ??= loadPglite();
  return state.instancePromise;
}

/** Serialise every query and transaction so concurrent tests share one PGlite session. */
async function runSerialized<T>(
  state: MemoryDatabaseState,
  work: (pg: PGliteLike) => Promise<T>,
): Promise<T> {
  const previous = state.txQueue;
  let release!: () => void;
  state.txQueue = new Promise<void>(resolve => {
    release = resolve;
  });
  await previous;
  try {
    return await work(await getInstance(state));
  } finally {
    release();
  }
}

function queryableFor(pg: PGliteLike): Queryable {
  return {
    async query<T = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<QueryResult<T>> {
      const res = await pg.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
}

export function createMemoryDatabase(): Database {
  const state: MemoryDatabaseState = { instancePromise: null, txQueue: Promise.resolve() };
  return {
    query<T = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<QueryResult<T>> {
      return runSerialized(state, pg => queryableFor(pg).query<T>(sql, params));
    },

    transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T> {
      return runSerialized(state, pg => runTransaction(queryableFor(pg), work));
    },

    async close(): Promise<void> {
      const pending = state.instancePromise;
      if (!pending) return;
      const pg = await pending;
      await pg.close();
    },
  };
}
