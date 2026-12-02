/**
 * apps/web/lib/agent-tools/web-fetch-core.test.ts
 *
 * S42 / Path AB — pure unit tests for the web-fetch core module. No DB,
 * no real network — fetch + DNS are dependency-injected.
 */

import { describe, it, expect, vi } from 'vitest';

import {
  applyResponseCap,
  checkUrlSsrf,
  classifyIpv4,
  classifyIpv6,
  extractTitle,
  firstNonPublicAddress,
  htmlToPlainText,
  performWebFetchCore,
  readBodyWithCap,
  WEB_FETCH_RESPONSE_CAP_CHARS,
  WEB_FETCH_MAX_REDIRECTS,
  type WebFetchCoreDeps,
} from './web-fetch-core';

// --- helpers ---------------------------------------------------------------

function publicLookup(address = '93.184.216.34', family: 4 | 6 = 4) {
  return vi.fn(async () => ({ address, family }));
}

function makeOkHtmlResponse(
  body: string,
  init?: { status?: number; headers?: Record<string, string> }
): Response {
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    ...init,
  });
}

// --- classifyIpv4 ----------------------------------------------------------

describe('classifyIpv4', () => {
  it('returns null for typical public addresses', () => {
    expect(classifyIpv4('8.8.8.8')).toBeNull();
    expect(classifyIpv4('1.1.1.1')).toBeNull();
    expect(classifyIpv4('93.184.216.34')).toBeNull();
  });

  it('blocks 0.0.0.0/8', () => {
    expect(classifyIpv4('0.0.0.0')).toMatch(/0\.0\.0\.0\/8/);
  });

  it('blocks loopback 127.0.0.0/8', () => {
    expect(classifyIpv4('127.0.0.1')).toMatch(/loopback/);
    expect(classifyIpv4('127.255.255.254')).toMatch(/loopback/);
  });

  it('blocks RFC1918 10/8', () => {
    expect(classifyIpv4('10.0.0.1')).toMatch(/private/);
    expect(classifyIpv4('10.255.255.254')).toMatch(/private/);
  });

  it('blocks RFC1918 172.16/12 boundaries', () => {
    expect(classifyIpv4('172.15.0.1')).toBeNull(); // public side of boundary
    expect(classifyIpv4('172.16.0.0')).toMatch(/private/);
    expect(classifyIpv4('172.31.255.255')).toMatch(/private/);
    expect(classifyIpv4('172.32.0.0')).toBeNull(); // public side of boundary
  });

  it('blocks RFC1918 192.168/16', () => {
    expect(classifyIpv4('192.168.0.1')).toMatch(/private/);
    expect(classifyIpv4('192.168.255.254')).toMatch(/private/);
  });

  it('blocks 169.254/16 link-local (covers cloud metadata IP)', () => {
    expect(classifyIpv4('169.254.169.254')).toMatch(/link-local/);
    expect(classifyIpv4('169.254.0.1')).toMatch(/link-local/);
  });

  it('blocks 100.64/10 CGNAT', () => {
    expect(classifyIpv4('100.64.0.1')).toMatch(/cgnat/);
    expect(classifyIpv4('100.127.255.254')).toMatch(/cgnat/);
    expect(classifyIpv4('100.128.0.0')).toBeNull(); // public side
  });

  it('blocks multicast 224/4 and reserved 240/4', () => {
    expect(classifyIpv4('224.0.0.1')).toMatch(/multicast/);
    expect(classifyIpv4('239.255.255.255')).toMatch(/multicast/);
    expect(classifyIpv4('240.0.0.0')).toMatch(/reserved/);
    expect(classifyIpv4('255.255.255.255')).toMatch(/reserved/);
  });

  it('blocks documentation/test ranges', () => {
    expect(classifyIpv4('192.0.2.1')).toMatch(/test-net-1/);
    expect(classifyIpv4('198.51.100.1')).toMatch(/test-net-2/);
    expect(classifyIpv4('203.0.113.1')).toMatch(/test-net-3/);
  });

  it('rejects malformed input', () => {
    expect(classifyIpv4('999.999.999.999')).toMatch(/invalid/);
    expect(classifyIpv4('1.2.3')).toMatch(/invalid/);
    expect(classifyIpv4('not-an-ip')).toMatch(/invalid/);
  });
});

// --- classifyIpv6 ----------------------------------------------------------

