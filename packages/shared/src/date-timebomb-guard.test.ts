/**
 * date-timebomb-guard.test.ts — S289
 *
 * A durable, repo-wide regression GUARD against the date "time-bomb" test
 * class.
 *
 * THE BUG CLASS: a test fixture carries a HARDCODED FUTURE date literal and the
 * production code-under-test compares it against the LIVE wall clock
 * (`new Date()` / `Date.now()`) with NO frozen timer. The test passes until
 * real time crosses that instant, then fails CI DETERMINISTICALLY — on `main`
 * AND on every open PR — regardless of what the PR changed. S276 hit exactly
 * this (a trusted-device fixture expired at noon 2026-06-16 and reddened a
 * docs-only PR). S276 swept the corpus and froze the only two genuine bombs
 * (user-trusted-devices.test.ts, issue-mcp-api-key.test.ts). S289 re-swept
 * repo-wide (found zero new bombs) and adds THIS guard so the class cannot
 * silently return.
 *
 * THE RULE (deterministic — the guard reads NO live clock, so it can never
 * itself become a time-bomb): a `*.test.ts` / `*.test.tsx` file MUST NOT carry
 * an absolute date literal dated strictly AFTER the pinned GUARD_HORIZON_YEAR
 * unless it EITHER
 *   (a) freezes the clock (`vi.useFakeTimers` / `vi.setSystemTime` present in
 *       the file) — the canonical S276 fix, which makes the literal classify
 *       deterministically forever, OR
 *   (b) is on the explicit ALLOWLIST below, each entry justified as SAFE (the
 *       literal is a pure MOCK / passthrough value never compared to the live
 *       clock).
 *
 * WHY "far-future literal + no frozen clock" is the right low-false-positive
 * target (the date-timebomb audit rule): a genuine bomb
 * needs a HARDCODED (not relative) future literal AND a live-clock comparison
 * in the code-under-test AND no frozen clock. The repo's pervasive
 * injected-`now` / SQL-`NOW()` / mocked-discriminant patterns make same-YEAR
 * near-term fixtures (e.g. the +90-day unsubscribe windows dated 2026-08)
 * structurally safe AND, if they ever did regress, LOUD-FAST (they detonate
 * within months and are diagnosed immediately, exactly how S276's was). The
 * genuinely dangerous shape is the SILENT, long-fuse FAR-future literal that
 * nobody notices drifting. So the guard flags only literals strictly beyond
 * the pinned horizon and exempts frozen suites — forcing every NEW far-future
 * literal to a conscious choice: freeze the clock, or document why it is a
 * pure non-compared value.
 *
 * MAINTENANCE: bump GUARD_HORIZON_YEAR to the current development year each
 * January. Leaving it LOW only ADDS (safe) false-positives that force a
 * freeze/allowlist — it can NEVER go blind to a future bomb. To satisfy a new
 * far-future-literal failure: prefer freezing the clock (see
 * user-trusted-devices.test.ts / issue-mcp-api-key.test.ts for the canonical
 * `vi.useFakeTimers({ now: NOW, toFake: ['Date'] })` + `afterEach`
 * `vi.useRealTimers()` shape); only allowlist when the literal is provably a
 * pure mock/passthrough value never compared to the live clock.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { describe, it, expect } from 'vitest';

/**
 * Pinned horizon. The guard reads NO live clock (else it would itself be a
 * time-bomb); any absolute literal dated strictly after this year is treated
 * as "far future". Bump to the current dev year each January (see MAINTENANCE
 * note above). Under-bumping is fail-safe (extra false-positives that force a
 * freeze/allowlist), never fail-open.
 */
const GUARD_HORIZON_YEAR = 2026;

/** Directory names never descended into during the repo walk. */
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.next',
  '.git',
  '.claude',
  '.turbo',
  'coverage',
]);

/**
 * Files that legitimately carry a far-future literal that is NEVER compared to
 * the live clock — a pure MOCK return / passthrough field. Verified S289.
 * Keys are repo-root-relative, POSIX-separated paths. The allowlist-liveness
 * test below deletes-by-failing any entry that no longer exists OR no longer
 * needs allowlisting (e.g. it grew a clock freeze).
 */
// No current entries — the five upstream connect-token gate suites that needed
// allowlisting were removed with the connection-hub subsystem. Add entries
// here (path → one-line justification) only when a suite provably has no
// live-clock comparator on the mocked path.
const ALLOWLIST: Record<string, string> = {};

/** A frozen clock anywhere in the file exempts it (the S276 canonical fix). */
const FROZEN_RE = /vi\s*\.\s*(useFakeTimers|setSystemTime)/;

/**
 * Absolute date-literal forms whose YEAR we extract:
 *   - ISO/string:  new Date('YYYY-MM…') / new Date("YYYY/MM…") / backtick
 *   - numeric:     new Date(YYYY, M, …)   (two+ numeric args)
 * Relative/computed dates (new Date(NOW.getTime() + …), Date.now() + N) carry
 * no 4-digit-year-then-separator literal here, so they are correctly ignored.
 */
