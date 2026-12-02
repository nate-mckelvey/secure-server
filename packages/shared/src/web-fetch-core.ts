/**
 * packages/shared/src/web-fetch-core.ts
 *
 * S42 / Path AB — pure core for the agent-callable web-fetch tool.
 * RELOCATED verbatim from apps/web/lib/agent-tools/ at S258 (Path PE-5) so
 * the worker docs pipeline fetches a migrated client's live site through
 * the SAME governed path (old path re-exports; S257 relocation precedent).
 *
 * No `server-only` import on purpose: vitest needs to import this module
 * to test the SSRF guard and HTML→text extractor without DB or network.
 * The DB-bound rate-limit + audit-log writers live in
 * `@client/db` web-fetch-guards.ts (runWebFetchWithGuards).
 *
 * Design constraints (locked S42):
 *   - Open HTTPS allowlist with strict SSRF guards (no IP literals, no
 *     .local / .localhost / .internal, DNS resolution must yield only
 *     public IPs, no non-443 ports, https only).
 *   - 200 KB cap on extracted text (truncate with marker if exceeded).
 *   - Follow up to 3 redirects, cross-origin allowed, SSRF re-checked
 *     on every hop.
 *   - 10 second total deadline, single attempt, no retry.
 *   - Plain-text extraction (paragraph-preserving), no raw HTML / markdown.
 *
 * SSRF threat model:
 *   The prospect-facing onboarding-strategist (agent 231) is a Haiku 4.5
 *   LLM that fetches URLs the prospect mentions or that the agent decides
 *   are relevant. The agent could be talked into fetching internal IPs by
 *   a malicious prospect; the SSRF guard is the only thing standing
 *   between that and an outbound to e.g. a Cloudways internal service.
 *   There is no DNS TOCTOU window: the default fetch (ssrfPinnedFetch)
 *   connects through ssrfGuardedLookup, which re-resolves at connect time
 *   and refuses the connection if ANY address the name resolves to is
 *   non-public. So a rebinding answer, a multi-address name with one
 *   private record, or a redirect to an internal host all fail closed.
 */

import { type LookupAddress, lookup as dnsLookupCallback } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';

const dnsLookup = promisify(dnsLookupCallback);

// ---------------------------------------------------------------------------
// Constants

export const WEB_FETCH_MAX_URL_LENGTH = 2048;
export const WEB_FETCH_MAX_REDIRECTS = 3;
export const WEB_FETCH_RESPONSE_CAP_CHARS = 200_000;
export const WEB_FETCH_TOTAL_DEADLINE_MS = 10_000;

// Identifies the portal's agent fetch to target-site operators.
export const WEB_FETCH_USER_AGENT = 'ClientPortalAgent/1.0';

// Hostname suffixes that ALWAYS resolve to local/internal scope — block at
// URL-parse time before DNS lookup runs.
const FORBIDDEN_HOSTNAME_SUFFIXES = [
  'localhost',
  '.localhost',
  '.local',
  '.internal',
  '.corp',
  '.intra',
  '.lan',
  '.home',
  '.private',
];

// ---------------------------------------------------------------------------
// Types

export type WebFetchSsrfReason =
  | 'invalid_url'
  | 'url_too_long'
  | 'non_https_scheme'
  | 'non_default_port'
  | 'forbidden_hostname'
  | 'ip_literal_hostname'
  | 'private_ip_resolved'
  | 'dns_lookup_failed';

export type WebFetchSsrfCheckResult =
  | { ok: true; resolvedIp: string; resolvedFamily: 4 | 6 }
  | { ok: false; reason: WebFetchSsrfReason; detail: string };

// Includes the two statuses ('disabled', 'rate_limited') that only the
// server-only wrapper (web-fetch.ts) can produce. Listing them here keeps
// the `status` field on `WebFetchOutcome` and `WebFetchResponseBody`
// type-equivalent so the route can return either shape uniformly.
export type WebFetchTerminal =
  | 'success'
  | 'http_error'
  | 'ssrf_blocked'
  | 'redirect_limit'
  | 'size_limit'
  | 'timeout'
  | 'fetch_error'
  | 'disabled'
  | 'rate_limited';

