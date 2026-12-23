import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import { formatZodError, HttpError, isPlainObject } from './errors.js';

export { formatZodError, HttpError, isPlainObject } from './errors.js';

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

export function parseLoopbackHost(hostHeader: string): { hostname: string; host: string; port: string } | null {
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (!LOCAL_HOSTNAMES.has(parsed.hostname)) return null;
    return { hostname: parsed.hostname, host: parsed.host, port: parsed.port };
  } catch {
    return null;
  }
}

export function isAllowedLocalOrigin(hostHeader: string, originHeader: string | undefined, expectedPort?: number): boolean {
  const parsedHost = parseLoopbackHost(hostHeader);
  if (!parsedHost) return false;
  if (!originHeader) return true;
  try {
    const origin = new URL(originHeader);
    if (!LOCAL_HOSTNAMES.has(origin.hostname)) return false;
    if (expectedPort !== undefined && expectedPort > 0) {
      return origin.port === String(expectedPort);
    }
    return origin.host === parsedHost.host;
  } catch {
    return false;
  }
}

export class OrderLockCoordinator {
  private readonly activeUsers = new Set<string>();
  private readonly activeGroups = new Set<string>();

  isBusy(uid: string, ...groupOwners: Array<string | null | undefined>): boolean {
    if (this.activeUsers.has(uid) || this.activeGroups.has(uid)) return true;
    for (const owner of groupOwners) {
      if (owner && (this.activeGroups.has(owner) || this.activeUsers.has(owner))) {
        return true;
      }
    }
    return false;
  }

  assertIdle(uid: string, ...groupOwners: Array<string | null | undefined>): void {
    if (this.isBusy(uid, ...groupOwners)) {
      throw new HttpError(409, 'A response is already in progress for this order');
    }
  }

  async withLock<T>(uid: string, groupOwner: string | null, work: () => Promise<T>): Promise<T> {
    this.assertIdle(uid, groupOwner);
    this.activeUsers.add(uid);
    if (groupOwner) this.activeGroups.add(groupOwner);
    try {
      return await work();
    } finally {
      this.activeUsers.delete(uid);
      if (groupOwner) this.activeGroups.delete(groupOwner);
    }
  }
}

export function sanitizeClientError(error: unknown, context: string): { status: number; message: string } {
  if (error instanceof HttpError) {
    return { status: error.status, message: error.message };
  }
  if (error instanceof z.ZodError) {
    return { status: 400, message: formatZodError(error) };
  }
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`[${context}] Unexpected error: ${detail}\n`);
  return { status: 500, message: 'Internal server error' };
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