const ISO_LITERAL_RE = /new\s+Date\(\s*['"`](\d{4})[-/]\d{2}/;
const NUM_LITERAL_RE = /new\s+Date\(\s*(\d{4})\s*,/;

export interface TimebombViolation {
  line: number;
  year: number;
  snippet: string;
}

/**
 * PURE scanner — the load-bearing logic, exercised directly by the self-tests
 * below with synthetic source (so a "planted bomb" is only ever an in-memory
 * string, never a real file the live repo scan would itself flag).
 *
 * Returns the far-future absolute date literals in `source` that would make it
 * a time-bomb. Returns [] when the file freezes the clock (exempt) or carries
 * no literal dated after GUARD_HORIZON_YEAR.
 */
export function scanSourceForTimebombs(source: string): TimebombViolation[] {
  if (FROZEN_RE.test(source)) return [];
  const violations: TimebombViolation[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const re of [ISO_LITERAL_RE, NUM_LITERAL_RE]) {
      const m = re.exec(line);
      if (!m) continue;
      const year = Number(m[1]);
      if (Number.isFinite(year) && year > GUARD_HORIZON_YEAR) {
        violations.push({ line: i + 1, year, snippet: line.trim().slice(0, 120) });
      }
    }
  }
  return violations;
}

function findRepoRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 30; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('date-timebomb-guard: could not locate repo root (pnpm-workspace.yaml)');
}

const TEST_FILE_RE = /\.test\.tsx?$/;

function collectTestFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: string): void => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(abs, entry.name));
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        out.push(relative(root, join(abs, entry.name)).split('\\').join('/'));
      }
    }
  };
  walk(root);
  return out.sort();
}

const REPO_ROOT = findRepoRoot();
const SELF_REL = relative(REPO_ROOT, __filename).split('\\').join('/');

describe('date time-bomb guard — repo-wide invariant', () => {
  it('no unfrozen, unallowlisted *.test.ts(x) carries a far-future date literal', () => {
    const files = collectTestFiles(REPO_ROOT);
    // Sanity: the walk actually found the corpus (guards against a broken root
    // resolution silently scanning nothing → vacuously green).
    expect(files.length).toBeGreaterThan(100);

    const offenders: string[] = [];
    for (const rel of files) {
      if (rel === SELF_REL) continue; // never flag this guard's own source
      if (rel in ALLOWLIST) continue;
      const violations = scanSourceForTimebombs(readFileSync(join(REPO_ROOT, rel), 'utf8'));
      for (const v of violations) {
        offenders.push(`  ${rel}:${v.line} → year ${v.year}  «${v.snippet}»`);
      }
    }

    expect(
      offenders,
      offenders.length === 0
        ? ''
        : `Found ${offenders.length} potential date time-bomb literal(s) dated after ${GUARD_HORIZON_YEAR} ` +
            `in unfrozen, unallowlisted test files. FREEZE the clock ` +
            `(vi.useFakeTimers({ now: NOW, toFake: ['Date'] }) + afterEach vi.useRealTimers()), ` +
            `or — only if the literal is a pure mock/passthrough never compared to the live clock — ` +
            `add it to ALLOWLIST in ${SELF_REL} with a one-line justification. ` +
            `See the date-timebomb rule above.\n${offenders.join('\n')}`
    ).toEqual([]);
  });

  it('the ALLOWLIST is live: every entry still exists and still needs allowlisting', () => {
    for (const rel of Object.keys(ALLOWLIST)) {
      const abs = join(REPO_ROOT, rel);
      expect(existsSync(abs), `ALLOWLIST entry no longer exists — remove it: ${rel}`).toBe(true);
      const stillFlagged = scanSourceForTimebombs(readFileSync(abs, 'utf8')).length > 0;
      expect(
        stillFlagged,
        `ALLOWLIST entry no longer carries a far-future literal in an unfrozen file ` +
          `(it was frozen or the literal was removed) — delete the stale entry: ${rel}`
      ).toBe(true);
    }
  });
});

describe('date time-bomb guard — the scanner catches a planted bomb and clears safe shapes', () => {
  it('FLAGS a far-future ISO literal in an unfrozen file', () => {
    const planted = [
      "import { it, expect } from 'vitest';",
      "it('classifies an active token', () => {",
      "  const row = { expiresAt: new Date('2031-09-01T00:00:00.000Z') };",
      "  expect(classify(row)).toBe('ok');",
      '});',
    ].join('\n');
    const v = scanSourceForTimebombs(planted);
    expect(v).toHaveLength(1);
    expect(v[0]!.year).toBe(2031);
    expect(v[0]!.line).toBe(3);
  });

  it('FLAGS the numeric far-future form new Date(YYYY, M, D)', () => {
    expect(scanSourceForTimebombs('const d = new Date(2030, 0, 1);')).toHaveLength(1);
  });

  it('does NOT flag a far-future literal when the suite freezes the clock', () => {
    const frozen = [
      "beforeEach(() => { vi.useFakeTimers({ now: NOW, toFake: ['Date'] }); });",
      "const FUTURE = new Date('2031-01-01T00:00:00.000Z');",
    ].join('\n');
    expect(scanSourceForTimebombs(frozen)).toEqual([]);
  });

  it('does NOT flag a horizon-or-earlier literal (same-year or past)', () => {
    expect(scanSourceForTimebombs("const d = new Date('2026-08-14T12:00:00.000Z');")).toEqual([]);
    expect(scanSourceForTimebombs("const d = new Date('2020-01-01');")).toEqual([]);
    expect(scanSourceForTimebombs('const d = new Date(2026, 11, 31);')).toEqual([]);
  });

  it('does NOT flag a relative/computed future date (self-anchoring)', () => {
    expect(
      scanSourceForTimebombs('const FUTURE = new Date(NOW.getTime() + 365 * 24 * 60 * 60 * 1000);')
    ).toEqual([]);
    expect(scanSourceForTimebombs('const t = Date.now() + 90 * 86_400_000;')).toEqual([]);
  });

  it('does NOT mistake a 13-digit epoch-ms argument for a 4-digit year', () => {
    expect(scanSourceForTimebombs('const d = new Date(1924905600000);')).toEqual([]);
  });
});