export type WebFetchOutcome = {
  status: WebFetchTerminal;
  urlFinal: string | null;
  httpStatus: number | null;
  redirectCount: number;
  responseChars: number | null;
  text: string | null;
  title: string | null;
  errorDetail: string | null;
  durationMs: number;
};

export type WebFetchCoreDeps = {
  // Injected so tests can stub network + DNS without monkey-patching globals.
  fetch: typeof fetch;
  dnsLookup: (hostname: string) => Promise<{ address: string; family: 4 | 6 }>;
  now: () => number;
};

export const defaultWebFetchCoreDeps: WebFetchCoreDeps = {
  fetch: (input, init) => ssrfPinnedFetch(input, init),
  // Node's lookup() returns family as `number`, narrow to 4|6 for our type.
  dnsLookup: async (hostname: string) => {
    const r = await dnsLookup(hostname);
    return { address: r.address, family: r.family as 4 | 6 };
  },
  now: () => Date.now(),
};

// ---------------------------------------------------------------------------
// SSRF guard

/**
 * Check whether an IPv4 address is in a private / loopback / link-local /
 * CGNAT / TEST-NET / multicast / reserved range. Returns the offending
 * range label when found, or null when the address is public.
 */
export function classifyIpv4(addr: string): string | null {
  const parts = addr.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return 'invalid-ipv4';
  }
  // After the length+NaN check, all four indices are defined; the cast
  // narrows for noUncheckedIndexedAccess so the comparisons below are
  // typed as number, not number | undefined.
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return 'reserved 0.0.0.0/8';
  if (a === 10) return 'private 10.0.0.0/8';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat 100.64.0.0/10';
  if (a === 127) return 'loopback 127.0.0.0/8';
  if (a === 169 && b === 254) return 'link-local 169.254.0.0/16';
  if (a === 172 && b >= 16 && b <= 31) return 'private 172.16.0.0/12';
  if (a === 192 && b === 0 && c === 0) return 'reserved 192.0.0.0/24';
  if (a === 192 && b === 0 && c === 2) return 'test-net-1 192.0.2.0/24';
  if (a === 192 && b === 168) return 'private 192.168.0.0/16';
  if (a === 198 && (b === 18 || b === 19)) return 'benchmark 198.18.0.0/15';
  if (a === 198 && b === 51 && c === 100) return 'test-net-2 198.51.100.0/24';
  if (a === 203 && b === 0 && c === 113) return 'test-net-3 203.0.113.0/24';
  if (a >= 224 && a <= 239) return 'multicast 224.0.0.0/4';
  if (a >= 240) return 'reserved 240.0.0.0/4';
  return null;
}

/**
 * Expand an IPv6 textual form (with optional zone id and trailing dotted
 * IPv4) to its eight 16-bit groups, or null when malformed.
 */
