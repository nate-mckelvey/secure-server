/**
 * Unit tests for resolveOrchestratorForUser — the per-user-type orchestrator
 * routing used by /chat. DB + env mocked.
 *
 * Coverage:
 *   - typed user, active type with agent id → that agent + type slug/name
 *   - untyped user (join returns nothing) → portal default
 *   - inactive type → type_unconfigured (FAIL CLOSED)
 *   - type without agent id → type_unconfigured (FAIL CLOSED)
 *   - portal default reflects DEVJOCK_ORCHESTRATOR_AGENT_ID (set + unset)
 *   - db error → routing_unavailable (FAIL CLOSED, never throws)
 *
 * BEHAVIOR CHANGE: the last two used to resolve to the portal default.
 * That was fail-OPEN — the portal default carries every registered tool, so
 * a type that was half-configured (created, members assigned, agent not yet
 * provisioned) silently handed those members MORE access than any scoped
 * type would. They now resolve to `type_unconfigured` with a null agentId
 * and chat refuses. Untyped users are unaffected: the portal default is
 * their intended experience, not a constraint being bypassed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('server-only', () => ({}));

const joinResult = {
  rows: [] as Array<Record<string, unknown>>,
  shouldThrow: false,
};

vi.mock('@client/db', () => ({
  db: {
    select: vi.fn(() => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: () => {
              if (joinResult.shouldThrow) return Promise.reject(new Error('db down'));
              return Promise.resolve(joinResult.rows);
            },
          }),
        }),
      }),
    })),
  },
  users: { id: {}, userTypeId: {} },
  userTypes: { id: {}, typeKey: {}, label: {}, devjockAgentId: {}, active: {} },
  eq: vi.fn(),
}));

import type * as ClientShared from '@client/shared';
vi.mock('@client/shared', async () => {
  const actual = await vi.importActual<typeof ClientShared>('@client/shared');
  return {
    ...actual,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
});

import {
  resolveOrchestratorForUser,
  DEFAULT_ORCHESTRATOR_SLUG,
  DEFAULT_ORCHESTRATOR_NAME,
} from './resolve-orchestrator';

const ENV_KEY = 'DEVJOCK_ORCHESTRATOR_AGENT_ID';
const envBackup = process.env[ENV_KEY];

beforeEach(() => {
  joinResult.rows = [];
  joinResult.shouldThrow = false;
  process.env[ENV_KEY] = '399';
});

afterEach(() => {
  if (envBackup === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = envBackup;
});

describe('resolveOrchestratorForUser', () => {
  it('routes a typed user to the type agent with the type slug/name', async () => {
    joinResult.rows = [
      { typeKey: 'accounting', label: 'Accounting', devjockAgentId: 431, active: true },
    ];
    const r = await resolveOrchestratorForUser(21);
    expect(r).toEqual({
      agentId: 431,
      slug: 'accounting-orchestrator',
      name: 'Accounting Orchestrator',
      source: 'user_type',
      typeLabel: 'Accounting',
    });
  });

  it('untyped user → portal default (env agent id)', async () => {
    const r = await resolveOrchestratorForUser(21);
    expect(r).toEqual({
      agentId: 399,
      slug: DEFAULT_ORCHESTRATOR_SLUG,
      name: DEFAULT_ORCHESTRATOR_NAME,
      source: 'portal_default',
    });
  });

  it('inactive type FAILS CLOSED — never the unrestricted portal default', async () => {
    joinResult.rows = [
      { typeKey: 'accounting', label: 'Accounting', devjockAgentId: 431, active: false },
    ];
    const r = await resolveOrchestratorForUser(21);
    expect(r.source).toBe('type_unconfigured');
    expect(r.agentId).toBeNull();
    expect(r.typeLabel).toBe('Accounting');
  });

  it('type without its own agent FAILS CLOSED — the escalation this prevents', async () => {
    // A half-configured type (created, members assigned, agent not yet
    // provisioned) must NOT resolve to the portal default: that agent holds
    // every registered tool, so falling back would grant its members more
    // access than the type exists to allow.
    joinResult.rows = [{ typeKey: 'ops', label: 'Operations', devjockAgentId: null, active: true }];
    const r = await resolveOrchestratorForUser(21);
    expect(r.source).toBe('type_unconfigured');
    expect(r.agentId).toBeNull();
    expect(r.agentId).not.toBe(399);
  });

  it('untyped users are NOT affected by the fail-closed rule', async () => {
    // Regression guard: tightening typed users must never strand the
    // ordinary untyped user, whose intended experience IS the default.
    joinResult.rows = [];
    const r = await resolveOrchestratorForUser(21);
    expect(r.source).toBe('portal_default');
    expect(r.agentId).toBe(399);
  });

  it('portal default is dormant (agentId null) when env is unset', async () => {
    delete process.env[ENV_KEY];
    const r = await resolveOrchestratorForUser(21);
    expect(r.agentId).toBeNull();
    expect(r.source).toBe('portal_default');
  });

  it('db failure FAILS CLOSED — routed nowhere, never the portal default', async () => {
    // An unreadable type is not proof the user is untyped; degrading to the
    // portal default would hand a scoped user every registered tool.
    joinResult.shouldThrow = true;
    const r = await resolveOrchestratorForUser(21);
    expect(r.source).toBe('routing_unavailable');
    expect(r.agentId).toBeNull();
  });
});
