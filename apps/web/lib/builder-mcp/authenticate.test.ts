/**
 * apps/web/lib/builder-mcp/authenticate.test.ts
 *
 * LOAD-BEARING pins for builder MCP auth:
 *   - only a live key owned by an active founder/builder authenticates
 *   - revoked / expired keys fail
 *   - demoting or deleting the owner cuts access without touching the key
 *   - admins and members cannot use a key even if one exists
 *   - a lookup error denies (fail closed)
 */

import { describe, expect, it } from 'vitest';

import { authenticateBuilderMcp, type BuilderMcpAuthDeps } from './authenticate';

const NOW = new Date('2026-10-28T12:00:00Z');
// Relative to NOW: a far-future absolute literal would trip date-timebomb-guard.
const LATER = new Date(NOW.getTime() + 90 * 24 * 60 * 60 * 1000);
const TOKEN = 'psb_' + 'a'.repeat(43);

function deps(over: Partial<BuilderMcpAuthDeps> = {}): BuilderMcpAuthDeps {
  return {
    looksLikeToken: (raw) => raw.startsWith('psb_') && raw.length > 40,
    findKey: async () => ({
      id: 3,
      userId: 9,
      revokedAt: null,
      expiresAt: LATER,
    }),
    findUser: async () => ({ id: 9, email: 'sam@client.test', role: 'builder', deletedAt: null }),
    now: () => NOW,
    ...over,
  };
}

describe('authenticateBuilderMcp', () => {
  it('accepts a live key owned by an active builder', async () => {
    const r = await authenticateBuilderMcp(`Bearer ${TOKEN}`, deps());
    expect(r).toEqual({
      ok: true,
      caller: { keyId: 3, userId: 9, email: 'sam@client.test', role: 'builder' },
    });
  });

  it('accepts founders', async () => {
    const r = await authenticateBuilderMcp(
      `Bearer ${TOKEN}`,
      deps({
        findUser: async () => ({ id: 9, email: 'n@x.test', role: 'founder', deletedAt: null }),
      })
    );
    expect(r.ok).toBe(true);
  });

  it.each([null, '', 'Basic abc', 'Bearer'])('rejects a missing bearer (%s)', async (h) => {
    expect(await authenticateBuilderMcp(h, deps())).toEqual({
      ok: false,
      reason: 'missing_bearer',
    });
  });

  it('rejects a token that is not a builder key (e.g. the DevJock bearer)', async () => {
    const r = await authenticateBuilderMcp('Bearer not-a-builder-key', deps());
    expect(r).toEqual({ ok: false, reason: 'malformed_token' });
  });

  it('rejects an unknown key', async () => {
    const r = await authenticateBuilderMcp(`Bearer ${TOKEN}`, deps({ findKey: async () => null }));
    expect(r).toEqual({ ok: false, reason: 'unknown_key' });
  });

  it('rejects a revoked key', async () => {
    const r = await authenticateBuilderMcp(
      `Bearer ${TOKEN}`,
      deps({
        findKey: async () => ({
          id: 3,
          userId: 9,
          revokedAt: NOW,
          expiresAt: LATER,
        }),
      })
    );
    expect(r).toMatchObject({ ok: false, reason: 'revoked' });
  });

  it('rejects an expired key', async () => {
    const r = await authenticateBuilderMcp(
      `Bearer ${TOKEN}`,
      deps({ findKey: async () => ({ id: 3, userId: 9, revokedAt: null, expiresAt: NOW }) })
    );
    expect(r).toMatchObject({ ok: false, reason: 'expired' });
  });

  it('rejects a key whose owner was soft-deleted', async () => {
    const r = await authenticateBuilderMcp(
      `Bearer ${TOKEN}`,
      deps({ findUser: async () => ({ id: 9, email: 'x', role: 'builder', deletedAt: NOW }) })
    );
    expect(r).toMatchObject({ ok: false, reason: 'owner_inactive' });
  });

  it.each(['admin', 'operator', 'client_user'])(
    'rejects a key whose owner is now %s (demotion cuts access)',
    async (role) => {
      const r = await authenticateBuilderMcp(
        `Bearer ${TOKEN}`,
        deps({ findUser: async () => ({ id: 9, email: 'x', role, deletedAt: null }) })
      );
      expect(r).toMatchObject({ ok: false, reason: 'role_not_allowed' });
    }
  );

  it('denies when the lookup throws (fail closed)', async () => {
    const r = await authenticateBuilderMcp(
      `Bearer ${TOKEN}`,
      deps({
        findKey: async () => {
          throw new Error('db down');
        },
      })
    );
    expect(r).toEqual({ ok: false, reason: 'lookup_failed' });
  });
});
