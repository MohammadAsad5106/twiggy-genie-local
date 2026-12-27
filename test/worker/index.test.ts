import test from 'node:test';
import assert from 'node:assert/strict';
import type { Database } from '../../src/db.js';
import { FOREIGN_ORIGIN, PUBLIC_ORIGIN } from '../support/constants.js';
import { createMemoryDatabase } from '../support/memory-db.js';
import { stubModule } from '../support/module-stub.js';

/** The Worker entry imports `cloudflare:workers`, which only exists on Workers. */
const CLOUDFLARE_MODULE = 'cloudflare:workers';
stubModule(CLOUDFLARE_MODULE, new URL('../support/cloudflare-workers-stub.ts', import.meta.url).href);

/**
 * Imported through a computed specifier on purpose: the Node project does not
 * compile `src/worker/index.ts` (that is `npm run worker:check`'s job), while the
 * module still runs here against the stub context installed above.
 */
const ENTRY_URL = new URL(['..', '..', 'src', 'worker', 'index.js'].join('/'), import.meta.url).href;

type DurableObjectContext = {
  waitUntil(promise: Promise<unknown>): void;
};

type HubEnv = {
  ALLOWED_ORIGINS?: string;
  DATABASE_URL?: string;
};

const NO_ENV: HubEnv = {};
const NO_REQUEST_INIT: RequestInit = {};

type GenieHubInstance = {
  fetch(request: Request): Promise<Response>;
  createDatabase(env: HubEnv): Database;
};

type WorkerEntry = {
  GenieHub: new (ctx: DurableObjectContext, env: HubEnv) => GenieHubInstance;
  default: {
    fetch(
      request: Request,
      env: HubEnv & {
        ASSETS: { fetch(request: Request): Promise<Response> };
        GENIE_HUB: {
          idFromName(name: string): string;
          get(id: string): { fetch(request: Request): Promise<Response> };
        };
      },
    ): Promise<Response>;
  };
};

let workerEntry: Promise<WorkerEntry> | null = null;

function loadWorkerEntry(): Promise<WorkerEntry> {
  workerEntry ??= import(ENTRY_URL) as Promise<WorkerEntry>;
  return workerEntry;
}

/** The Durable Object with the database factory pointed at PGlite. */
async function startHub(env: HubEnv = NO_ENV) {
  const { GenieHub } = await loadWorkerEntry();
  const db = createMemoryDatabase();
  const waitUntil: Promise<unknown>[] = [];
  class TestHub extends GenieHub {
    override createDatabase(): Database {
      return db;
    }
  }
  const hub = new TestHub({ waitUntil: promise => waitUntil.push(promise) }, env);
  return { hub, db, waitUntil };
}

function publicRequest(path: string, init: RequestInit = NO_REQUEST_INIT): Request {
  return new Request(`${PUBLIC_ORIGIN}${path}`, init);
}

test('worker entry rejects an invalid host and an unapproved origin', async () => {
  const { hub, db } = await startHub();
  try {
    const badHost = await hub.fetch(
      new Request(`${PUBLIC_ORIGIN}/api/health`, { headers: { host: 'bad host' } }),
    );
    assert.equal(badHost.status, 403);
    assert.equal(await badHost.text(), 'Invalid host');

    const badOrigin = await hub.fetch(publicRequest('/api/health', { headers: { origin: FOREIGN_ORIGIN } }));
    assert.equal(badOrigin.status, 403);
    assert.equal(await badOrigin.text(), 'Invalid origin');
  } finally {
    await db.close();
  }
});

test('worker entry answers CORS preflight requests with 204', async () => {
  const { hub, db } = await startHub();
  try {
    const response = await hub.fetch(
      publicRequest('/api/health', { method: 'OPTIONS', headers: { origin: PUBLIC_ORIGIN } }),
    );
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('access-control-allow-origin'), PUBLIC_ORIGIN);
    assert.match(response.headers.get('access-control-allow-methods') ?? '', /POST/);
  } finally {
    await db.close();
  }
});

test('worker entry refuses a voice upgrade without an approved origin', async () => {
  const { hub, db } = await startHub();
  try {
    const response = await hub.fetch(
      publicRequest('/api/voice/realtime', { headers: { upgrade: 'websocket' } }),
    );
    assert.equal(response.status, 403);
    assert.equal(await response.text(), 'Invalid origin');
  } finally {
    await db.close();
  }
});

test('worker entry serves /api/health from the injected database', async () => {
  const { hub, db } = await startHub();
  try {
    const health = await hub.fetch(publicRequest('/api/health'));
    assert.equal(health.status, 200);
    const body = (await health.json()) as {
      ok: boolean;
      database: string;
      provider: string;
      model_configured: boolean;
    };
    assert.equal(body.ok, true);
    assert.equal(body.database, 'postgres');
    assert.equal(body.provider, 'nebius');
    assert.equal(typeof body.model_configured, 'boolean');

    // The runtime is initialised once and reused by later requests.
    const anonymous = await hub.fetch(publicRequest('/api/profile'));
    assert.equal(anonymous.status, 401);
    assert.deepEqual(await anonymous.json(), { error: 'Authentication required' });
  } finally {
    await db.close();
  }
});

test('worker entry fails loudly when DATABASE_URL is not configured', async () => {
  const { GenieHub } = await loadWorkerEntry();
  const hub = new GenieHub({ waitUntil: () => {} }, {});
  const response = await hub.fetch(publicRequest('/api/health'));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), {
    error: 'DATABASE_URL secret is not configured in Cloudflare Workers',
  });
});

test('worker default export routes api and mcp traffic to the hub and assets elsewhere', async () => {
  const { default: worker } = await loadWorkerEntry();
  const routed: string[] = [];
  const env = {
    ASSETS: {
      async fetch(request: Request): Promise<Response> {
        routed.push(`assets:${new URL(request.url).pathname}`);
        return new Response('asset', { status: 200 });
      },
    },
    GENIE_HUB: {
      idFromName(name: string): string {
        return `id:${name}`;
      },
      get(id: string) {
        return {
          async fetch(request: Request): Promise<Response> {
            routed.push(`hub:${id}:${new URL(request.url).pathname}`);
            return Response.json({ id, path: new URL(request.url).pathname });
          },
        };
      },
    },
  };

  const api = await worker.fetch(new Request(`${PUBLIC_ORIGIN}/api/health`), env);
  assert.deepEqual(await api.json(), { id: 'id:global', path: '/api/health' });

  const mcp = await worker.fetch(new Request(`${PUBLIC_ORIGIN}/mcp`), env);
  assert.deepEqual(await mcp.json(), { id: 'id:global', path: '/mcp' });

  const asset = await worker.fetch(new Request(`${PUBLIC_ORIGIN}/index.html`), env);
  assert.equal(await asset.text(), 'asset');

  assert.deepEqual(routed, ['hub:id:global:/api/health', 'hub:id:global:/mcp', 'assets:/index.html']);
});