describe('classifyIpv6', () => {
  it('LOAD-BEARING: catches every form that smuggles a private IPv4', () => {
    expect(classifyIpv6('::ffff:7f00:1')).toMatch(/ipv4-mapped loopback/);
    expect(classifyIpv6('::ffff:a00:1')).toMatch(/ipv4-mapped private/);
    expect(classifyIpv6('64:ff9b::a9fe:a9fe')).toMatch(/nat64 link-local/);
    expect(classifyIpv6('2002:c0a8:0101::1')).toMatch(/6to4 private/);
    expect(classifyIpv6('::7f00:1')).toMatch(/ipv4-compatible/);
    expect(classifyIpv6('0:0:0:0:0:0:0:1')).toMatch(/loopback/);
  });

  it('blocks multicast, documentation, Teredo and malformed forms', () => {
    expect(classifyIpv6('ff02::1')).toMatch(/multicast/);
    expect(classifyIpv6('2001:db8::1')).toMatch(/documentation/);
    expect(classifyIpv6('2001:0:4136:e378::1')).toMatch(/teredo/);
    expect(classifyIpv6('1::2::3')).toBe('invalid-ipv6');
  });

  it('keeps public NAT64 / 6to4 targets fetchable', () => {
    expect(classifyIpv6('64:ff9b::808:808')).toBeNull();
    expect(classifyIpv6('2002:0808:0808::1')).toBeNull();
  });

  it('returns null for typical public addresses', () => {
    expect(classifyIpv6('2606:4700:4700::1111')).toBeNull();
    expect(classifyIpv6('2001:4860:4860::8888')).toBeNull();
  });

  it('blocks loopback ::1', () => {
    expect(classifyIpv6('::1')).toMatch(/loopback/);
  });

  it('blocks unspecified ::', () => {
    expect(classifyIpv6('::')).toMatch(/unspecified/);
    expect(classifyIpv6('::0')).toMatch(/unspecified/);
  });

  it('blocks link-local fe80::/10', () => {
    expect(classifyIpv6('fe80::1')).toMatch(/link-local/);
    expect(classifyIpv6('feb0::1')).toMatch(/link-local/);
  });

  it('blocks unique-local fc00::/7', () => {
    expect(classifyIpv6('fc00::1')).toMatch(/unique-local/);
    expect(classifyIpv6('fd12:3456:789a::1')).toMatch(/unique-local/);
  });

  it('blocks IPv4-mapped to private IPv4', () => {
    expect(classifyIpv6('::ffff:127.0.0.1')).toMatch(/loopback/);
    expect(classifyIpv6('::ffff:10.0.0.1')).toMatch(/private/);
  });

  it('returns null for IPv4-mapped to public IPv4', () => {
    expect(classifyIpv6('::ffff:8.8.8.8')).toBeNull();
  });
});

// --- checkUrlSsrf ----------------------------------------------------------

