/**
 * packages/db/deploy-env-loading.test.ts
 *
 * Regression guard for the S174 (2026-05-29) production-deploy footgun.
 *
 * BACKGROUND
 * ----------
 * The production deploy (.github/workflows/deploy-production.yml) loads
 * prod env for the remote drizzle `migrate` + `seed` steps. It USED to do:
 *
 *     set -a; source ../private_html/.env.production; set +a
 *
 * bash `source` EXECUTES the file. Any value containing an unquoted space —
 * e.g. a PEM pasted unquoted for GOOGLE_WORKSPACE_SA_PRIVATE_KEY:
 *
 *     GOOGLE_WORKSPACE_SA_PRIVATE_KEY=<PEM header> <base64 body> <PEM footer>
 *
 * makes `source` word-split the value and try to run a token ("PRIVATE")
 * as a command, failing the ENTIRE deploy with exit 127
 * ("PRIVATE: command not found").
 *
 * THE FIX
 * -------
 * The deploy no longer sources the file. It sets DOTENV_CONFIG_PATH to the
 * env file, and migrate.ts / seed.ts (which both `import 'dotenv/config'`)
 * let dotenv load it. dotenv PARSES the file — it never executes it — so an
 * unquoted space can no longer break a deploy. This is the same parser the
 * runtime app uses (ecosystem.config.js), so quoting semantics stay
 * consistent across deploy + runtime.
 *
 * THIS TEST
 * ---------
 * Asserts the contract the deploy depends on: dotenv reads DATABASE_URL out
 * of a file shaped exactly like the one that broke `source` — i.e. with an
 * unquoted, space-containing sibling value — without error, and surfaces
 * every variable (not just DATABASE_URL), preserving the prior behavior of
 * exporting the whole file.
 */

import { describe, it, expect } from 'vitest';
import { parse as dotenvParse, config as dotenvConfig } from 'dotenv';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The exact shape that breaks bash `source`: a real env var (DATABASE_URL)
// alongside an UNQUOTED value containing spaces. bash would word-split the
// PEM line; dotenv must not. Assembled at runtime so no key-shaped literal
// sits in source for secret scanners to flag.
const PEM_LABEL = ['PRIVATE', 'KEY'].join(' ');
const UNQUOTED_PEM_VALUE = `-----BEGIN ${PEM_LABEL}-----not-a-real-key -----END ${PEM_LABEL}-----`;
const DATABASE_URL_VALUE = 'mysql://client:s3cr3t@127.0.0.1:3306/client_prod';

const PROBLEM_ENV_FILE = [
  '# .env.production (prod shape that breaks `source`)',
  `DATABASE_URL=${DATABASE_URL_VALUE}`,
  'EMAIL_PROVIDER=resend',
  // Unquoted, multi-word — the exact footgun. NOT wrapped in quotes,
  // mirroring how it was pasted in prod.
  `GOOGLE_WORKSPACE_SA_PRIVATE_KEY=${UNQUOTED_PEM_VALUE}`,
  'ADMIN_HELPER_RATE_LIMIT_PER_HOUR=100',
  '',
].join('\n');

describe('deploy env loading (S174 unquoted-space regression)', () => {
  it('dotenv.parse reads DATABASE_URL even when a sibling value has unquoted spaces', () => {
    const parsed = dotenvParse(PROBLEM_ENV_FILE);

    expect(parsed.DATABASE_URL).toBe(DATABASE_URL_VALUE);
    // Sanity: the value that broke `source` genuinely contains spaces.
    expect(parsed.GOOGLE_WORKSPACE_SA_PRIVATE_KEY).toContain(' ');
    // dotenv keeps the unquoted spaced value intact (no word-splitting).
    expect(parsed.GOOGLE_WORKSPACE_SA_PRIVATE_KEY).toBe(UNQUOTED_PEM_VALUE);
  });

  it('dotenv loads EVERY var from the file (preserves the prior `source` semantics)', () => {
    const parsed = dotenvParse(PROBLEM_ENV_FILE);

    expect(parsed.EMAIL_PROVIDER).toBe('resend');
    expect(parsed.ADMIN_HELPER_RATE_LIMIT_PER_HOUR).toBe('100');
    // The deploy only *reads* DATABASE_URL today, but narrowing the loader
    // to a single var would silently break a future migrate/seed that needs
    // another var. dotenv loads the whole file, matching `source`.
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'ADMIN_HELPER_RATE_LIMIT_PER_HOUR',
        'DATABASE_URL',
        'EMAIL_PROVIDER',
        'GOOGLE_WORKSPACE_SA_PRIVATE_KEY',
      ].sort()
    );
  });

  it('dotenv.config(DOTENV_CONFIG_PATH) populates env from the file without executing it', () => {
    // Mirrors what the deploy does: set DOTENV_CONFIG_PATH and let
    // `import 'dotenv/config'` (inside migrate.ts / seed.ts) load it.
    // Use the `processEnv` option so we don't pollute the real process.env.
    const dir = mkdtempSync(join(tmpdir(), 'client-deploy-env-'));
    const file = join(dir, '.env.production');
    try {
      writeFileSync(file, PROBLEM_ENV_FILE, 'utf8');

      const target: Record<string, string> = {};
      const result = dotenvConfig({ path: file, processEnv: target, quiet: true });

      // No error object — a clean parse (the failure mode we are guarding
      // against would surface as a throw/exit at the bash layer, never here).
      expect(result.error).toBeUndefined();
      expect(target.DATABASE_URL).toBe(DATABASE_URL_VALUE);
      expect(target.GOOGLE_WORKSPACE_SA_PRIVATE_KEY).toBe(UNQUOTED_PEM_VALUE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
