import assert from 'node:assert/strict';
import type { AgentRunner } from '../../src/agent/conversation.js';
import { handleApiRequest, type ApiRequest, type ApiOutcome } from '../../src/app/routes.js';
import { createAppRuntime, type AppRuntime } from '../../src/app/runtime.js';
import type { Profile } from '../../src/catalog.js';
import { loadDefaultCatalog } from '../../src/catalog-node.js';
import { HttpError } from '../../src/errors.js';
import { WorkerOrderStreamManager } from '../../src/worker/order-stream.js';
import { WORKER_ORIGIN } from '../support/constants.js';
import { createMemoryDatabase } from '../support/memory-db.js';

/**
 * These helpers drive the Worker's runtime-neutral route table (src/app/routes.ts)
 * with a PGlite-backed Database, exactly as GenieHub.fetch does, so the Worker
 * request path is covered without importing `cloudflare:workers`.
 */

export const PROFILE: Profile = { city: 'Bengaluru', diet: 'veg', allergens: [] };
export const PASSWORD = 'password123';

export type WorkerHarness = {
  runtime: AppRuntime<WorkerOrderStreamManager>;
  close: () => Promise<void>;
};

export type WorkerHarnessOptions = { runAgent?: AgentRunner };

const NO_HARNESS_OPTIONS: WorkerHarnessOptions = {};

export async function startWorkerHarness(options: WorkerHarnessOptions = NO_HARNESS_OPTIONS): Promise<WorkerHarness> {
  const db = createMemoryDatabase();
  const runtime = createAppRuntime<WorkerOrderStreamManager>({
    db,
    catalog: loadDefaultCatalog(),
    runAgent: options.runAgent,
    createOrderStream: (service, groups) => new WorkerOrderStreamManager(service, groups),
  });
  await runtime.service.init();
  await runtime.groups.init();
  return {
    runtime,
    close: async () => {
      runtime.orderStream.close();
      runtime.sessions.close();
      await db.close();
    },
  };
}

export type RequestSpec = {
  method?: string;
  path: string;
  token?: string;
  body?: unknown;
  /** Raw text body; pass '' for a genuinely empty body. */
  rawBody?: string;
  chatId?: string;
  /** Emulates the Worker never reading a body, so a read is a test failure. */
  forbidBody?: boolean;
};

export type CallResult = {
  status: number;
  body: unknown;
  reads: number;
  kind: ApiOutcome['type'];
  outcome: ApiOutcome;
};

/** Map the fixture headers onto the neutral request header accessor. */
function requestHeaders(spec: RequestSpec): Map<string, string> {
  const headers = new Map<string, string>();
  if (spec.token) headers.set('authorization', `Bearer ${spec.token}`);
  if (spec.chatId) headers.set('x-chat-id', spec.chatId);
  return headers;
}

/** Parse one raw body exactly as the Worker's JSON reader does. */
function parseRequestBody(spec: RequestSpec, raw: string): Record<string, unknown> {
  if (spec.forbidBody) throw new Error('request body must not be read');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/** Build the neutral request the Worker route table consumes, counting body reads. */
function buildApiRequest(spec: RequestSpec): { request: ApiRequest; reads: () => number } {
  const url = new URL(`${WORKER_ORIGIN}${spec.path}`);
  const headers = requestHeaders(spec);
  const raw = spec.rawBody !== undefined ? spec.rawBody : JSON.stringify(spec.body ?? {});
  let reads = 0;

  const request: ApiRequest = {
    method: spec.method ?? 'GET',
    pathname: url.pathname,
    search: url.searchParams,
    header: name => headers.get(name.toLowerCase()) ?? null,
    readBody: async () => {
      reads += 1;
      return parseRequestBody(spec, raw);
    },
  };
  return { request, reads: () => reads };
}

/** Project one route-table outcome onto the fixture view the tests assert on. */
function toCallResult(outcome: ApiOutcome, reads: number): CallResult {
  if (outcome.type !== 'json') {
    return { status: 200, body: null, reads, kind: outcome.type, outcome };
  }
  return {
    status: outcome.status,
    body: outcome.body === undefined ? null : outcome.body,
    reads,
    kind: 'json',
    outcome,
  };
}

export async function callWorker(
  harness: WorkerHarness,
  spec: RequestSpec,
): Promise<CallResult> {
  const { request, reads } = buildApiRequest(spec);
  const outcome = await handleApiRequest(harness.runtime, request, { logUnexpected: () => {} });
  return toCallResult(outcome, reads());
}

export async function registerWorkerUser(harness: WorkerHarness, email: string): Promise<string> {
  const res = await callWorker(harness, {
    method: 'POST',
    path: '/api/register',
    body: { email, password: PASSWORD, profile: PROFILE },
  });
  assert.equal(res.status, 200);
  return (res.body as { token: string }).token;
}
