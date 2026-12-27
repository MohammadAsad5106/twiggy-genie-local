import type { NextFunction, Request, Response } from 'express';
import { classifyError, isPlainObject } from '../errors.js';

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function parseRequestHost(hostHeader: string): { hostname: string; host: string; port: string } | null {
  const trimmed = hostHeader.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (!parsed.hostname) return null;
    return { hostname: parsed.hostname.toLowerCase(), host: parsed.host.toLowerCase(), port: parsed.port };
  } catch {
    return null;
  }
}

export function parseLoopbackHost(hostHeader: string): { hostname: string; host: string; port: string } | null {
  const parsed = parseRequestHost(hostHeader);
  if (!parsed || !LOCAL_HOSTNAMES.has(parsed.hostname)) return null;
  return parsed;
}

/** Normalise one allowed origin: trimmed, lower-cased and without a trailing slash. */
export function normalizeAllowedOrigin(origin: string): string {
  return origin.trim().toLowerCase().replace(/\/+$/, '');
}

/** Normalise a list of allowed origins, dropping entries that end up empty. */
export function normalizeAllowedOrigins(origins: readonly string[]): Set<string> {
  return new Set(origins.map(normalizeAllowedOrigin).filter(Boolean));
}

export function parseAllowedOrigins(raw?: string): Set<string> {
  if (!raw) return new Set();
  return normalizeAllowedOrigins(raw.split(','));
}

function parseOrigin(originHeader: string): URL | null {
  try {
    return new URL(originHeader);
  } catch {
    return null;
  }
}

/** Browser origins are http(s) pages; anything else can never be an allowed caller. */
function isHttpOrigin(origin: URL): boolean {
  return origin.protocol === 'http:' || origin.protocol === 'https:';
}

/** True when the caller pinned a positive port to compare against. */
function hasPinnedPort(expectedPort?: number): boolean {
  return expectedPort !== undefined && expectedPort > 0;
}

/** True when this origin uses exactly the pinned listening port. */
function isPinnedPortOrigin(origin: URL, expectedPort?: number): boolean {
  if (!hasPinnedPort(expectedPort)) return false;
  return origin.port === String(expectedPort);
}

/** True when the request host and the browser origin are both loopback names. */
function isLoopbackPair(parsedHost: { hostname: string }, origin: URL): boolean {
  return (
    LOCAL_HOSTNAMES.has(parsedHost.hostname) &&
    LOCAL_HOSTNAMES.has(origin.hostname.toLowerCase())
  );
}

function isListedOrigin(origin: URL, allowedOrigins?: ReadonlySet<string>): boolean {
  if (!allowedOrigins) return false;
  return allowedOrigins.has('*') || allowedOrigins.has(origin.origin.toLowerCase());
}

function isSameHostOrigin(parsedHost: { host: string }, origin: URL): boolean {
  return origin.host.toLowerCase() === parsedHost.host;
}

export function isAllowedLocalOrigin(hostHeader: string, originHeader: string | undefined, expectedPort?: number): boolean {
  const parsedHost = parseLoopbackHost(hostHeader);
  if (!parsedHost) return false;
  if (!originHeader) return true;
  const origin = parseOrigin(originHeader);
  if (!origin || !LOCAL_HOSTNAMES.has(origin.hostname)) return false;
  if (hasPinnedPort(expectedPort)) return isPinnedPortOrigin(origin, expectedPort);
  return isSameHostOrigin(parsedHost, origin);
}

export type OriginCheckOptions = {
  allowedOrigins?: ReadonlySet<string>;
  localOnly?: boolean;
  expectedPort?: number;
};

export function isAllowedOrigin(
  hostHeader: string,
  originHeader: string | undefined,
  options?: OriginCheckOptions,
): boolean {
  if (options?.localOnly) {
    return isAllowedLocalOrigin(hostHeader, originHeader, options.expectedPort);
  }
  const parsedHost = parseRequestHost(hostHeader);
  if (!parsedHost) return false;
  if (!originHeader) return true;
  const origin = parseOrigin(originHeader);
  if (!origin || !isHttpOrigin(origin)) return false;
  if (isListedOrigin(origin, options?.allowedOrigins)) return true;
  if (isLoopbackPair(parsedHost, origin) && hasPinnedPort(options?.expectedPort)) {
    return isPinnedPortOrigin(origin, options?.expectedPort);
  }
  return isSameHostOrigin(parsedHost, origin);
}

export function sanitizeClientError(error: unknown, context: string): { status: number; message: string } {
  const { status, message, detail } = classifyError(error);
  if (detail !== null) process.stderr.write(`[${context}] Unexpected error: ${detail}\n`);
  return { status, message };
}

export function sendRouteError(res: Response, error: unknown, context = 'server'): void {
  if (res.headersSent) return;
  const { status, message } = sanitizeClientError(error, context);
  res.status(status).json({ error: message });
}

export function jsonBodyErrorMiddleware(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (isPlainObject(error) && typeof error.status === 'number') {
    const status = error.status === 413 ? 413 : 400;
    const message = status === 413 ? 'Request payload is too large' : 'Invalid JSON request body';
    res.status(status).json({ error: message });
    return;
  }
  sendRouteError(res, error, 'http');
}
