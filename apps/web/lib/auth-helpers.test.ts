/**
 * Unit tests for requireFounder() — Path V (S32).
 *
 * Mocks `auth()`, `lookupUserById`, and Next.js `redirect`/`notFound` to
 * exercise the 6 branches without spinning up a DB or session machinery.
 *
 * The DB-bound `lookupUserById` itself is exercised against a real DB by
 * the loader integration test (which seeds users + queries the same
 * adminScopedQuery + users SELECT-by-id pattern).
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

class MockRedirect extends Error {
  constructor(public url: string) {
    super(`REDIRECT: ${url}`);
  }
}

class MockNotFound extends Error {
  constructor() {
    super('NOT_FOUND');
  }
}

vi.mock('@/auth', () => ({
  auth: vi.fn(),
}));

vi.mock('@/lib/admin/lookup-user', () => ({
  lookupUserById: vi.fn(),
}));

vi.mock('@/lib/admin/load-live-workflow-stages', () => ({
  loadLiveWorkflowStagesSafe: vi.fn(async () => ({})),
}));

vi.mock('next/navigation', () => ({
  redirect: vi.fn((url: string) => {
    throw new MockRedirect(url);
  }),
  notFound: vi.fn(() => {
    throw new MockNotFound();
  }),
}));

import { auth } from '@/auth';
import { lookupUserById } from '@/lib/admin/lookup-user';
import { loadLiveWorkflowStagesSafe } from '@/lib/admin/load-live-workflow-stages';
import { redirect, notFound } from 'next/navigation';
import {
  canAccessAdminSection,
  requireAdminSectionUser,
  requireDataStreamAccess,
  requireFounder,
  requireSignedInUser,
  requireWorkflowAccess,
  currentVerifiedUserId,
  pendingSignInUserId,
  isJwtRevoked,
} from './auth-helpers';

const mockedAuth = auth as unknown as Mock;
const mockedLookup = lookupUserById as unknown as Mock;
const mockedLiveStages = loadLiveWorkflowStagesSafe as unknown as Mock;
const mockedRedirect = redirect as unknown as Mock;
const mockedNotFound = notFound as unknown as Mock;

describe('requireFounder', () => {
  beforeEach(() => {
    mockedAuth.mockReset();
    mockedLookup.mockReset();
    mockedRedirect.mockClear();
    mockedNotFound.mockClear();
  });

  it('redirects to /auth/signin with callbackUrl when no session', async () => {
    mockedAuth.mockResolvedValueOnce(null);
    await expect(requireFounder('/admin/prospects/42')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      '/auth/signin?callbackUrl=%2Fadmin%2Fprospects%2F42'
    );
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it('redirects when session is missing user.id', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { email: 'x@y.com' } });
    await expect(requireFounder()).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalled();
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it('redirects when session.user.id is not a positive integer', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: 'not-a-number' } });
    await expect(requireFounder()).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?callbackUrl=/)
    );
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it('redirects when the DB has no row for the session user id', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '999' } });
    mockedLookup.mockResolvedValueOnce(null);
    await expect(requireFounder()).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?callbackUrl=/)
    );
    expect(mockedLookup).toHaveBeenCalledWith(999);
  });

  it('redirects when the user is soft-deleted', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '7' } });
    mockedLookup.mockResolvedValueOnce({
      id: 7,
      email: 'gone@example.com',
      name: null,
      role: 'founder',
      deletedAt: new Date('2026-01-01'),
      sessionVersionBumpedAt: null,
    });
    await expect(requireFounder()).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?callbackUrl=/)
    );
  });

  it('calls notFound() when role !== founder', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '7' } });
    mockedLookup.mockResolvedValueOnce({
      id: 7,
      email: 'client@example.com',
      name: 'Client',
      role: 'client_user',
      deletedAt: null,
      sessionVersionBumpedAt: null,
    });
    await expect(requireFounder()).rejects.toBeInstanceOf(MockNotFound);
    expect(mockedNotFound).toHaveBeenCalled();
    // Important: must NOT redirect, only 404 — leaks no information about admin existence.
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('returns the FounderUser shape when role === founder and not deleted', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '430550' } });
    mockedLookup.mockResolvedValueOnce({
      id: 430550,
      email: 'founder@example.com',
      name: 'Alex',
      role: 'founder',
      deletedAt: null,
      sessionVersionBumpedAt: null,
    });
    const result = await requireFounder();
    expect(result).toEqual({
      id: 430550,
      email: 'founder@example.com',
      name: 'Alex',
      role: 'founder',
    });
    expect(mockedRedirect).not.toHaveBeenCalled();
    expect(mockedNotFound).not.toHaveBeenCalled();
  });

  it('treats other non-founder roles (operator, admin, builder) as 404', async () => {
    for (const role of ['operator', 'admin', 'builder'] as const) {
      mockedAuth.mockReset();
      mockedLookup.mockReset();
      mockedRedirect.mockClear();
      mockedNotFound.mockClear();
      mockedAuth.mockResolvedValueOnce({ user: { id: '100' } });
      mockedLookup.mockResolvedValueOnce({
        id: 100,
        email: 'staff@example.com',
        name: 'Staff',
        role,
        deletedAt: null,
        sessionVersionBumpedAt: null,
      });
      await expect(requireFounder()).rejects.toBeInstanceOf(MockNotFound);
      expect(mockedNotFound).toHaveBeenCalled();
      expect(mockedRedirect).not.toHaveBeenCalled();
    }
  });

  // ---------------------------------------------------------------------------
  // S93 — force-reauthentication revocation check
  // ---------------------------------------------------------------------------

  it('S93 — redirects to /auth/signin?reauth=required when bumpedAt > authTime (signed in before the bump)', async () => {
    const authTimeSeconds = Math.floor(new Date('2026-05-14T00:00:00Z').getTime() / 1000);
    const bumpedAt = new Date('2026-05-15T00:00:00Z'); // 1 day after JWT
    mockedAuth.mockResolvedValueOnce({ user: { id: '430550', authTime: authTimeSeconds } });
    mockedLookup.mockResolvedValueOnce({
      id: 430550,
      email: 'founder@example.com',
      name: 'Alex',
      role: 'founder',
      deletedAt: null,
      sessionVersionBumpedAt: bumpedAt,
    });
    await expect(requireFounder('/admin/users/99')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?.*reauth=required/)
    );
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringContaining('callbackUrl=%2Fadmin%2Fusers%2F99')
    );
    expect(mockedNotFound).not.toHaveBeenCalled();
  });

  it("S93 — allows founder when bumpedAt is null (never force-reauth'd)", async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '430550', authTime: 1747000000 } });
    mockedLookup.mockResolvedValueOnce({
      id: 430550,
      email: 'founder@example.com',
      name: 'Alex',
      role: 'founder',
      deletedAt: null,
      sessionVersionBumpedAt: null,
    });
    const result = await requireFounder();
    expect(result.id).toBe(430550);
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('S93 — allows founder when authTime > bumpedAt (signed in after force-reauth)', async () => {
    const bumpedAt = new Date('2026-05-14T00:00:00Z');
    const authTimeSeconds = Math.floor(new Date('2026-05-15T00:00:00Z').getTime() / 1000); // 1 day later
    mockedAuth.mockResolvedValueOnce({ user: { id: '430550', authTime: authTimeSeconds } });
    mockedLookup.mockResolvedValueOnce({
      id: 430550,
      email: 'founder@example.com',
      name: 'Alex',
      role: 'founder',
      deletedAt: null,
      sessionVersionBumpedAt: bumpedAt,
    });
    const result = await requireFounder();
    expect(result.id).toBe(430550);
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('S93 — treats a session with no authTime as STALE when bumpedAt is set', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '430550' } }); // no authTime
    mockedLookup.mockResolvedValueOnce({
      id: 430550,
      email: 'founder@example.com',
      name: 'Alex',
      role: 'founder',
      deletedAt: null,
      sessionVersionBumpedAt: new Date('2026-05-15T00:00:00Z'),
    });
    await expect(requireFounder()).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(expect.stringMatching(/reauth=required/));
  });
});

// ---------------------------------------------------------------------------
// S93 — isJwtRevoked pure predicate
// ---------------------------------------------------------------------------

describe('requireWorkflowAccess', () => {
  beforeEach(() => {
    mockedAuth.mockReset();
    mockedLookup.mockReset();
    mockedRedirect.mockClear();
    mockedNotFound.mockClear();
  });

  function stubUser(role: string, departmentKey: string | null = null) {
    mockedAuth.mockResolvedValueOnce({ user: { id: '55' } });
    mockedLookup.mockResolvedValueOnce({
      id: 55,
      email: 'ops@example.com',
      name: 'Ops',
      role,
      deletedAt: null,
      sessionVersionBumpedAt: null,
      departmentKey,
    });
  }

  it('redirects to /auth/signin with the workflow as callbackUrl when no session', async () => {
    mockedAuth.mockResolvedValueOnce(null);
    await expect(requireWorkflowAccess('/admin/invoice-check')).rejects.toBeInstanceOf(
      MockRedirect
    );
    expect(mockedRedirect).toHaveBeenCalledWith(
      '/auth/signin?callbackUrl=%2Fadmin%2Finvoice-check'
    );
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it.each(['founder', 'admin', 'builder'])('admits %s to any workflow', async (role) => {
    stubUser(role);
    const result = await requireWorkflowAccess('/admin/invoice-check');
    expect(result).toEqual({
      id: 55,
      email: 'ops@example.com',
      name: 'Ops',
      role,
      departmentKey: null,
      liveStages: {},
    });
    expect(mockedNotFound).not.toHaveBeenCalled();
  });

  it('admits a member to a workflow tagged with their department', async () => {
    stubUser('client_user', 'accounting');
    mockedLiveStages.mockResolvedValueOnce({ 'invoice-check': 'production' });
    const result = await requireWorkflowAccess('/admin/invoice-check');
    expect(result.role).toBe('client_user');
    expect(mockedNotFound).not.toHaveBeenCalled();
  });

  it('404s a member on a workflow tagged for another department', async () => {
    stubUser('operator', 'operations');
    mockedLiveStages.mockResolvedValueOnce({ 'invoice-check': 'production' });
    await expect(requireWorkflowAccess('/admin/invoice-check')).rejects.toBeInstanceOf(
      MockNotFound
    );
    // 404 not redirect — leaks no information about admin existence.
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('404s members with no department', async () => {
    for (const role of ['client_user', 'operator']) {
      mockedAuth.mockReset();
      mockedLookup.mockReset();
      mockedNotFound.mockClear();
      stubUser(role);
      await expect(requireWorkflowAccess('/admin/invoice-check')).rejects.toBeInstanceOf(
        MockNotFound
      );
    }
  });

  it('redirects when the user is soft-deleted', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '55' } });
    mockedLookup.mockResolvedValueOnce({
      id: 55,
      email: 'gone@example.com',
      name: null,
      role: 'builder',
      deletedAt: new Date('2026-01-01'),
      sessionVersionBumpedAt: null,
      departmentKey: null,
    });
    await expect(requireWorkflowAccess('/admin/invoice-check')).rejects.toBeInstanceOf(
      MockRedirect
    );
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?callbackUrl=/)
    );
  });

  it('S93 — redirects to reauth when the JWT predates a force-reauth', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '55', authTime: 1_000_000 } });
    mockedLookup.mockResolvedValueOnce({
      id: 55,
      email: 'ops@example.com',
      name: 'Ops',
      role: 'operator',
      deletedAt: null,
      sessionVersionBumpedAt: new Date(1_000_000 * 1000 + 60_000),
      departmentKey: 'accounting',
    });
    await expect(
      requireWorkflowAccess('/admin/invoice-check', '/admin/invoice-check/7')
    ).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      '/auth/signin?callbackUrl=%2Fadmin%2Finvoice-check%2F7&reauth=required'
    );
  });
});

describe('requireDataStreamAccess + requireAdminSectionUser', () => {
  beforeEach(() => {
    mockedAuth.mockReset();
    mockedLookup.mockReset();
    mockedRedirect.mockClear();
    mockedNotFound.mockClear();
  });

  function stubUser(role: string, departmentKey: string | null = null) {
    mockedAuth.mockResolvedValueOnce({ user: { id: '56' } });
    mockedLookup.mockResolvedValueOnce({
      id: 56,
      email: 'u@example.com',
      name: null,
      role,
      deletedAt: null,
      sessionVersionBumpedAt: null,
      departmentKey,
    });
  }

  it.each(['founder', 'admin', 'builder'])('data streams admit %s', async (role) => {
    stubUser(role);
    const result = await requireDataStreamAccess('/admin/connections');
    expect(result.role).toBe(role);
  });

  it('data streams 404 a member, even one with a department', async () => {
    stubUser('operator', 'operations');
    await expect(requireDataStreamAccess('/admin/connections')).rejects.toBeInstanceOf(
      MockNotFound
    );
  });

  it('the /admin hub admits a member whose department has workflows', async () => {
    stubUser('client_user', 'accounting');
    mockedLiveStages.mockResolvedValueOnce({ 'invoice-check': 'production' });
    const result = await requireAdminSectionUser();
    expect(result.departmentKey).toBe('accounting');
  });

  it('the /admin hub 404s a member with no department', async () => {
    stubUser('client_user');
    await expect(requireAdminSectionUser()).rejects.toBeInstanceOf(MockNotFound);
  });
});

describe('isJwtRevoked (S93 pure predicate)', () => {
  it('returns false when bumpedAt is null (no force-reauth events)', () => {
    expect(isJwtRevoked({ authTimeSeconds: 1747000000, bumpedAt: null })).toBe(false);
  });

  it('returns true when bumpedAt > authTime (signed in before revocation)', () => {
    const bumpedAt = new Date('2026-05-15T12:00:00Z');
    const authTimeSeconds = Math.floor(new Date('2026-05-15T00:00:00Z').getTime() / 1000);
    expect(isJwtRevoked({ authTimeSeconds: authTimeSeconds, bumpedAt })).toBe(true);
  });

  it('returns false when authTime >= bumpedAt (signed in after revocation)', () => {
    const bumpedAt = new Date('2026-05-14T00:00:00Z');
    const authTimeSeconds = Math.floor(new Date('2026-05-15T00:00:00Z').getTime() / 1000);
    expect(isJwtRevoked({ authTimeSeconds: authTimeSeconds, bumpedAt })).toBe(false);
  });

  it('returns false at the boundary when bumpedAt = authTime in ms (strict greater-than)', () => {
    const authTimeSeconds = 1747000000;
    const bumpedAt = new Date(authTimeSeconds * 1000); // exact same millisecond
    expect(isJwtRevoked({ authTimeSeconds: authTimeSeconds, bumpedAt })).toBe(false);
  });

  it('returns true when authTime is undefined and bumpedAt is non-null (defensive)', () => {
    expect(
      isJwtRevoked({ authTimeSeconds: undefined, bumpedAt: new Date('2026-05-15T00:00:00Z') })
    ).toBe(true);
  });

  it('returns false when both authTime is undefined and bumpedAt is null', () => {
    expect(isJwtRevoked({ authTimeSeconds: undefined, bumpedAt: null })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// S93 — requireSignedInUser (new helper for /chat + other signed-in surfaces)
// ---------------------------------------------------------------------------

describe('requireSignedInUser', () => {
  beforeEach(() => {
    mockedAuth.mockReset();
    mockedLookup.mockReset();
    mockedRedirect.mockClear();
    mockedNotFound.mockClear();
  });

  it('redirects to /auth/signin with callbackUrl when no session', async () => {
    mockedAuth.mockResolvedValueOnce(null);
    await expect(requireSignedInUser('/chat/100')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith('/auth/signin?callbackUrl=%2Fchat%2F100');
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it('redirects when user row is missing', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '999' } });
    mockedLookup.mockResolvedValueOnce(null);
    await expect(requireSignedInUser('/chat')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?callbackUrl=/)
    );
  });

  it('redirects when user is soft-deleted', async () => {
    mockedAuth.mockResolvedValueOnce({ user: { id: '7', authTime: 1747000000 } });
    mockedLookup.mockResolvedValueOnce({
      id: 7,
      email: 'gone@example.com',
      name: null,
      role: 'client_user',
      deletedAt: new Date('2026-05-14T00:00:00Z'),
      sessionVersionBumpedAt: null,
    });
    await expect(requireSignedInUser('/chat')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(
      expect.stringMatching(/^\/auth\/signin\?callbackUrl=/)
    );
  });

  it("redirects to /auth/signin?reauth=required when force-reauth'd", async () => {
    const authTimeSeconds = Math.floor(new Date('2026-05-14T00:00:00Z').getTime() / 1000);
    const bumpedAt = new Date('2026-05-15T00:00:00Z');
    mockedAuth.mockResolvedValueOnce({ user: { id: '7', authTime: authTimeSeconds } });
    mockedLookup.mockResolvedValueOnce({
      id: 7,
      email: 'user@example.com',
      name: 'User',
      role: 'client_user',
      deletedAt: null,
      sessionVersionBumpedAt: bumpedAt,
    });
    await expect(requireSignedInUser('/chat/100')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith(expect.stringMatching(/reauth=required/));
  });

  it('returns the SignedInUser shape for any role (including client_user)', async () => {
    for (const role of ['founder', 'operator', 'admin', 'builder', 'client_user'] as const) {
      mockedAuth.mockReset();
      mockedLookup.mockReset();
      mockedAuth.mockResolvedValueOnce({ user: { id: '50', authTime: 1747999999 } });
      mockedLookup.mockResolvedValueOnce({
        id: 50,
        email: 'any@example.com',
        name: 'Any',
        role,
        deletedAt: null,
        sessionVersionBumpedAt: null,
      });
      const result = await requireSignedInUser('/chat');
      expect(result.role).toBe(role);
      expect(result.id).toBe(50);
    }
    expect(mockedNotFound).not.toHaveBeenCalled();
  });
});

describe('canAccessAdminSection (nav capability predicate)', () => {
  it('is true for founder / admin / builder regardless of department', () => {
    for (const role of ['founder', 'admin', 'builder']) {
      expect(canAccessAdminSection({ role, departmentKey: null }), role).toBe(true);
    }
  });

  it('is true for a member only when their department has workflows', () => {
    expect(
      canAccessAdminSection({
        role: 'client_user',
        departmentKey: 'accounting',
        liveStages: { 'invoice-check': 'production' },
      })
    ).toBe(true);
    expect(canAccessAdminSection({ role: 'operator', departmentKey: null })).toBe(false);
  });

  it('is false for untyped client_user and unknown roles', () => {
    for (const role of ['client_user', 'pm', 'nonsense']) {
      expect(canAccessAdminSection({ role, departmentKey: null }), `role ${role}`).toBe(false);
    }
  });
});

describe('2FA-pending sessions (gates do not rely on middleware)', () => {
  beforeEach(() => {
    mockedAuth.mockReset();
    mockedLookup.mockReset();
    mockedRedirect.mockClear();
  });

  const PENDING = { user: { id: '7', authTime: 1747000000, requires2faVerification: true } };

  it('requireSignedInUser sends a pending session to /auth/2fa, not into the page or action', async () => {
    mockedAuth.mockResolvedValueOnce(PENDING);
    await expect(requireSignedInUser('/account/security')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith('/auth/2fa?callbackUrl=%2Faccount%2Fsecurity');
    expect(mockedLookup).not.toHaveBeenCalled();
  });

  it('requireFounder refuses a pending founder session the same way', async () => {
    mockedAuth.mockResolvedValueOnce(PENDING);
    await expect(requireFounder('/admin/users')).rejects.toBeInstanceOf(MockRedirect);
    expect(mockedRedirect).toHaveBeenCalledWith('/auth/2fa?callbackUrl=%2Fadmin%2Fusers');
  });

  it('currentVerifiedUserId is null for a pending session and never redirects', async () => {
    mockedAuth.mockResolvedValueOnce(PENDING);
    await expect(currentVerifiedUserId()).resolves.toBeNull();
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('currentVerifiedUserId is null when signed out or revoked, and the id otherwise', async () => {
    mockedAuth.mockResolvedValueOnce(null);
    await expect(currentVerifiedUserId()).resolves.toBeNull();

    const row = {
      id: 7,
      email: 'u@example.com',
      name: null,
      role: 'admin',
      deletedAt: null,
      sessionVersionBumpedAt: new Date('2026-05-15T00:00:00Z'),
    };
    mockedAuth.mockResolvedValueOnce({ user: { id: '7', authTime: 1747000000 } });
    mockedLookup.mockResolvedValueOnce(row);
    await expect(currentVerifiedUserId()).resolves.toBeNull();

    mockedAuth.mockResolvedValueOnce({ user: { id: '7', authTime: 1800000000 } });
    mockedLookup.mockResolvedValueOnce(row);
    await expect(currentVerifiedUserId()).resolves.toBe(7);
    expect(mockedRedirect).not.toHaveBeenCalled();
  });
});

describe('pendingSignInUserId (the /auth/2fa step)', () => {
  beforeEach(() => {
    mockedAuth.mockReset();
    mockedLookup.mockReset();
    mockedRedirect.mockClear();
  });

  const row = {
    id: 7,
    email: 'u@example.com',
    name: null,
    role: 'admin',
    deletedAt: null as Date | null,
    sessionVersionBumpedAt: null as Date | null,
  };

  it('returns the id for a session that still owes its second factor', async () => {
    mockedAuth.mockResolvedValueOnce({
      user: { id: '7', authTime: 1747000000, requires2faVerification: true },
    });
    mockedLookup.mockResolvedValueOnce(row);
    await expect(pendingSignInUserId()).resolves.toBe(7);
    expect(mockedRedirect).not.toHaveBeenCalled();
  });

  it('is null when signed out, for a malformed id, a deleted user, or a force-reauth', async () => {
    mockedAuth.mockResolvedValueOnce(null);
    await expect(pendingSignInUserId()).resolves.toBeNull();

    mockedAuth.mockResolvedValueOnce({ user: { id: 'abc', requires2faVerification: true } });
    await expect(pendingSignInUserId()).resolves.toBeNull();

    mockedAuth.mockResolvedValueOnce({ user: { id: '7', authTime: 1747000000 } });
    mockedLookup.mockResolvedValueOnce({ ...row, deletedAt: new Date('2026-01-01') });
    await expect(pendingSignInUserId()).resolves.toBeNull();

    mockedAuth.mockResolvedValueOnce({ user: { id: '7', authTime: 1747000000 } });
    mockedLookup.mockResolvedValueOnce({
      ...row,
      sessionVersionBumpedAt: new Date('2026-05-15T00:00:00Z'),
    });
    await expect(pendingSignInUserId()).resolves.toBeNull();
    expect(mockedRedirect).not.toHaveBeenCalled();
  });
});
