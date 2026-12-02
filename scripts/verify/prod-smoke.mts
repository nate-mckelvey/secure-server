/**
 * scripts/verify/prod-smoke.mts — signed-out checks against a running portal.
 *
 * Usage:
 *   pnpm verify:prod                                  # https://portal.example.com
 *   pnpm verify:prod --expect-sha <sha> [--wait 300]  # also require that deploy
 *   pnpm verify:prod --base http://localhost:3457     # any running instance
 *
 * Read-only GETs (plus one bodyless POST to /api/mcp). No session, no
 * credentials, nothing written. Exits 1 if any check fails.
 */

import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    base: { type: 'string', default: 'https://portal.example.com' },
    'expect-sha': { type: 'string' },
    wait: { type: 'string', default: '0' },
  },
});

const BASE = values.base!.replace(/\/$/, '');
const EXPECT_SHA = values['expect-sha']?.toLowerCase();
const WAIT_SECONDS = Number(values.wait);

type Result = { name: string; ok: boolean; detail: string };
const results: Result[] = [];

function record(name: string, ok: boolean, detail = '') {
  results.push({ name, ok, detail });
}

/** Varnish caches some responses; a unique query string bypasses it. */
function bust(path: string): string {
  const sep = path.includes('?') ? '&' : '?';
  return `${BASE}${path}${sep}cb=${Date.now()}`;
}

async function get(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(bust(path), { redirect: 'manual', ...init });
}

interface Health {
  status?: string;
  checks?: { db?: string };
  gitSha?: string;
  uptimeSeconds?: number;
}

async function checkHealth() {
  const deadline = Date.now() + WAIT_SECONDS * 1000;
  for (;;) {
    let health: Health = {};
    let status = 0;
    try {
      const res = await get('/api/health');
      status = res.status;
      health = (await res.json()) as Health;
    } catch (err) {
      health = { status: `unreachable: ${(err as Error).message}` };
    }
    const shaOk = !EXPECT_SHA || (health.gitSha ?? '').toLowerCase().startsWith(EXPECT_SHA);
    if ((shaOk && status === 200) || Date.now() >= deadline) {
      record(
        'health: status ok, db ok',
        status === 200 && health.status === 'ok' && health.checks?.db === 'ok',
        `HTTP ${status} status=${health.status} db=${health.checks?.db}`
      );
      if (EXPECT_SHA) {
        record(
          `health: running ${EXPECT_SHA.slice(0, 7)}`,
          shaOk,
          `gitSha=${health.gitSha} uptime=${health.uptimeSeconds}s`
        );
      } else {
        record('health: gitSha reported', !!health.gitSha, `gitSha=${health.gitSha}`);
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
}

async function checkSignInPage() {
  const res = await get('/auth/signin');
  const html = await res.text();
  record(
    'sign-in page renders',
    res.status === 200 && html.includes('Continue with Google'),
    `HTTP ${res.status}`
  );

  const h = res.headers;
  const csp = h.get('content-security-policy') ?? '';
  record("CSP enforced (frame-ancestors 'none')", csp.includes("frame-ancestors 'none'"), csp);
  record(
    'CSP report-only policy present',
    !!h.get('content-security-policy-report-only'),
    (h.get('content-security-policy-report-only') ?? 'missing').slice(0, 60)
  );
  if (BASE.startsWith('https://')) {
    record(
      'HSTS',
      (h.get('strict-transport-security') ?? '').includes('max-age='),
      h.get('strict-transport-security') ?? 'missing'
    );
  }
  record(
    'X-Frame-Options DENY',
    h.get('x-frame-options') === 'DENY',
    h.get('x-frame-options') ?? ''
  );
  record(
    'X-Content-Type-Options nosniff',
    h.get('x-content-type-options') === 'nosniff',
    h.get('x-content-type-options') ?? ''
  );
  record('Referrer-Policy set', !!h.get('referrer-policy'), h.get('referrer-policy') ?? 'missing');
}

async function checkSignedOutGate() {
  for (const path of [
    '/',
    '/admin',
    '/admin/users',
    '/admin/company-account',
    '/account/security',
    '/chat',
  ]) {
    const res = await get(path);
    const location = res.headers.get('location') ?? '';
    record(
      `signed out: ${path} → sign-in`,
      res.status === 307 && /\/auth\/signin\?callbackUrl=/.test(location),
      `HTTP ${res.status} ${location.replace(BASE, '')}`
    );
  }
}

async function checkRedirects() {
  const cases: Array<[string, RegExp]> = [
    ['/admin/orchestrator-queues', /\/admin\/queues(\?|$)/],
    ['/admin/orchestrator-dlq', /\/admin\/queues\?.*tab=dead-letters/],
    ['/admin/rate-limit-state', /\/admin\/production-health/],
    ['/admin/company-account/1', /\/admin\/company-account(\?|$)/],
  ];
  for (const [from, to] of cases) {
    const res = await get(from);
    const location = res.headers.get('location') ?? '';
    record(
      `redirect: ${from}`,
      res.status === 307 && to.test(location),
      `HTTP ${res.status} ${location.replace(BASE, '')}`
    );
  }
}

async function checkRemovedAndDormant() {
  const claim = await get('/auth/claim');
  record('removed: /auth/claim is 404', claim.status === 404, `HTTP ${claim.status}`);

  const mcp = await get('/api/mcp', { method: 'POST' });
  record(
    'AI dormant: POST /api/mcp is 503',
    mcp.status === 503,
    `HTTP ${mcp.status} (503 while AI_PROVIDER is off; update this check when AI goes live)`
  );
}

await checkHealth();
await checkSignInPage();
await checkSignedOutGate();
await checkRedirects();
await checkRemovedAndDormant();

const width = Math.max(...results.map((r) => r.name.length));
for (const r of results) {
  console.info(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(width)}  ${r.detail}`);
}
const failed = results.filter((r) => !r.ok).length;
console.info(`\n${BASE}: ${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
