/**
 * standalone-upgrade.test.ts — S183 regression guard for the Next 16 +
 * @sentry/nextjs v10 standalone-instrumentation upgrade.
 *
 * These are deliberately TEXT assertions over the config files (not module
 * execution): they're fast, deterministic, and lock the exact knobs that, if
 * silently reverted, reproduce the f529923 / S164 ~12-min prod outage (the
 * standalone server crashing at instrumentation-hook init because
 * `require-in-the-middle` wasn't traced into `.next/standalone`).
 *
 * The authoritative runtime proof is the isolated standalone smoke in
 * .github/workflows/ci.yml; this file guards the *inputs* to that build so a
 * careless edit fails a fast unit test instead of CI minutes later (or prod).
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));
const read = (rel: string): string => readFileSync(here(rel), 'utf8');

describe('S183 Next16/Sentry-v10 standalone upgrade guard', () => {
  describe('next.config.js — standalone bundling fix', () => {
    const cfg = read('./next.config.js');

    it('keeps output: standalone', () => {
      expect(cfg).toMatch(/output:\s*'standalone'/);
    });

    it('externalizes the OTel/Sentry require-hook deps so they trace into the standalone bundle', () => {
      expect(cfg).toContain('serverExternalPackages');
      for (const pkg of [
        'require-in-the-middle',
        'import-in-the-middle',
        '@opentelemetry/instrumentation',
      ]) {
        expect(cfg).toContain(pkg);
      }
    });

    it('drops the @sentry/nextjs options removed in v9 (hideSourceMaps, dryRun)', () => {
      // Both were removed from SentryBuildOptions in v9; leaving them would not
      // type-error in JS but would silently no-op + signal a stale config.
      expect(cfg).not.toMatch(/hideSourceMaps:/);
      expect(cfg).not.toMatch(/dryRun:/);
    });

    it('uses the v10 webpack.treeshake.removeDebugLogging (not the deprecated disableLogger)', () => {
      expect(cfg).toMatch(/removeDebugLogging:\s*true/);
      expect(cfg).not.toMatch(/disableLogger:/);
    });
  });

  describe('package.json — versions + bundler', () => {
    const pkg = JSON.parse(read('./package.json')) as {
      dependencies: Record<string, string>;
      scripts: Record<string, string>;
    };

    it('pins Next.js 16.x', () => {
      expect(pkg.dependencies.next).toMatch(/^\^?16\./);
    });

    it('pins @sentry/nextjs 10.x', () => {
      expect(pkg.dependencies['@sentry/nextjs']).toMatch(/^\^?10\./);
    });

    it('builds with the Webpack bundler (not Turbopack) to keep require-in-the-middle traced', () => {
      // Next 16 defaults `next build` to Turbopack, whose content-addressed
      // chunking is what failed to trace require-in-the-middle at S164.
      expect(pkg.scripts.build).toContain('--webpack');
    });
  });

  describe('instrumentation files', () => {
    it('instrumentation.ts re-exports onRequestError (v10 server-error capture)', () => {
      const instr = read('./instrumentation.ts');
      expect(instr).toMatch(/export\s+const\s+onRequestError\s*=\s*Sentry\.captureRequestError/);
      expect(instr).toMatch(/register\s*\(\s*\)/);
    });

    it('client init lives in instrumentation-client.ts (v10 convention), not the legacy file', () => {
      expect(existsSync(here('./instrumentation-client.ts'))).toBe(true);
      expect(existsSync(here('./sentry.client.config.ts'))).toBe(false);
    });

    it('has a global-error boundary that reports React-render errors to Sentry', () => {
      expect(existsSync(here('./app/global-error.tsx'))).toBe(true);
      const ge = read('./app/global-error.tsx');
      expect(ge).toMatch(/Sentry\.captureException/);
    });
  });
});
