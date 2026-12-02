/**
 * packages/shared/src/truncate-client-ip.ts
 *
 * P15-65f-admin-reengagement-unsubscribe / S95 — Pure IP-truncation helper
 * for the /unsubscribe Server Action's redeemedIp persistence. First
 * IP-handling helper in the codebase per S95 recon (no prior precedent).
 *
 * Per S95 Q2 sign-off:
 *   - IPv4 → /16 truncation (e.g. "192.168.1.5" → "192.168.0.0/16")
 *   - IPv6 → /48 truncation (e.g. "2001:db8:abcd:1234::1" → "2001:db8:abcd::/48")
 *   - Comma-separated x-forwarded-for → the right-most entry that is not one
 *     of our own loopback proxy hops (see clientIpFromForwardedFor)
 *   - Malformed / empty / null → return null (the row's redeemed_ip column
 *     accepts NULL by design)
 *
 * Truncation is one-way (cannot recover original from the truncated form).
 * Geolocation forensic value retained (was the redeem from the user's
 * general area or from a spam-scanner farm in another country); user-
 * identification dropped.
 *
 * NO 'server-only' import — consumed by both apps/web Server Actions AND
 * potentially apps/worker (future direct IP-handling). Pure node-runtime
 * compatible.
 */

/**
 * Truncate a raw client IP header value to a forensically-useful prefix.
 *
 * Input: typically the value of `headers().get('x-forwarded-for')` in a
 * Next.js Server Action OR Route Handler context. Can be:
 *   - A single IPv4 (`"203.0.113.7"`)
 *   - A single IPv6 (`"2001:db8::1"`)
 *   - Comma-separated proxies (`"203.0.113.7, 10.0.0.1, 198.51.100.42"`)
 *   - null / undefined / empty string (when the header isn't set)
 *
 * Output: a truncated CIDR-style string (`"203.0.113.0/16"` /
 * `"2001:db8::/48"`) OR null when the input cannot be parsed.
 *
 * Which entry: see clientIpFromForwardedFor — the left-most entries are
 * whatever the client chose to send, so they are never trusted.
 *
 * Pure — no env / no Date / no DB / no I/O.
 */
export function truncateClientIp(rawHeaderValue: string | null | undefined): string | null {
  const ip = clientIpFromForwardedFor(rawHeaderValue);
  if (!ip) return null;

  // IPv6 has at least one colon; IPv4 has dots and no colons.
  if (ip.includes(':')) {
    return truncateIpv6(ip);
  }
  if (ip.includes('.')) {
    return truncateIpv4(ip);
  }
  return null;
}

/**
 * The client's address from an x-forwarded-for chain we can trust.
 *
 * Each proxy APPENDS the address it received the request from, so only the
 * right-hand end is written by our own infrastructure; anything to the left
 * of it is whatever the client put in its own X-Forwarded-For header. On
 * the production server every proxy hop (nginx → Varnish → Apache → Next)
 * runs on loopback, and nginx resolves Cloudflare's real-client header
 * before appending. So the client is the right-most entry that is not a
 * loopback address. A chain made only of loopback entries is a request
 * from the server itself; its last entry is returned.
 *
 * Exported for tests and for callers that need the untruncated value.
 */
export function clientIpFromForwardedFor(rawHeaderValue: string | null | undefined): string | null {
  if (!rawHeaderValue) return null;
  const hops = rawHeaderValue
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h !== '');
  if (hops.length === 0) return null;
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isLoopback(hops[i]!)) return hops[i]!;
  }
  return hops[hops.length - 1]!;
}

function isLoopback(ip: string): boolean {
  const v4 = ip.toLowerCase().startsWith('::ffff:') ? ip.slice(7) : ip;
  return v4.startsWith('127.') || ip === '::1';
}

/**
 * Truncate an IPv4 textual form to /16 (keep first two octets; zero the
 * rest). Returns null on malformed input.
 *
 * Examples:
 *   "203.0.113.7"  → "203.0.0.0/16"
 *   "10.0.0.1"     → "10.0.0.0/16"
 *   "999.0.0.0"    → null (octet out of range)
 *   "203.0.113"    → null (only 3 octets)
 */
function truncateIpv4(ip: string): string | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
  }
  return `${parts[0]}.${parts[1]}.0.0/16`;
}

/**
 * Truncate an IPv6 textual form to /48 (keep first three 16-bit groups;
 * zero the rest). Handles `::` shorthand by expanding to 8 groups first.
 *
 * Examples:
 *   "2001:db8:abcd:1234::1" → "2001:db8:abcd::/48"
 *   "2001:db8::1"           → "2001:db8:0::/48"
 *   "::1"                   → "0:0:0::/48"
 *   "fe80::"                → "fe80:0:0::/48"
 */
function truncateIpv6(ip: string): string | null {
  // Strip any zone identifier (RFC 4007 — e.g. "fe80::1%eth0").
  const cleaned = ip.split('%')[0] ?? '';
  if (!cleaned) return null;

  // Split on '::' to handle shorthand. Maximum one '::' in valid IPv6.
  const parts = cleaned.split('::');
  if (parts.length > 2) return null;

  let groups: string[];
  if (parts.length === 2) {
    // '::' shorthand — expand to 8 groups by zero-padding the middle.
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const fillCount = 8 - left.length - right.length;
    if (fillCount < 0) return null;
    groups = [...left, ...Array(fillCount).fill('0'), ...right];
  } else {
    // No '::' shorthand — must already be 8 groups.
    groups = (parts[0] ?? '').split(':');
  }

  if (groups.length !== 8) return null;

  for (const g of groups) {
    if (!/^[0-9a-fA-F]{0,4}$/.test(g)) return null;
  }

  // /48 = first 3 groups; zero out the rest.
  const first3 = groups.slice(0, 3).map((g) => g.toLowerCase() || '0');
  return `${first3.join(':')}::/48`;
}
