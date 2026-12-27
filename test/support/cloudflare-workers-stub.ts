/**
 * Stand-in for the Workers-only `cloudflare:workers` module so Node tests can
 * import `src/worker/index.ts`. It mirrors the single export the entry point
 * uses: a base class that stores the Durable Object context and environment.
 */

export type DurableObjectStateLike = {
  waitUntil(promise: Promise<unknown>): void;
};

export class DurableObject<Env = unknown> {
  constructor(
    readonly ctx: DurableObjectStateLike,
    readonly env: Env,
  ) {}
}
