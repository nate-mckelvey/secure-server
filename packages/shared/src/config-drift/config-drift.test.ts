/**
 * packages/shared/src/config-drift/config-drift.test.ts
 *
 * Config-drift tripwire (R6) — unit coverage for the pure differ, the
 * projections, the deps-injected runner, and the client.config.json loader
 * (including the well-formedness of THIS repo's own pinned expectations).
 * No network, no DB.
 */

import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { findClientConfigPath } from '../client-config';
import {
  loadExpectedAgentConfigs,
  parseExpectedAgentEntry,
  type ExpectedAgentConfig,
  type LiveAgentConfig,
  type LivePromptBody,
} from './expected-config';
import { projectLiveAgentConfig, projectLivePromptBody } from './project';
import { diffAgentConfig } from './diff';
import { checkAgentConfigDrift, CONSECUTIVE_UNREADABLE_BREAKER } from './runner';

// ── Fixtures ─────────────────────────────────────────────────────────────────

function expectation(overrides: Partial<ExpectedAgentConfig> = {}): ExpectedAgentConfig {
  return {
    agentId: 399,
    slug: 'client-ops-orchestrator',
    expectedModelName: 'claude-sonnet-latest',
    expectedPromptIds: [700, 701],
    expectedToolNames: ['ClientPortal__lookup', 'describe_images'],
    requiredPromptMarkers: [],
    ...overrides,
  };
}

function liveConfig(overrides: Partial<LiveAgentConfig> = {}): LiveAgentConfig {
  return {
    agentId: 399,
    modelName: 'claude-sonnet-latest',
    promptIds: [700, 701],
    toolNames: ['ClientPortal__lookup', 'describe_images'],
    ...overrides,
  };
}

function writeConfigFile(devjock: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'config-drift-test-'));
  const path = join(dir, 'client.config.json');
  writeFileSync(path, JSON.stringify({ client: { name: 'T' }, devjock }), 'utf8');
  return path;
}

// ── diffAgentConfig ──────────────────────────────────────────────────────────

describe('diffAgentConfig', () => {
  it('matching config produces zero findings', () => {
    const result = diffAgentConfig(expectation(), liveConfig(), []);
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
  });

  it('null live config → single agent_unreadable finding, nothing else checked', () => {
    const result = diffAgentConfig(expectation(), null, []);
    expect(result.ok).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.kind).toBe('agent_unreadable');
  });

  it('null modelName → agent_unreadable (read_agent_blueprint gave no usable config)', () => {
    const result = diffAgentConfig(expectation(), liveConfig({ modelName: null }), []);
    expect(result.findings.map((f) => f.kind)).toEqual(['agent_unreadable']);
  });

  it('model swap → model_mismatch naming both models', () => {
    const result = diffAgentConfig(expectation(), liveConfig({ modelName: 'openai/gpt-5.5' }), []);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.kind).toBe('model_mismatch');
    expect(result.findings[0]?.detail).toContain('claude-sonnet-latest');
    expect(result.findings[0]?.detail).toContain('openai/gpt-5.5');
  });

  it('detached tool AND unexpected added tool are both reported', () => {
    const result = diffAgentConfig(
      expectation(),
      liveConfig({ toolNames: ['describe_images', 'rogue_tool'] }),
      []
    );
    const kinds = result.findings.map((f) => f.kind).sort();
    expect(kinds).toEqual(['tool_added', 'tool_detached']);
    expect(result.findings.find((f) => f.kind === 'tool_detached')?.detail).toContain(
      'ClientPortal__lookup'
    );
    expect(result.findings.find((f) => f.kind === 'tool_added')?.detail).toContain('rogue_tool');
  });

  it('tool order does not matter', () => {
    const result = diffAgentConfig(
      expectation(),
      liveConfig({ toolNames: ['describe_images', 'ClientPortal__lookup'] }),
      []
    );
    expect(result.ok).toBe(true);
  });

  it('missing expected prompt id → prompt_detached listing live prompts', () => {
    const result = diffAgentConfig(expectation(), liveConfig({ promptIds: [700] }), []);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.kind).toBe('prompt_detached');
    expect(result.findings[0]?.detail).toContain('701');
    expect(result.findings[0]?.detail).toContain('[700]');
  });

  it('required marker present → ok; absent → prompt_marker_missing', () => {
    const exp = expectation({
      requiredPromptMarkers: [{ promptId: 700, markers: ['## Scope', '## Grounding'] }],
    });
    const okBody: LivePromptBody[] = [
      { promptId: 700, body: 'intro\n## Scope\ntext\n## Grounding\nmore' },
    ];
    expect(diffAgentConfig(exp, liveConfig(), okBody).ok).toBe(true);

    const missing: LivePromptBody[] = [{ promptId: 700, body: 'intro\n## Scope only' }];
    const result = diffAgentConfig(exp, liveConfig(), missing);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.kind).toBe('prompt_marker_missing');
    expect(result.findings[0]?.detail).toContain('## Grounding');
  });

  it('null / missing prompt body → prompt_unreadable', () => {
    const exp = expectation({
      requiredPromptMarkers: [
        { promptId: 700, markers: ['x'] },
        { promptId: 701, markers: ['y'] },
      ],
    });
    const result = diffAgentConfig(exp, liveConfig(), [{ promptId: 700, body: null }]);
    // 700 → unreadable (null body); 701 → unreadable (no body supplied at all).
    expect(result.findings.map((f) => f.kind)).toEqual(['prompt_unreadable', 'prompt_unreadable']);
  });
});