function expandIpv6(addr: string): number[] | null {
  let text = addr.toLowerCase().split('%')[0] ?? '';
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted?.[1]) {
    const octets = dotted[1].split('.').map(Number);
    if (octets.some((o) => o > 255)) return null;
    const [a, b, c, d] = octets as [number, number, number, number];
    text =
      text.slice(0, -dotted[1].length) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string): number[] | null => {
    if (part === '') return [];
    const groups = part.split(':');
    if (groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
    return groups.map((g) => Number.parseInt(g, 16));
  };
  const head = parse(halves[0] ?? '');
  const tail = halves.length === 2 ? parse(halves[1] ?? '') : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const missing = 8 - head.length - tail.length;
  return missing < 1 ? null : [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function embeddedIpv4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * Same idea for IPv6. Blocks the non-public ranges AND every form that
 * smuggles an IPv4 address (mapped, compatible, NAT64, 6to4), classifying
 * the embedded IPv4 so e.g. ::ffff:7f00:1 is caught as loopback.
 */
export function classifyIpv6(addr: string): string | null {
  const g = expandIpv6(addr);
  if (!g) return 'invalid-ipv6';
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const zeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (g.every((x) => x === 0)) return 'unspecified ::';
  if (zeroTo(7) && g7 === 1) return 'loopback ::1';
  if ((g0 & 0xffc0) === 0xfe80) return 'link-local fe80::/10';
  if ((g0 & 0xfe00) === 0xfc00) return 'unique-local fc00::/7';
  if ((g0 & 0xff00) === 0xff00) return 'multicast ff00::/8';
  if (g0 === 0x2001 && g1 === 0x0db8) return 'documentation 2001:db8::/32';
  if (g0 === 0x2001 && g1 === 0) return 'teredo 2001::/32';
  if (zeroTo(5) && g5 === 0xffff) {
    const v4 = classifyIpv4(embeddedIpv4(g6, g7));
    return v4 ? `ipv4-mapped ${v4}` : null;
  }
  if (zeroTo(6)) return 'ipv4-compatible ::/96 (deprecated)';
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    const v4 = classifyIpv4(embeddedIpv4(g6, g7));
    return v4 ? `nat64 ${v4}` : null;
  }
  if (g0 === 0x2002) {
    const v4 = classifyIpv4(embeddedIpv4(g1, g2));
    return v4 ? `6to4 ${v4}` : null;
  }
  return null;
}

/** The first address in a DNS answer that is not public, or null. */
export function firstNonPublicAddress(addresses: readonly LookupAddress[]): string | null {
  for (const a of addresses) {
    if ((a.family === 6 ? classifyIpv6(a.address) : classifyIpv4(a.address)) !== null) {
      return a.address;
    }
  }
  return null;
}

/**
 * net/tls `lookup` hook: resolves every address for the name and refuses
 * the connection unless ALL of them are public. Runs at connect time, so
 * it is what the socket actually uses — no gap between check and connect.
 */
export const ssrfGuardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookupCallback(hostname, { all: true, family: options.family ?? 0 }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    const blocked = addresses.length === 0 ? hostname : firstNonPublicAddress(addresses);
    if (blocked !== null) {
      const refusal = Object.assign(
        new Error(`ssrf: ${hostname} resolves to non-public address ${blocked}`),
        { code: 'ESSRFBLOCKED' }
      );
      return callback(refusal, '', 0);
    }
    if (options.all) return callback(null, addresses);
    const first = addresses[0]!;
    return callback(null, first.address, first.family);
  });
};

/**
 * A `fetch`-compatible GET over node:https that connects only through
 * ssrfGuardedLookup. No redirects are followed (callers handle 3xx), no
 * connection reuse, and no compression is negotiated so the body is the
 * raw document.
 */
type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

export function ssrfPinnedFetch(input: FetchInput, init: FetchInit = {}): Promise<Response> {
  if (typeof input !== 'string' && !(input instanceof URL)) {
    return Promise.reject(new TypeError('ssrfPinnedFetch takes a URL string or URL'));
  }
  const headers = Object.fromEntries(new Headers(init.headers).entries());
  headers['accept-encoding'] = 'identity';
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      input,
      {
        method: init.method ?? 'GET',
        headers,
        agent: false,
        lookup: ssrfGuardedLookup,
        signal: init.signal ?? undefined,
      },
      (res) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) value.forEach((v) => responseHeaders.append(name, v));
          else if (value !== undefined) responseHeaders.set(name, String(value));
        }
        const status = res.statusCode ?? 502;
        const bodyless = status === 204 || status === 304 || init.method === 'HEAD';
        if (bodyless) res.resume();
        resolve(
          new Response(bodyless ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), {
            status,
            statusText: res.statusMessage,
            headers: responseHeaders,
          })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Validate a URL string against the SSRF guard. Performs URL parse, scheme
 * check, port check, hostname-suffix check, IP-literal check, then DNS
 * resolution + IP classification. Returns OK with the resolved IP when
 * safe to fetch; returns a structured reason when blocked.
 */