describe('checkUrlSsrf', () => {
  it('accepts a typical https URL with public IP', async () => {
    const result = await checkUrlSsrf('https://example.com/about', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.resolvedIp).toBe('93.184.216.34');
      expect(result.resolvedFamily).toBe(4);
    }
  });

  it('rejects non-https schemes', async () => {
    const result = await checkUrlSsrf('http://example.com', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('non_https_scheme');
  });

  it('rejects ftp and javascript schemes', async () => {
    const ftp = await checkUrlSsrf('ftp://example.com', { dnsLookup: publicLookup() });
    expect(ftp.ok).toBe(false);
    if (!ftp.ok) expect(ftp.reason).toBe('non_https_scheme');

    const js = await checkUrlSsrf('javascript:alert(1)', { dnsLookup: publicLookup() });
    expect(js.ok).toBe(false);
  });

  it('rejects non-default ports', async () => {
    const result = await checkUrlSsrf('https://example.com:8080/x', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('non_default_port');
  });

  it('accepts explicit port 443', async () => {
    const result = await checkUrlSsrf('https://example.com:443/x', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(true);
  });

  it('rejects URLs longer than 2048 chars', async () => {
    const longUrl = 'https://example.com/' + 'a'.repeat(2100);
    const result = await checkUrlSsrf(longUrl, { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('url_too_long');
  });

  it('rejects unparsable URLs', async () => {
    const result = await checkUrlSsrf('not a url at all', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('invalid_url');
  });

  it('rejects non-string input', async () => {
    // @ts-expect-error testing runtime guard
    const result = await checkUrlSsrf(null, { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
  });

  it('rejects forbidden hostname suffixes', async () => {
    const lookups = vi.fn(async () => ({ address: '93.184.216.34', family: 4 as const }));
    for (const host of [
      'localhost',
      'foo.localhost',
      'foo.local',
      'foo.internal',
      'foo.corp',
      'foo.intra',
      'foo.lan',
      'foo.home',
      'foo.private',
    ]) {
      const r = await checkUrlSsrf(`https://${host}/x`, { dnsLookup: lookups });
      expect(r.ok, `expected ${host} blocked`).toBe(false);
      if (!r.ok) expect(r.reason).toBe('forbidden_hostname');
    }
  });

  it('rejects IPv4-literal hostnames', async () => {
    const result = await checkUrlSsrf('https://192.0.2.1/x', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('ip_literal_hostname');
  });

  it('rejects IPv6-literal hostnames', async () => {
    const result = await checkUrlSsrf('https://[2001:db8::1]/x', { dnsLookup: publicLookup() });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('ip_literal_hostname');
  });

  it('rejects when DNS resolves to a private IP', async () => {
    const lookup = vi.fn(async () => ({ address: '10.0.0.5', family: 4 as const }));
    const result = await checkUrlSsrf('https://attacker.example/x', { dnsLookup: lookup });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('private_ip_resolved');
      expect(result.detail).toContain('10.0.0.5');
    }
  });

  it('rejects when DNS resolves to the cloud metadata IP', async () => {
    const lookup = vi.fn(async () => ({ address: '169.254.169.254', family: 4 as const }));
    const result = await checkUrlSsrf('https://metadata.example/x', { dnsLookup: lookup });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('private_ip_resolved');
  });

  it('rejects when DNS resolves to IPv6 loopback', async () => {
    const lookup = vi.fn(async () => ({ address: '::1', family: 6 as const }));
    const result = await checkUrlSsrf('https://example.com/x', { dnsLookup: lookup });
    expect(result.ok).toBe(false);
  });

  it('reports dns_lookup_failed when resolver throws', async () => {
    const lookup = vi.fn(async () => {
      throw new Error('ENOTFOUND');
    });
    const result = await checkUrlSsrf('https://nonexistent.example/x', { dnsLookup: lookup });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('dns_lookup_failed');
  });
});

// --- HTML extractors -------------------------------------------------------

describe('extractTitle', () => {
  it('returns the page title when present', () => {
    const html = '<html><head><title>Hello World</title></head><body>x</body></html>';
    expect(extractTitle(html)).toBe('Hello World');
  });

  it('decodes entities and collapses whitespace inside title', () => {
    const html = '<html><head><title>Foo &amp;\n  Bar &mdash; Co.</title></head></html>';
    expect(extractTitle(html)).toBe('Foo & Bar — Co.');
  });

  it('returns null when no title tag', () => {
    expect(extractTitle('<html><body>Hi</body></html>')).toBeNull();
  });

  it('returns null when title is empty after trim', () => {
    expect(extractTitle('<html><head><title>   </title></head></html>')).toBeNull();
  });

  it('handles title outside <head> as fallback', () => {
    expect(extractTitle('<title>Loose</title>')).toBe('Loose');
  });
});

describe('htmlToPlainText', () => {
  it('strips script and style content entirely', () => {
    const html = `
      <html><head>
        <style>body{color:red}</style>
        <script>var x=1;alert("nope")</script>
      </head><body><p>Hello</p></body></html>
    `;
    const out = htmlToPlainText(html);
    expect(out).not.toMatch(/color:red/);
    expect(out).not.toMatch(/alert/);
    expect(out).toContain('Hello');
  });

  it('strips HTML comments (their content does not appear in output)', () => {
    const out = htmlToPlainText('<p>A<!-- secret data here -->B</p>');
    expect(out).not.toMatch(/secret/);
    // We replace comments with whitespace; either 'AB' or 'A B' is acceptable
    // — the contract is "comment content does not leak to the agent".
    expect(out.replace(/\s+/g, '')).toBe('AB');
  });

  it('preserves paragraph breaks for block-level elements', () => {
    const html = '<div><p>One</p><p>Two</p><h2>Three</h2></div>';
    const out = htmlToPlainText(html);
    expect(out).toBe('One\n\nTwo\n\nThree');
  });

  it('converts <br> to a single newline', () => {
    expect(htmlToPlainText('<p>Line A<br>Line B</p>')).toBe('Line A\nLine B');
  });

  it('decodes named and numeric entities', () => {
    const html = '<p>foo &amp; bar &#x2014; baz &#8211; qux</p>';
    expect(htmlToPlainText(html)).toBe('foo & bar — baz – qux');
  });

  it('collapses runs of inline whitespace and caps blank lines at one paragraph break', () => {
    // Multiple spaces/tabs collapse to one space.
    expect(htmlToPlainText('<p>a   b\t\tc</p>')).toBe('a b c');
    // 3+ consecutive newlines collapse to a single paragraph break (\n\n).
    expect(htmlToPlainText('<p>x</p>\n\n\n\n\n<p>y</p>')).toBe('x\n\ny');
  });

  it('returns empty string for empty input', () => {
    expect(htmlToPlainText('')).toBe('');
  });

  it('handles malformed HTML without throwing', () => {
    expect(() => htmlToPlainText('<p>unclosed <strong>tag')).not.toThrow();
    expect(() => htmlToPlainText('<<><>><<<')).not.toThrow();
  });

  it('strips inline tags but keeps their text', () => {
    expect(htmlToPlainText('<p>Hello <strong>brave</strong> world</p>')).toBe('Hello brave world');
  });
});

describe('applyResponseCap', () => {
  it('returns input unchanged when under cap', () => {
    const text = 'a'.repeat(1000);
    expect(applyResponseCap(text, 2000)).toBe(text);
  });

  it('truncates when over cap and appends marker', () => {
    const text = 'a'.repeat(2500);
    const out = applyResponseCap(text, 2000);
    expect(out.length).toBeGreaterThan(2000); // includes marker
    expect(out.startsWith('a'.repeat(2000))).toBe(true);
    expect(out).toMatch(/truncated at 2,000 chars/);
    expect(out).toMatch(/original was 2,500/);
  });

  it('respects the default cap', () => {
    const text = 'x'.repeat(WEB_FETCH_RESPONSE_CAP_CHARS + 10);
    const out = applyResponseCap(text);
    expect(out).toMatch(/truncated/);
  });
});

// --- readBodyWithCap -------------------------------------------------------

describe('readBodyWithCap', () => {
  it('reads small bodies fully and reports not truncated', async () => {
    const r = new Response('hello world');
    const out = await readBodyWithCap(r, 100);
    expect(out.text).toBe('hello world');
    expect(out.truncated).toBe(false);
  });

  it('truncates large bodies and sets truncated=true', async () => {
    const big = 'x'.repeat(5000);
    const r = new Response(big);
    const out = await readBodyWithCap(r, 1000);
    expect(out.text.length).toBe(1000);
    expect(out.truncated).toBe(true);
  });

  it('handles no-body responses', async () => {
    const r = new Response(null, { status: 204 });
    const out = await readBodyWithCap(r, 100);
    expect(out.text).toBe('');
    expect(out.truncated).toBe(false);
  });
});

// --- performWebFetchCore orchestrator --------------------------------------

describe('performWebFetchCore', () => {
  function happyDeps(html: string): Partial<WebFetchCoreDeps> {
    return {
      fetch: vi.fn(async () => makeOkHtmlResponse(html)),
      dnsLookup: publicLookup(),
      now: () => 1000,
    };
  }

  it('returns success with extracted text + title for a 2xx HTML response', async () => {
    const html =
      '<html><head><title>Acme</title></head><body><h1>Welcome</h1><p>We sell widgets.</p></body></html>';
    const result = await performWebFetchCore({
      url: 'https://acme.example/',
      deps: happyDeps(html),
    });
    expect(result.status).toBe('success');
    expect(result.urlFinal).toBe('https://acme.example/');
    expect(result.httpStatus).toBe(200);
    expect(result.redirectCount).toBe(0);
    expect(result.title).toBe('Acme');
    expect(result.text).toContain('Welcome');
    expect(result.text).toContain('We sell widgets.');
    expect(result.responseChars).toBe(result.text!.length);
    expect(result.errorDetail).toBeNull();
  });

  it("extract:'raw' returns the RAW HTML (scripts preserved) — needed by the tracking detector", async () => {
    const html =
      '<html><head><title>Acme</title></head><body>' +
      '<script>window.dataLayer=[];gtag("config","G-XYZ");</script>' +
      '<h1>Welcome</h1></body></html>';
    const result = await performWebFetchCore({
      url: 'https://acme.example/',
      deps: happyDeps(html),
      extract: 'raw',
    });
    expect(result.status).toBe('success');
    // RAW preserves <script> markup that the default text extractor strips.
    expect(result.text).toContain('<script>');
    expect(result.text).toContain('gtag("config","G-XYZ")');
    // Title is still extracted for context.
    expect(result.title).toBe('Acme');
  });

  it('default extract still strips <script> (byte-identical to prior behavior)', async () => {
    const html =
      '<html><head><title>Acme</title></head><body>' +
      '<script>gtag("config","G-XYZ");</script><p>Body text.</p></body></html>';
    const result = await performWebFetchCore({
      url: 'https://acme.example/',
      deps: happyDeps(html),
    });
    expect(result.text).not.toContain('<script>');
    expect(result.text).not.toContain('gtag');
    expect(result.text).toContain('Body text.');
  });

  it('returns ssrf_blocked when SSRF guard rejects the URL', async () => {
    const result = await performWebFetchCore({
      url: 'https://attacker.example/',
      deps: {
        dnsLookup: vi.fn(async () => ({ address: '10.0.0.5', family: 4 as const })),
        // fetch should never be called when SSRF blocks
        fetch: vi.fn(async () => {
          throw new Error('fetch should not be called');
        }),
      },
    });
    expect(result.status).toBe('ssrf_blocked');
    expect(result.urlFinal).toBeNull();
    expect(result.text).toBeNull();
    expect(result.errorDetail).toContain('private_ip_resolved');
  });

  it('returns http_error for 4xx responses', async () => {
    const result = await performWebFetchCore({
      url: 'https://example.com/missing',
      deps: {
        fetch: vi.fn(async () => new Response('Not found', { status: 404 })),
        dnsLookup: publicLookup(),
      },
    });
    expect(result.status).toBe('http_error');
    expect(result.httpStatus).toBe(404);
    expect(result.errorDetail).toContain('404');
  });

  it('returns http_error for 5xx responses', async () => {
    const result = await performWebFetchCore({
      url: 'https://example.com/500',
      deps: {
        fetch: vi.fn(async () => new Response('Server error', { status: 503 })),
        dnsLookup: publicLookup(),
      },
    });
    expect(result.status).toBe('http_error');
    expect(result.httpStatus).toBe(503);
  });

  it('follows redirects up to the cap', async () => {
    let hop = 0;
    const fetchMock = vi.fn(async (urlInput: string | URL | Request) => {
      const url = typeof urlInput === 'string' ? urlInput : (urlInput as URL).toString();
      hop += 1;
      if (hop === 1) {
        return new Response(null, {
          status: 301,
          headers: { location: 'https://example.com/step2' },
        });
      }
      if (hop === 2) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://example.com/step3' },
        });
      }
      return makeOkHtmlResponse(`<title>Final</title><p>Got to ${url}</p>`);
    });
    const result = await performWebFetchCore({
      url: 'https://example.com/step1',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('success');
    expect(result.redirectCount).toBe(2);
    expect(result.urlFinal).toBe('https://example.com/step3');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('returns redirect_limit when the chain is too long', async () => {
    const fetchMock = vi.fn(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://example.com/next' },
      });
    });
    const result = await performWebFetchCore({
      url: 'https://example.com/start',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('redirect_limit');
    expect(result.redirectCount).toBe(WEB_FETCH_MAX_REDIRECTS);
    // We should have fired exactly maxRedirects + 1 fetches (the +1 is the
    // attempt that revealed we'd exceed the cap).
    expect(fetchMock).toHaveBeenCalledTimes(WEB_FETCH_MAX_REDIRECTS + 1);
  });

  it('re-runs SSRF on each redirect hop and blocks when a hop resolves to a private IP', async () => {
    const dnsLookup = vi.fn(async (hostname: string) => {
      if (hostname === 'good.example') return { address: '93.184.216.34', family: 4 as const };
      if (hostname === 'evil.example') return { address: '10.0.0.5', family: 4 as const };
      throw new Error(`unexpected hostname ${hostname}`);
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(null, { status: 302, headers: { location: 'https://evil.example/inner' } })
    );
    const result = await performWebFetchCore({
      url: 'https://good.example/start',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup },
    });
    expect(result.status).toBe('ssrf_blocked');
    expect(result.errorDetail).toContain('private_ip_resolved');
  });

  it('returns http_error when redirect has no Location header', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 302 }));
    const result = await performWebFetchCore({
      url: 'https://example.com/x',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('http_error');
    expect(result.errorDetail).toContain('no Location');
  });

  it('handles relative Location headers', async () => {
    let hop = 0;
    const fetchMock = vi.fn(async () => {
      hop += 1;
      if (hop === 1) {
        return new Response(null, { status: 301, headers: { location: '/relative-target' } });
      }
      return makeOkHtmlResponse('<p>landed</p>');
    });
    const result = await performWebFetchCore({
      url: 'https://example.com/start',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('success');
    expect(result.urlFinal).toBe('https://example.com/relative-target');
  });

  it('returns size_limit when extracted text exceeds the cap', async () => {
    const big = '<p>' + 'a '.repeat(60_000) + '</p>'; // ~120KB of plain text
    const result = await performWebFetchCore({
      url: 'https://example.com/big',
      deps: {
        fetch: vi.fn(async () => makeOkHtmlResponse(big)),
        dnsLookup: publicLookup(),
      },
      responseCapChars: 1000,
    });
    expect(result.status).toBe('size_limit');
    expect(result.text!.length).toBeGreaterThan(1000); // body + marker
    expect(result.text).toMatch(/truncated/);
  });

  it('returns timeout when fetch is aborted', async () => {
    const fetchMock = vi.fn(async (_url, init?: { signal?: AbortSignal }) => {
      // Simulate the deadline AbortController firing during fetch.
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const result = await performWebFetchCore({
      url: 'https://example.com/slow',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
      totalDeadlineMs: 50,
    });
    expect(result.status).toBe('timeout');
    expect(result.errorDetail).toContain('aborted');
  });

  it('returns fetch_error for network errors', async () => {
    const fetchMock = vi.fn(async () => {
      const err = new Error('connect ECONNREFUSED');
      err.name = 'TypeError';
      throw err;
    });
    const result = await performWebFetchCore({
      url: 'https://example.com/nope',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('fetch_error');
    expect(result.errorDetail).toContain('ECONNREFUSED');
  });

  it('detects HTML by content-sniffing when content-type is missing', async () => {
    const html = '<!doctype html><html><body><h1>Sniffed</h1></body></html>';
    const fetchMock = vi.fn(
      async () =>
        new Response(html, { status: 200, headers: { 'content-type': 'application/octet-stream' } })
    );
    const result = await performWebFetchCore({
      url: 'https://example.com/x',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('success');
    expect(result.text).toContain('Sniffed');
  });

  it('passes through plain-text responses without HTML stripping', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response('this is\r\nplain text', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
    );
    const result = await performWebFetchCore({
      url: 'https://example.com/x',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    expect(result.status).toBe('success');
    expect(result.text).toBe('this is\nplain text');
  });

  it('sets a User-Agent that identifies the portal', async () => {
    const fetchMock = vi.fn(async () => makeOkHtmlResponse('<p>x</p>'));
    await performWebFetchCore({
      url: 'https://example.com/',
      deps: { fetch: fetchMock as unknown as typeof fetch, dnsLookup: publicLookup() },
    });
    const firstCall = (fetchMock as unknown as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(firstCall).toBeDefined();
    const init = firstCall![1] as { headers?: Record<string, string> };
    const headers = init.headers as Record<string, string>;
    expect(headers['User-Agent']).toMatch(/ClientPortalAgent/);
  });

  it('records duration_ms based on injected now()', async () => {
    let t = 1_000;
    const result = await performWebFetchCore({
      url: 'https://example.com/x',
      deps: {
        fetch: vi.fn(async () => {
          t += 250;
          return makeOkHtmlResponse('<p>x</p>');
        }),
        dnsLookup: publicLookup(),
        now: () => t,
      },
    });
    expect(result.status).toBe('success');
    expect(result.durationMs).toBeGreaterThanOrEqual(250);
  });
});

describe('firstNonPublicAddress (connect-time guard)', () => {
  it('LOAD-BEARING: one private record in a multi-address answer refuses the whole name', () => {
    expect(
      firstNonPublicAddress([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ])
    ).toBe('10.0.0.5');
    expect(firstNonPublicAddress([{ address: '::ffff:127.0.0.1', family: 6 }])).toBe(
      '::ffff:127.0.0.1'
    );
  });

  it('passes an all-public answer', () => {
    expect(
      firstNonPublicAddress([
        { address: '93.184.216.34', family: 4 },
        { address: '2606:2800:220:1::1', family: 6 },
      ])
    ).toBeNull();
  });
});
