/**
 * apps/web/lib/credentials-auth/edge-split-guard.test.ts
 *
 * S255 Path PE-2 — DURABLE source-scan guard for the S10 edge/node auth
 * split. The Credentials provider needs the DB (mysql2) + bcryptjs inside
 * authorize(); both are Node-only. If anyone ever composes it in (or
 * imports any node-only credentials module from) the edge-safe
 * auth.config.ts that middleware bundles, the Edge Runtime build breaks —
 * the S164-class prod-500 failure mode. CI + local `next start` did NOT
 * catch S164; this test makes the rule fail loud at unit-test time.
 *
 * Also pins the dormancy seam locations:
 *   - auth.ts composes the provider list via buildCredentialsProviderList
 *   - middleware.ts keeps importing './auth.config' (never './auth')
 *   - the signin page renders the credentials form ONLY behind
 *     isCredentialsLoginEnabled()
 *
 * cwd-robust file resolution: CI runs
 * vitest from the repo root; local `--filter` runs from apps/web.
 */

import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function readWebFile(relFromAppsWeb: string): string {
  const candidates = [
    resolve(process.cwd(), 'apps/web', relFromAppsWeb), // repo root
    resolve(process.cwd(), relFromAppsWeb), // apps/web package dir
    resolve(__dirname, '../..', relFromAppsWeb), // relative to this test file
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8');
  }
  throw new Error(`edge-split-guard: could not locate ${relFromAppsWeb} (cwd=${process.cwd()})`);
}

/**
 * Extract every module specifier the file can load at runtime: static
 * `import ... from 'x'`, side-effect `import 'x'`, `export ... from 'x'`,
 * dynamic `import('x')`, and `require('x')`. Comments mentioning a module
 * name (e.g. the S10 header explaining WHY mysql2 must stay out) are NOT
 * imports and must not trip the guard.
 */
function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /(?:^|\n)\s*import\s+[^'"]*?from\s+['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+[^'"]*?from\s+['"]([^'"]+)['"]/g,
    /import\(\s*['"]([^'"]+)['"]\s*\)/g,
    /require\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) {
      specifiers.push(match[1]!);
    }
  }
  return specifiers;
}

describe('edge-split guard — auth.config.ts stays edge-safe (S10 / S164 class)', () => {
  it('auth.config.ts IMPORTS no credentials / bcrypt / db modules', () => {
    const specifiers = extractImportSpecifiers(readWebFile('auth.config.ts'));
    for (const spec of specifiers) {
      expect(spec).not.toContain('credentials'); // provider + the credentials-auth family
      expect(spec).not.toContain('set-password'); // S299 set-password core (Node-only via its prod deps)
      expect(spec).not.toContain('bcrypt'); // bcryptjs or native — neither, ever
      expect(spec).not.toContain('@client/db');
      expect(spec).not.toContain('mysql2');
    }
    // Sanity: the scanner actually saw the real imports (guard can't
    // silently pass on a regex drift).
    expect(specifiers).toContain('next-auth/providers/google');
  });

  it('middleware.ts builds its auth wrapper from ./auth.config, never ./auth', () => {
    const source = readWebFile('middleware.ts');
    expect(source).toMatch(/from\s+'\.\/auth\.config'/);
    expect(source).not.toMatch(/from\s+'\.\/auth'(?!\.)/);
    expect(source).not.toContain('credentials-auth');
  });

  it('auth.ts (node runtime) is where the Credentials provider composes', () => {
    const source = readWebFile('auth.ts');
    expect(source).toContain('buildCredentialsProviderList');
    expect(source).toMatch(
      /providers:\s*\[\.\.\.authConfig\.providers,\s*\.\.\.buildCredentialsProviderList\(\)\]/
    );
  });
});

describe('signin-page dormancy — credentials form only behind the flag', () => {
  it('page.tsx gates the credentials form on isCredentialsLoginEnabled()', () => {
    const source = readWebFile('app/auth/signin/page.tsx');
    expect(source).toContain('isCredentialsLoginEnabled');
    // The password input exists ONLY inside the flag conditional.
    expect(source).toMatch(/credentialsEnabled\s*\?/);
    const passwordInputIndex = source.indexOf('name="password"');
    const conditionalIndex = source.indexOf('credentialsEnabled ?');
    expect(passwordInputIndex).toBeGreaterThan(conditionalIndex);
    expect(conditionalIndex).toBeGreaterThan(-1);
  });

  it('the Google sign-in form is unconditional (untouched when the flag is off)', () => {
    const source = readWebFile('app/auth/signin/page.tsx');
    expect(source).toContain("signIn('google'");
  });
});