export async function checkUrlSsrf(
  rawUrl: string,
  deps: Pick<WebFetchCoreDeps, 'dnsLookup'> = defaultWebFetchCoreDeps
): Promise<WebFetchSsrfCheckResult> {
  if (typeof rawUrl !== 'string') {
    return { ok: false, reason: 'invalid_url', detail: 'url is not a string' };
  }
  if (rawUrl.length > WEB_FETCH_MAX_URL_LENGTH) {
    return {
      ok: false,
      reason: 'url_too_long',
      detail: `url length ${rawUrl.length} exceeds ${WEB_FETCH_MAX_URL_LENGTH}`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url', detail: 'URL parse failed' };
  }

  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: 'non_https_scheme',
      detail: `scheme ${parsed.protocol} not allowed (only https:)`,
    };
  }

  // Reject explicit non-default ports. URL.port is empty when default.
  if (parsed.port !== '' && parsed.port !== '443') {
    return {
      ok: false,
      reason: 'non_default_port',
      detail: `port ${parsed.port} not allowed (only 443)`,
    };
  }

  // URL.hostname for IPv6 wraps in [...]; strip those brackets for checks.
  const rawHostname = parsed.hostname;
  const isBracketed = rawHostname.startsWith('[') && rawHostname.endsWith(']');
  const hostname = isBracketed ? rawHostname.slice(1, -1) : rawHostname;
  const lcHostname = hostname.toLowerCase();

  // Forbidden suffix check — covers .local / .localhost / etc.
  for (const suffix of FORBIDDEN_HOSTNAME_SUFFIXES) {
    if (lcHostname === suffix.replace(/^\./, '') || lcHostname.endsWith(suffix)) {
      return {
        ok: false,
        reason: 'forbidden_hostname',
        detail: `hostname ${lcHostname} matches forbidden suffix ${suffix}`,
      };
    }
  }

  // Block IP literals so the only way to fetch an IP is by getting a
  // public IP back from a public DNS lookup (which the IP classifier
  // then validates again). This blocks bracket-IPv6 + bare IPv4 literals.
  const literalFamily = isIP(hostname);
  if (literalFamily !== 0) {
    return {
      ok: false,
      reason: 'ip_literal_hostname',
      detail: `hostname is an IPv${literalFamily} literal; pass a domain name instead`,
    };
  }

  // DNS resolution. Use the system resolver via lookup() so /etc/hosts
  // overrides apply consistently with what fetch() will see.
  let resolved: { address: string; family: 4 | 6 };
  try {
    resolved = await deps.dnsLookup(hostname);
  } catch (err) {
    return {
      ok: false,
      reason: 'dns_lookup_failed',
      detail: `dns lookup failed: ${(err as Error).message}`,
    };
  }

  const violation =
    resolved.family === 4 ? classifyIpv4(resolved.address) : classifyIpv6(resolved.address);
  if (violation) {
    return {
      ok: false,
      reason: 'private_ip_resolved',
      detail: `${hostname} resolved to ${resolved.address} (${violation})`,
    };
  }

  return { ok: true, resolvedIp: resolved.address, resolvedFamily: resolved.family };
}

// ---------------------------------------------------------------------------
// HTML → text extraction
//
// Pragmatic in-house extractor (no new direct deps). For prospect-marketing
// pages this gives Haiku enough text to ground its qualification questions.
// We deliberately don't try to be DOM-precise; a paragraph-preserving plain
// text approximation is fine.

const SCRIPT_TAG_REGEX = /<script\b[^>]*>[\s\S]*?<\/script\s*>/gi;
const STYLE_TAG_REGEX = /<style\b[^>]*>[\s\S]*?<\/style\s*>/gi;
const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/g;
const HEAD_TAG_REGEX = /<head\b[^>]*>([\s\S]*?)<\/head\s*>/i;
const TITLE_TAG_REGEX = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i;
// Elements whose closing tag (or self-close) introduces a paragraph break.
const BLOCK_BREAK_REGEX =
  /<\/(p|div|section|article|header|footer|nav|main|aside|h[1-6]|li|tr|td|th|blockquote|pre|figure)\s*>/gi;
