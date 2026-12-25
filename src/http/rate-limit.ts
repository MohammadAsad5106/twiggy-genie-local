import type { RequestHandler } from 'express';

type WindowBucket = { timestamps: number[] };

export type RateLimitOptions = {
  windowMs: number;
  max: number;
  keyFn?: (req: Parameters<RequestHandler>[0]) => string;
  message?: string;
};

/**
 * Lightweight in-memory sliding-window rate limiter middleware.
 */
export function createRateLimiter(options: RateLimitOptions): RequestHandler {
  const buckets = new Map<string, WindowBucket>();
  const message = options.message ?? 'Too many requests. Please try again shortly.';

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, bucket] of buckets) {
      const kept = bucket.timestamps.filter(ts => ts > cutoff);
      if (kept.length === 0) buckets.delete(key);
      else bucket.timestamps = kept;
    }
  }, Math.max(30_000, options.windowMs));
  cleanup.unref();

  return (req, res, next) => {
    const key = options.keyFn ? options.keyFn(req) : req.ip || 'unknown';
    const now = Date.now();
    const cutoff = now - options.windowMs;
    const bucket = buckets.get(key) ?? { timestamps: [] };
    bucket.timestamps = bucket.timestamps.filter(ts => ts > cutoff);
    if (bucket.timestamps.length >= options.max) {
      const retryAfterSec = Math.max(1, Math.ceil((bucket.timestamps[0] + options.windowMs - now) / 1_000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: message });
      return;
    }
    bucket.timestamps.push(now);
    buckets.set(key, bucket);
    next();
  };
}
