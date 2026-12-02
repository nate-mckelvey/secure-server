/**
 * packages/shared/src/spend-ceilings.test.ts
 *
 * R2 — unit tests for the spend-ceilings module: strictly-greater-than
 * boundary semantics, warn vs hard verdicts, unconfigured-agent default
 * resolution (config → env → builtin), config parsing (malformed entries
 * skipped, never throws), and loader fail-safety.
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CEILING_STOP_USER_MESSAGE,
  DEFAULT_INVOCATION_CEILING_USD,
  buildCeilingExceededError,
  evaluateSpendCeiling,
  isUsdString,
  loadSpendCeilingsConfig,
  parseAgentCeilingEntry,
  parseSpendCeilingsConfig,
  resolveAgentCeiling,
  type SpendCeilingsConfig,
} from './spend-ceilings';
import { __resetClientConfigCacheForTests } from './client-config';

afterEach(() => {
  __resetClientConfigCacheForTests();
});

function configWith(agents: unknown[], extra: Record<string, unknown> = {}): SpendCeilingsConfig {
  return parseSpendCeilingsConfig({ spendCeilings: { agents, ...extra } });
}

describe('evaluateSpendCeiling — boundary semantics', () => {
  const ceiling = { hardCapUsd: '0.05', softWarnUsd: '0.04' };

  it('a run costing EXACTLY the hard cap passes (strictly greater-than)', () => {
    expect(evaluateSpendCeiling(0.05, ceiling)).toBe('soft_warn'); // above soft, at hard
  });

  it('a run strictly above the hard cap is stopped', () => {
    expect(evaluateSpendCeiling(0.050000001, ceiling)).toBe('hard_exceeded');
    expect(evaluateSpendCeiling(1.5, ceiling)).toBe('hard_exceeded');
  });

  it('a run costing EXACTLY the soft threshold passes clean', () => {
    expect(evaluateSpendCeiling(0.04, ceiling)).toBe('ok');
  });

  it('a run strictly above soft but at-or-below hard warns', () => {
    expect(evaluateSpendCeiling(0.045, ceiling)).toBe('soft_warn');
  });

  it('below both thresholds is ok', () => {
    expect(evaluateSpendCeiling(0.001, ceiling)).toBe('ok');
  });

  it('no soft threshold → only the hard cap matters', () => {
    const hardOnly = { hardCapUsd: '0.05', softWarnUsd: null };
    expect(evaluateSpendCeiling(0.049, hardOnly)).toBe('ok');
    expect(evaluateSpendCeiling(0.051, hardOnly)).toBe('hard_exceeded');
  });

  it('never throws on garbage cost — zero/negative/NaN/Infinity are ok (fail-open: a parse bug must never block chat)', () => {
    expect(evaluateSpendCeiling(0, ceiling)).toBe('ok');
    expect(evaluateSpendCeiling(-1, ceiling)).toBe('ok');
    expect(evaluateSpendCeiling(Number.NaN, ceiling)).toBe('ok');
    expect(evaluateSpendCeiling(Number.POSITIVE_INFINITY, ceiling)).toBe('ok');
  });

  it('never throws on a garbage ceiling — unparseable hard cap cannot stop a run', () => {
    expect(evaluateSpendCeiling(5, { hardCapUsd: 'wat', softWarnUsd: null })).toBe('ok');
  });
});

describe('resolveAgentCeiling — unconfigured-agent defaults', () => {
  it('returns the agent entry when configured', () => {
    const config = configWith([
      { slug: 'client-orchestrator', hardCapUsd: '0.25', softWarnUsd: '0.10', timeoutMs: 120000 },
    ]);
    const r = resolveAgentCeiling('client-orchestrator', config, {});
    expect(r).toEqual({
      hardCapUsd: '0.25',
      softWarnUsd: '0.10',
      timeoutMs: 120000,
      source: 'agent_config',
    });
  });

  it("an agent's code default beats the portal-wide defaults, and its config entry beats both", () => {
    const code = { hardCapUsd: '0.03', softWarnUsd: '0.025', timeoutMs: 60000 };
    const wideDefaults = configWith([], { defaultPerInvocationUsd: '0.50' });
    expect(resolveAgentCeiling('invoice-reviewer', wideDefaults, {}, code)).toEqual({
      ...code,
      source: 'code_default',
    });

    const withEntry = configWith([
      {
        slug: 'invoice-reviewer',
        hardCapUsd: '0.10',
        softWarnUsd: null,
        timeoutMs: null,
      },
    ]);
    expect(resolveAgentCeiling('invoice-reviewer', withEntry, {}, code)).toMatchObject({
      hardCapUsd: '0.10',
      source: 'agent_config',
    });
  });

  it('falls back to the config-level default for unlisted agents', () => {
    const config = configWith([], { defaultPerInvocationUsd: '0.50' });
    const r = resolveAgentCeiling('unlisted', config, {});
    expect(r.hardCapUsd).toBe('0.50');
    expect(r.source).toBe('client_default');
    expect(r.softWarnUsd).toBeNull();
  });

  it('falls back to env DEVJOCK_DEFAULT_INVOCATION_CEILING_USD next', () => {
    const config = configWith([]);
    const r = resolveAgentCeiling('unlisted', config, {
      DEVJOCK_DEFAULT_INVOCATION_CEILING_USD: '2.50',
    });
    expect(r.hardCapUsd).toBe('2.50');
    expect(r.source).toBe('env_default');
  });

  it('ignores a malformed env value and lands on the builtin $1.00', () => {
    const config = configWith([]);
    const r = resolveAgentCeiling('unlisted', config, {
      DEVJOCK_DEFAULT_INVOCATION_CEILING_USD: 'free please',
    });
    expect(r.hardCapUsd).toBe(DEFAULT_INVOCATION_CEILING_USD);
    expect(r.source).toBe('builtin_default');
  });

  it('there is ALWAYS a hard ceiling (empty config, empty env)', () => {
    const r = resolveAgentCeiling('anything', configWith([]), {});
    expect(Number(r.hardCapUsd)).toBeGreaterThan(0);
  });
});

describe('parseAgentCeilingEntry / parseSpendCeilingsConfig', () => {
  it('accepts a full valid entry', () => {
    const result = parseAgentCeilingEntry(
      { slug: 'a', hardCapUsd: '0.05', softWarnUsd: '0.04', timeoutMs: 60000 },
      0
    );
    expect('entry' in result && result.entry.slug).toBe('a');
  });

  it('rejects soft > hard', () => {
    const result = parseAgentCeilingEntry(
      { slug: 'a', hardCapUsd: '0.05', softWarnUsd: '0.06' },
      0
    );
    expect('error' in result && result.error).toMatch(/softWarnUsd must not exceed/);
  });

  it('rejects numeric (non-string) dollar figures — exact-decimal-string doctrine', () => {
    const result = parseAgentCeilingEntry({ slug: 'a', hardCapUsd: 0.05 }, 0);
    expect('error' in result).toBe(true);
  });

  it('skips malformed entries but keeps well-formed ones (never throws)', () => {
    const config = configWith([
      { slug: 'good', hardCapUsd: '0.10' },
      { slug: '', hardCapUsd: '0.10' },
      { slug: 'dupe', hardCapUsd: '0.10' },
      { slug: 'dupe', hardCapUsd: '0.20' },
      'not-an-object',
    ]);
    expect(Array.from(config.agents.keys())).toEqual(['good', 'dupe']);
    expect(config.agents.get('dupe')?.hardCapUsd).toBe('0.10');
    expect(config.errors.length).toBe(3);
  });

  it('missing spendCeilings block is a valid dormant state (no errors)', () => {
    const config = parseSpendCeilingsConfig({ client: { name: 'X' } });
    expect(config.agents.size).toBe(0);
    expect(config.errors).toEqual([]);
    expect(config.monthlyBudgetUsd).toBeNull();
  });

  it('parses monthlyBudgetUsd and flags malformed values', () => {
    expect(configWith([], { monthlyBudgetUsd: '150' }).monthlyBudgetUsd).toBe('150');
    const bad = configWith([], { monthlyBudgetUsd: -3 });
    expect(bad.monthlyBudgetUsd).toBeNull();
    expect(bad.errors.some((e) => e.includes('monthlyBudgetUsd'))).toBe(true);
  });

  it('totally garbage top-level shapes never throw', () => {
    expect(parseSpendCeilingsConfig(null).agents.size).toBe(0);
    expect(parseSpendCeilingsConfig('wat').agents.size).toBe(0);
    expect(parseSpendCeilingsConfig({ spendCeilings: [1, 2] }).errors.length).toBe(1);
    expect(parseSpendCeilingsConfig({ spendCeilings: { agents: 'wat' } }).errors.length).toBe(1);
  });
});

describe('loadSpendCeilingsConfig — fail-safe loader', () => {
  it('reads a real file and caches per-process (default path only)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ceilings-'));
    const path = join(dir, 'client.config.json');
    writeFileSync(
      path,
      JSON.stringify({
        spendCeilings: {
          defaultPerInvocationUsd: '0.75',
          agents: [{ slug: 'x', hardCapUsd: '0.10' }],
        },
      })
    );
    const config = loadSpendCeilingsConfig({ configPath: path });
    expect(config.defaultPerInvocationUsd).toBe('0.75');
    expect(config.agents.get('x')?.hardCapUsd).toBe('0.10');
    expect(config.errors).toEqual([]);
  });

  it('unreadable file → empty config with an error, never a throw', () => {
    const config = loadSpendCeilingsConfig({ configPath: 'Z:/does/not/exist.json' });
    expect(config.agents.size).toBe(0);
    expect(config.errors.length).toBe(1);
  });

  it('the in-repo client.config.json parses cleanly via the default search', () => {
    const config = loadSpendCeilingsConfig();
    expect(config.errors).toEqual([]);
  });
});

describe('user-facing strings', () => {
  it('the stop message says ceilings, receipts, and no follow-up actions', () => {
    expect(CEILING_STOP_USER_MESSAGE).toMatch(/spend ceiling/);
    expect(CEILING_STOP_USER_MESSAGE).toMatch(/no follow-up actions/);
    expect(CEILING_STOP_USER_MESSAGE).toMatch(/Usage page/);
  });

  it('the ledger error string carries agent, cost, cap, and source', () => {
    const s = buildCeilingExceededError({
      agentSlug: 'client-orchestrator',
      costUsd: 1.23456789,
      hardCapUsd: '1.00',
      source: 'builtin_default',
    });
    expect(s).toContain('[CEILING_EXCEEDED]');
    expect(s).toContain('client-orchestrator');
    expect(s).toContain('$1.23456789');
    expect(s).toContain('$1.00');
    expect(s).toContain('builtin_default');
  });
});

describe('isUsdString', () => {
  it('accepts positive decimal strings, rejects everything else', () => {
    expect(isUsdString('1.00')).toBe(true);
    expect(isUsdString('0.0001')).toBe(true);
    expect(isUsdString('150')).toBe(true);
    expect(isUsdString('0')).toBe(false);
    expect(isUsdString('-1')).toBe(false);
    expect(isUsdString('1e3')).toBe(false);
    expect(isUsdString(1)).toBe(false);
    expect(isUsdString(null)).toBe(false);
    expect(isUsdString('$1.00')).toBe(false);
  });
});