const LINE_BREAK_REGEX = /<br\s*\/?>/gi;

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
};

function decodeEntities(s: string): string {
  return s.replace(/&([a-zA-Z]+|#x?[0-9a-fA-F]+);/g, (full, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : full;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000
        ? String.fromCodePoint(code)
        : full;
    }
    const named = HTML_ENTITIES[body.toLowerCase()];
    return named ?? full;
  });
}

/**
 * Extract a <title>…</title> from an HTML body. Returns trimmed text or
 * null when no title found (or empty after trim).
 */
export function extractTitle(html: string): string | null {
  const headMatch = HEAD_TAG_REGEX.exec(html);
  const haystack = headMatch?.[1] ?? html;
  const titleMatch = TITLE_TAG_REGEX.exec(haystack);
  const inner = titleMatch?.[1];
  if (!inner) return null;
  const decoded = decodeEntities(inner).replace(/\s+/g, ' ').trim();
  return decoded.length > 0 ? decoded : null;
}

/**
 * Strip an HTML document down to paragraph-preserving plain text. Strips
 * script + style + comments first (their content is noise to a Haiku
 * context), then converts block-closing tags to double-newlines, <br>
 * to single newlines, removes all remaining tags, decodes named + numeric
 * entities, and normalizes whitespace.
 */
