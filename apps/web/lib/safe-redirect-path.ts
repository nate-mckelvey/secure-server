/**
 * apps/web/lib/safe-redirect-path.ts
 *
 * Post-auth redirect targets (`callbackUrl`, `next`) arrive in the query
 * string, so a crafted link can point them anywhere. Only a same-origin
 * path survives; everything else — absolute URLs, protocol-relative
 * `//host`, backslash or tab tricks that browsers normalise into
 * `//host` — falls back. Pure so client and edge code can use it too.
 */

const PROBE_ORIGIN = 'http://portal.invalid';

export function safeRedirectPath(next: unknown, fallback = '/'): string {
  if (typeof next !== 'string' || !next.startsWith('/')) return fallback;
  try {
    const url = new URL(next, PROBE_ORIGIN);
    if (url.origin !== PROBE_ORIGIN) return fallback;
    return url.pathname + url.search;
  } catch {
    return fallback;
  }
}