// ── Projections ──────────────────────────────────────────────────────────────

describe('projectLiveAgentConfig', () => {
  it('projects a well-formed read_agent_blueprint payload', () => {
    const projected = projectLiveAgentConfig({
      id: 399,
      ai_model: { id: 12, name: 'claude-sonnet-latest' },
      prompt_ids: [700, 701],
      tools: [{ name: 'ClientPortal__lookup' }, { name: 'describe_images' }],
    });
    expect(projected).toEqual({
      agentId: 399,
      modelName: 'claude-sonnet-latest',
      promptIds: [700, 701],
      toolNames: ['ClientPortal__lookup', 'describe_images'],
    });
  });

  it('returns null for non-object / missing numeric id payloads', () => {
    expect(projectLiveAgentConfig(null)).toBeNull();
    expect(projectLiveAgentConfig('nope')).toBeNull();
    expect(projectLiveAgentConfig({ id: '399' })).toBeNull();
  });

  it('tolerates missing model/prompts/tools (modelName null, empty arrays)', () => {
    const projected = projectLiveAgentConfig({ id: 5 });
    expect(projected).toEqual({ agentId: 5, modelName: null, promptIds: [], toolNames: [] });
  });

  it('filters non-numeric prompt ids and unnamed tools', () => {
    const projected = projectLiveAgentConfig({
      id: 5,
      ai_model: { name: 'm' },
      prompt_ids: [1, 'x', 2],
      tools: [{ name: 'a' }, { nope: true }, null],
    });
    expect(projected?.promptIds).toEqual([1, 2]);
    expect(projected?.toolNames).toEqual(['a']);
  });
});

describe('projectLivePromptBody', () => {
  it('projects a string prompt field; null otherwise', () => {
    expect(projectLivePromptBody(700, { prompt: 'body text' })).toEqual({
      promptId: 700,
      body: 'body text',
    });
    expect(projectLivePromptBody(700, { prompt: 42 })).toEqual({ promptId: 700, body: null });
    expect(projectLivePromptBody(700, null)).toEqual({ promptId: 700, body: null });
  });
});

// ── Runner ───────────────────────────────────────────────────────────────────

describe('checkAgentConfigDrift', () => {
  it('clean fleet → ok report, one result per pinned agent', async () => {
    const registry = [expectation(), expectation({ agentId: 400, slug: 'second' })];
    const report = await checkAgentConfigDrift(registry, {
      readAgent: async (id) => liveConfig({ agentId: id }),
      readPrompt: async (promptId) => ({ promptId, body: 'whatever' }),
    });
    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(2);
    expect(report.findings).toEqual([]);
  });

  it('a rejecting reader is caught and classified agent_unreadable', async () => {
    const report = await checkAgentConfigDrift([expectation()], {
      readAgent: async () => {
        throw new Error('boom');
      },
      readPrompt: async (promptId) => ({ promptId, body: null }),
    });
    expect(report.ok).toBe(false);
    expect(report.findings.map((f) => f.kind)).toEqual(['agent_unreadable']);
  });

  it('skips prompt reads for an unreadable agent', async () => {
    const readPrompt = vi.fn(async (promptId: number) => ({ promptId, body: 'x' }));
    await checkAgentConfigDrift(
      [expectation({ requiredPromptMarkers: [{ promptId: 700, markers: ['x'] }] })],
      { readAgent: async () => null, readPrompt }
    );
    expect(readPrompt).not.toHaveBeenCalled();
  });

  it(`stops reading after ${CONSECUTIVE_UNREADABLE_BREAKER} consecutive unreadable agents`, async () => {
    const registry = Array.from({ length: 6 }, (_, i) =>
      expectation({ agentId: 100 + i, slug: `agent-${i}` })
    );
    const readAgent = vi.fn(async () => null);
    const report = await checkAgentConfigDrift(registry, {
      readAgent,
      readPrompt: async (promptId) => ({ promptId, body: null }),
    });
    expect(readAgent).toHaveBeenCalledTimes(CONSECUTIVE_UNREADABLE_BREAKER);
    // Every agent is still classified (unreadable), read or not.
    expect(report.results).toHaveLength(6);
    expect(report.findings.every((f) => f.kind === 'agent_unreadable')).toBe(true);
  });
});