export function htmlToPlainText(html: string): string {
  let s = html;
  s = s.replace(SCRIPT_TAG_REGEX, ' ');
  s = s.replace(STYLE_TAG_REGEX, ' ');
  s = s.replace(HTML_COMMENT_REGEX, ' ');
  s = s.replace(LINE_BREAK_REGEX, '\n');
  s = s.replace(BLOCK_BREAK_REGEX, '\n\n');
  // Strip remaining tags (greedy minimal match).
  s = s.replace(/<[^>]+>/g, '');
  s = decodeEntities(s);
  // Normalize whitespace: collapse intra-line runs to single spaces, then
  // collapse 3+ newlines to exactly 2 (paragraph break).
  s = s.replace(/[ \t\r\f\v]+/g, ' ');
  s = s.replace(/ *\n */g, '\n');
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * Apply the response cap. If the text is over the cap, truncate at the cap
 * and append a marker so the agent knows the body was clipped.
 */
export function applyResponseCap(text: string, cap = WEB_FETCH_RESPONSE_CAP_CHARS): string {
  if (text.length <= cap) return text;
  const head = text.slice(0, cap);
  return `${head}\n\n[… truncated at ${cap.toLocaleString('en-US')} chars; original was ${text.length.toLocaleString('en-US')}]`;
}

// ---------------------------------------------------------------------------
// Streaming fetch with cap

/**
 * Read a Response body as text but stop reading once `cap` bytes have been
 * accumulated. Returns the accumulated text and a flag indicating whether
 * the body was truncated.
 */
export async function readBodyWithCap(
  response: Response,
  cap: number,
  signal?: AbortSignal
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const text = await response.text();
    return { text: text.length > cap ? text.slice(0, cap) : text, truncated: text.length > cap };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let acc = '';
  let truncated = false;
  try {
    while (true) {
      if (signal?.aborted) {
        truncated = true;
        break;
      }
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      acc += chunk;
      if (acc.length > cap) {
        acc = acc.slice(0, cap);
        truncated = true;
        break;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // already done
    }
  }
  return { text: acc, truncated };
}

// ---------------------------------------------------------------------------
// Orchestrator

export type WebFetchCoreInput = {
  url: string;
  // Injected for tests; defaults to defaultWebFetchCoreDeps in production.
  deps?: Partial<WebFetchCoreDeps>;
  // Override the response cap (used in tests; defaults to constant).
  responseCapChars?: number;
  // Override the deadline (used in tests).
  totalDeadlineMs?: number;
  // Override the redirect cap (used in tests).
  maxRedirects?: number;
  // Body shape returned in `text`:
  //   'text' (default) — paragraph-preserving plain text (htmlToPlainText strips
  //     <script>/<style>/comments); byte-identical to the original behavior.
  //   'raw' — the capped RAW HTML, no extraction. Needed by readers that must see
  //     the <script>/<noscript> markup (e.g. the live-tracking detector, which
  //     looks for gtag/GTM/dataLayer snippets that 'text' strips away). All SSRF /
  //     redirect / deadline / cap guards are identical; only the final extraction
  //     step changes.
  extract?: 'text' | 'raw';
};

/**
 * Perform a web fetch with all S42 guardrails:
 *   1. SSRF check on the input URL.
 *   2. Issue fetch with redirect: 'manual' so we can re-check each hop.
 *   3. Follow up to maxRedirects redirects, re-running SSRF on each Location.
 *   4. Read body with cap, decode UTF-8, run HTML→text extractor.
 *   5. Apply response cap, return structured outcome.
 *
 * Never throws. All failure modes return a structured WebFetchOutcome with
 * `status` set to one of the terminal states + `errorDetail` populated.
 */
export async function performWebFetchCore(input: WebFetchCoreInput): Promise<WebFetchOutcome> {
  const deps: WebFetchCoreDeps = { ...defaultWebFetchCoreDeps, ...(input.deps ?? {}) };
  const responseCap = input.responseCapChars ?? WEB_FETCH_RESPONSE_CAP_CHARS;
  const deadlineMs = input.totalDeadlineMs ?? WEB_FETCH_TOTAL_DEADLINE_MS;
  const maxRedirects = input.maxRedirects ?? WEB_FETCH_MAX_REDIRECTS;
  const extract = input.extract ?? 'text';

  const t0 = deps.now();
  const deadline = t0 + deadlineMs;
  const abortController = new AbortController();
  const deadlineTimer = setTimeout(() => abortController.abort(), deadlineMs);

  try {
    let currentUrl = input.url;
    let redirectCount = 0;
    let response: Response | null = null;

    while (true) {
      const ssrf = await checkUrlSsrf(currentUrl, deps);
      if (!ssrf.ok) {
        return {
          status: 'ssrf_blocked',
          urlFinal: null,
          httpStatus: null,
          redirectCount,
          responseChars: null,
          text: null,
          title: null,
          errorDetail: `${ssrf.reason}: ${ssrf.detail}`,
          durationMs: deps.now() - t0,
        };
      }

      try {
        response = await deps.fetch(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: abortController.signal,
          headers: {
            'User-Agent': WEB_FETCH_USER_AGENT,
            Accept:
              'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
            'Accept-Language': 'en-US,en;q=0.9',
            // No Cookie — we never include credentials in agent fetches.
          },
        });
      } catch (err) {
        const e = err as Error;
        if (e.name === 'AbortError' || abortController.signal.aborted) {
          return {
            status: 'timeout',
            urlFinal: currentUrl,
            httpStatus: null,
            redirectCount,
            responseChars: null,
            text: null,
            title: null,
            errorDetail: `aborted after ${deadlineMs}ms`,
            durationMs: deps.now() - t0,
          };
        }
        return {
          status: 'fetch_error',
          urlFinal: currentUrl,
          httpStatus: null,
          redirectCount,
          responseChars: null,
          text: null,
          title: null,
          errorDetail: `${e.name}: ${e.message}`,
          durationMs: deps.now() - t0,
        };
      }

      // Manual redirect handling: 301/302/303/307/308 with Location header.
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) {
          // Redirect without Location is a server bug; treat as http_error.
          return {
            status: 'http_error',
            urlFinal: currentUrl,
            httpStatus: response.status,
            redirectCount,
            responseChars: null,
            text: null,
            title: null,
            errorDetail: `redirect ${response.status} with no Location header`,
            durationMs: deps.now() - t0,
          };
        }
        if (redirectCount >= maxRedirects) {
          return {
            status: 'redirect_limit',
            urlFinal: currentUrl,
            httpStatus: response.status,
            redirectCount,
            responseChars: null,
            text: null,
            title: null,
            errorDetail: `exceeded ${maxRedirects} redirects`,
            durationMs: deps.now() - t0,
          };
        }
        let nextUrl: string;
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          return {
            status: 'http_error',
            urlFinal: currentUrl,
            httpStatus: response.status,
            redirectCount,
            responseChars: null,
            text: null,
            title: null,
            errorDetail: `invalid Location header: ${location.slice(0, 200)}`,
            durationMs: deps.now() - t0,
          };
        }
        // Drain the redirect response body so the connection can release.
        try {
          await response.body?.cancel();
        } catch {
          // already done
        }
        currentUrl = nextUrl;
        redirectCount += 1;
        continue;
      }

      // Terminal response. Process body iff 2xx + within deadline.
      if (response.status < 200 || response.status >= 300) {
        return {
          status: 'http_error',
          urlFinal: currentUrl,
          httpStatus: response.status,
          redirectCount,
          responseChars: null,
          text: null,
          title: null,
          errorDetail: `http status ${response.status}`,
          durationMs: deps.now() - t0,
        };
      }

      // 2xx — read with cap.
      let bodyResult: { text: string; truncated: boolean };
      try {
        bodyResult = await readBodyWithCap(response, responseCap * 4, abortController.signal);
        // Why responseCap * 4: a UTF-8 byte ≠ a JS char, and HTML markup
        // strips down to ~25-50% of raw bytes for typical marketing pages.
        // Reading 4x the cap in raw chars lets us get ~1x cap of stripped
        // text for most pages. We still apply the cap on the EXTRACTED
        // text so the contract returned to the agent is exact.
      } catch (err) {
        const e = err as Error;
        if (e.name === 'AbortError') {
          return {
            status: 'timeout',
            urlFinal: currentUrl,
            httpStatus: response.status,
            redirectCount,
            responseChars: null,
            text: null,
            title: null,
            errorDetail: `body read aborted after ${deadlineMs}ms`,
            durationMs: deps.now() - t0,
          };
        }
        return {
          status: 'fetch_error',
          urlFinal: currentUrl,
          httpStatus: response.status,
          redirectCount,
          responseChars: null,
          text: null,
          title: null,
          errorDetail: `body read error: ${e.message}`,
          durationMs: deps.now() - t0,
        };
      }

      // Check post-deadline (read could have raced past).
      if (deps.now() > deadline) {
        return {
          status: 'timeout',
          urlFinal: currentUrl,
          httpStatus: response.status,
          redirectCount,
          responseChars: null,
          text: null,
          title: null,
          errorDetail: `total time exceeded ${deadlineMs}ms`,
          durationMs: deps.now() - t0,
        };
      }

      const contentType = response.headers.get('content-type') ?? '';
      const isHtmlish =
        /html|xml/i.test(contentType) || /<html|<!doctype/i.test(bodyResult.text.slice(0, 200));

      let extractedText: string;
      let title: string | null = null;
      if (extract === 'raw') {
        // RAW mode: return the HTML untouched (still title-extracted for context).
        // The caller needs <script>/<noscript> markup that the text extractor strips.
        if (isHtmlish) title = extractTitle(bodyResult.text);
        extractedText = bodyResult.text;
      } else if (isHtmlish) {
        title = extractTitle(bodyResult.text);
        extractedText = htmlToPlainText(bodyResult.text);
      } else {
        // Non-HTML (text/plain, application/json, etc.) — pass through with
        // light whitespace normalization.
        extractedText = bodyResult.text.replace(/\r\n/g, '\n');
      }

      const cappedText = applyResponseCap(extractedText, responseCap);
      const sizeLimitHit = bodyResult.truncated || extractedText.length > responseCap;

      return {
        status: sizeLimitHit ? 'size_limit' : 'success',
        urlFinal: currentUrl,
        httpStatus: response.status,
        redirectCount,
        responseChars: cappedText.length,
        text: cappedText,
        title,
        errorDetail: sizeLimitHit
          ? `body exceeded ${responseCap.toLocaleString('en-US')} chars`
          : null,
        durationMs: deps.now() - t0,
      };
    }
  } finally {
    clearTimeout(deadlineTimer);
  }
}
