import type { ApiRequest } from '../app/routes.js';
import { classifyError, HttpError, isPlainObject } from '../errors.js';
import { logWorkerError } from './log.js';

const BYTES_PER_KILOBYTE = 1_024;
const MAX_JSON_BODY_BYTES = 100 * BYTES_PER_KILOBYTE;

/** Response headers as the Worker builds them; plain object so they spread into `Response`. */
export type ResponseHeaders = Record<string, string>;

const NO_HEADERS: ResponseHeaders = {};

export type VoicePath = '/api/voice/realtime' | '/api/voice/tts';

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: ResponseHeaders = NO_HEADERS,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders,
    },
  });
}

export function errorResponse(
  error: unknown,
  context: string,
  extraHeaders: ResponseHeaders = NO_HEADERS,
): Response {
  logWorkerError(context, error);
  const { status, message } = classifyError(error);
  return jsonResponse({ error: message }, status, extraHeaders);
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  const contentLength = request.headers.get('content-length');
  if (contentLength && Number(contentLength) > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, 'Request payload is too large');
  }
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_JSON_BODY_BYTES) {
    throw new HttpError(413, 'Request payload is too large');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Invalid JSON request body');
  }
  if (!isPlainObject(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed;
}

export function corsHeadersFor(origin: string | null): ResponseHeaders {
  if (!origin) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Chat-Id, Mcp-Session-Id',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  };
}

export function voiceUpgradePath(request: Request, pathname: string): VoicePath | null {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return null;
  if (pathname === '/api/voice/realtime' || pathname === '/api/voice/tts') return pathname;
  return null;
}

export function toApiRequest(request: Request, method: string, url: URL): ApiRequest {
  return {
    method,
    pathname: url.pathname,
    search: url.searchParams,
    header: name => request.headers.get(name),
    readBody: () => readJsonObject(request),
  };
}