// ── Loader ───────────────────────────────────────────────────────────────────

describe('loadExpectedAgentConfigs', () => {
  it('missing devjock.expectedAgents is a valid dormant state (no errors)', () => {
    const path = writeConfigFile({ workspaceId: null });
    expect(loadExpectedAgentConfigs({ configPath: path })).toEqual({ configs: [], errors: [] });
  });

  it('parses well-formed entries (markers optional)', () => {
    const path = writeConfigFile({
      expectedAgents: [
        {
          agentId: 399,
          slug: 'client-ops-orchestrator',
          expectedModelName: 'claude-sonnet-latest',
          expectedPromptIds: [700, 701],
          expectedToolNames: ['a', 'b'],
        },
        {
          agentId: 400,
          slug: 'client-accounting-orchestrator',
          expectedModelName: 'claude-sonnet-latest',
          expectedPromptIds: [702],
          expectedToolNames: [],
          requiredPromptMarkers: [{ promptId: 702, markers: ['## Scope'] }],
        },
      ],
    });
    const { configs, errors } = loadExpectedAgentConfigs({ configPath: path });
    expect(errors).toEqual([]);
    expect(configs).toHaveLength(2);
    expect(configs[0]?.requiredPromptMarkers).toEqual([]);
    expect(configs[1]?.requiredPromptMarkers).toEqual([{ promptId: 702, markers: ['## Scope'] }]);
  });

  it('skips malformed entries + duplicates, keeps the rest, reports errors', () => {
    const path = writeConfigFile({
      expectedAgents: [
        { agentId: 1, slug: 's', expectedModelName: 'm' },
        { agentId: -5, slug: 's2', expectedModelName: 'm' },
        { agentId: 1, slug: 'dup', expectedModelName: 'm' },
        'not-an-object',
      ],
    });
    const { configs, errors } = loadExpectedAgentConfigs({ configPath: path });
    expect(configs).toHaveLength(1);
    expect(configs[0]?.agentId).toBe(1);
    expect(errors).toHaveLength(3);
    expect(errors.join('\n')).toContain('duplicate agentId 1');
  });

  it('never throws: bad path and non-array list both land in errors', () => {
    expect(
      loadExpectedAgentConfigs({ configPath: join(tmpdir(), 'nope.json') }).errors
    ).not.toEqual([]);
    const path = writeConfigFile({ expectedAgents: 'wat' });
    expect(loadExpectedAgentConfigs({ configPath: path }).errors).toEqual([
      'devjock.expectedAgents must be an array',
    ]);
  });

  it('parseExpectedAgentEntry rejects malformed marker entries', () => {
    const result = parseExpectedAgentEntry(
      {
        agentId: 1,
        slug: 's',
        expectedModelName: 'm',
        requiredPromptMarkers: [{ promptId: 1, markers: [42] }],
      },
      0
    );
    expect('error' in result && result.error).toContain('requiredPromptMarkers');
  });
});

// ── This repo's own pins (well-formedness guard) ─────────────────────────────

describe("this repo's client.config.json pins", () => {
  it('the in-repo devjock.expectedAgents (when present) is fully well-formed', () => {
    // Walk up from this test file to the repo's real client.config.json —
    // works from both repo root (CI) and package dir (local vitest).
    const path = findClientConfigPath([__dirname]);
    expect(path).not.toBeNull();
    const { errors } = loadExpectedAgentConfigs({ configPath: path! });
    expect(errors).toEqual([]);
  });
});
