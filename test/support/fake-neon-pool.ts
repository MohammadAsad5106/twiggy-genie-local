/**
 * Stand-in for `@neondatabase/serverless` so tests can exercise
 * `src/worker/db.ts` without opening a WebSocket to a real Neon endpoint.
 * Instances record the configuration and SQL they were given.
 */

type QueryResult = { rows: unknown[]; rowCount: number | null };

const ROWS: unknown[] = [{ id: 1, label: 'kept' }];

export class Pool {
  static instances: Pool[] = [];
  readonly log: string[] = [];
  released = 0;

  constructor(readonly config: { connectionString?: string }) {
    Pool.instances.push(this);
  }

  async query(sql: string): Promise<QueryResult> {
    this.log.push(sql);
    return { rows: ROWS, rowCount: ROWS.length };
  }

  async connect(): Promise<{ query(sql: string): Promise<QueryResult>; release(): void }> {
    return {
      query: async (sql: string) => {
        this.log.push(sql);
        return { rows: ROWS, rowCount: ROWS.length };
      },
      release: () => {
        this.released += 1;
      },
    };
  }

  async end(): Promise<void> {
    this.log.push('END');
  }
}
