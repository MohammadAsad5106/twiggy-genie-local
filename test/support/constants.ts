/**
 * Named constants for addresses that would otherwise be repeated as literals
 * across the test suite. Every in-process server binds to loopback and picks an
 * ephemeral port, so only the host and the Worker's synthetic origin are fixed.
 */

/** Loopback host every in-process HTTP/WebSocket test server binds to. */
export const LOOPBACK_HOST = '127.0.0.1';

/** Origin used for the Worker's request objects; the route table only reads path and query. */
export const WORKER_ORIGIN = 'http://worker.test';

/** Host of a second, foreign site used by CORS/host-guard tests. */
export const FOREIGN_HOST = 'evil.example';

/** Origin of a second, foreign site used by CORS/host-guard tests. */
export const FOREIGN_ORIGIN = `https://${FOREIGN_HOST}`;

/** Public deployment host used by host-guard tests. */
export const PUBLIC_HOST = 'twiggy-genie.onrender.com';

/** Origin that matches {@link PUBLIC_HOST}. */
export const PUBLIC_ORIGIN = `https://${PUBLIC_HOST}`;

/** HTTP base URL for a server listening on the loopback host. */
export function loopbackHttpUrl(port: number | string): string {
  return `http://${LOOPBACK_HOST}:${port}`;
}

/** WebSocket base URL for a server listening on the loopback host. */
export function loopbackWsUrl(port: number | string): string {
  return `ws://${LOOPBACK_HOST}:${port}`;
}
