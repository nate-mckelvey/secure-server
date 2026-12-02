/**
 * apps/web/auth.jwt-session.test.ts
 *
 * Regression tests for the node jwt callback's session rules:
 *
 *   - Auth.js runs it with trigger='update' for a browser POST to
 *     /api/auth/session, passing the CLIENT'S JSON as `session`. Clearing
 *     the 2FA gate or renewing `authTime` therefore needs a server-minted
 *     proof for the token's own user (a client once cleared its own gate).
 *   - `authTime` is stamped at sign-in only, never by a refresh — it is what
 *     force-reauth revocation compares against, since `iat` is re-stamped.
 *   - A session past SESSION_MAX_AGE_SECONDS, or one too old to carry
 *     `authTime`, is dropped (null).
 *
 * Captures the config auth.ts hands to NextAuth and drives the real
 * callback.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({ config: null as null | Record<string, unknown> }));
const alerts = vi.hoisted(() => ({ send: vi.fn(async () => undefined) }));

vi.mock('next-auth', () => ({
  default: (config: Record<string, unknown>) => {
    captured.config = config;
    return {
      handlers: {},
      auth: vi.fn(),
      signIn: vi.fn(),
      signOut: vi.fn(),
      unstable_update: vi.fn(),
    };
  },
}));
vi.mock('next-auth/providers/google', () => ({ default: () => ({ id: 'google' }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('./auth-adapter', () => ({ drizzleAdapter: {} }));
vi.mock('./lib/audit-log', () => ({ auditLog: vi.fn() }));
vi.mock('./lib/security-alerts', () => ({ sendSecurityAlert: alerts.send }));
vi.mock('./lib/credentials-auth/credentials-provider', () => ({
  buildCredentialsProviderList: () => [],
}));
vi.mock('@client/db', () => ({ db: {}, eq: vi.fn(), users: {} }));
vi.mock('@client/shared', () => ({
  adminScopedQuery: vi.fn(),
  normalizeCredentialsEmail: vi.fn(),
}));

import './auth';
import { SESSION_MAX_AGE_SECONDS, nowSeconds } from './lib/session-auth-time';
import { mintSessionUpdateProof } from './lib/session-update-proof';

type JwtCallback = (args: Record<string, unknown>) => Promise<Record<string, unknown> | null>;

function jwt(): JwtCallback {
  const callbacks = captured.config?.callbacks as { jwt: JwtCallback };
  return callbacks.jwt;
}

const SIGNED_IN_AN_HOUR_AGO = () => nowSeconds() - 3600;
const PENDING = () => ({
  sub: '42',
  requires2faVerification: true,
  authTime: SIGNED_IN_AN_HOUR_AGO(),
});

beforeEach(() => alerts.send.mockClear());

describe('jwt callback — clearing the 2FA gate', () => {
  it('REFUSES a client-style update that just says requires2faVerification:false', async () => {
    const token = await jwt()({
      token: PENDING(),
      trigger: 'update',
      session: { user: { requires2faVerification: false } },
    });
    expect(token?.requires2faVerification).toBe(true);
    expect(alerts.send).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.session_update_refused', severity: 'high' })
    );
  });

  it('refuses a proof minted for a different user', async () => {
    const token = await jwt()({
      token: PENDING(),
      trigger: 'update',
      session: {
        user: { requires2faVerification: false },
        sessionUpdateProof: mintSessionUpdateProof(7),
      },
    });
    expect(token?.requires2faVerification).toBe(true);
  });

  it('clears the gate with a valid server-minted proof for this user', async () => {
    const token = await jwt()({
      token: PENDING(),
      trigger: 'update',
      session: {
        user: { requires2faVerification: false },
        sessionUpdateProof: mintSessionUpdateProof(42),
      },
    });
    expect(token?.requires2faVerification).toBe(false);
    expect(alerts.send).not.toHaveBeenCalled();
  });

  it('still lets any update RAISE the gate', async () => {
    const token = await jwt()({
      token: { ...PENDING(), requires2faVerification: false },
      trigger: 'update',
      session: { user: { requires2faVerification: true } },
    });
    expect(token?.requires2faVerification).toBe(true);
  });

  it('an empty update changes nothing', async () => {
    const before = PENDING();
    const token = await jwt()({ token: { ...before }, trigger: 'update', session: {} });
    expect(token?.requires2faVerification).toBe(true);
    expect(token?.authTime).toBe(before.authTime);
  });
});

describe('jwt callback — authTime', () => {
  it('stamps authTime at sign-in', async () => {
    const token = await jwt()({
      token: { sub: '42' },
      account: { provider: 'credentials' },
      trigger: 'signIn',
    });
    expect(token?.authTime).toBe(nowSeconds());
  });

  it('a plain refresh keeps the original authTime (unlike iat)', async () => {
    const authTime = SIGNED_IN_AN_HOUR_AGO();
    const token = await jwt()({ token: { sub: '42', authTime } });
    expect(token?.authTime).toBe(authTime);
  });

  it('REFUSES a client-style request to renew authTime', async () => {
    const authTime = SIGNED_IN_AN_HOUR_AGO();
    const token = await jwt()({
      token: { sub: '42', authTime },
      trigger: 'update',
      session: { renewAuthTime: true },
    });
    expect(token?.authTime).toBe(authTime);
    expect(alerts.send).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'auth.session_update_refused' })
    );
  });

  it('renews authTime with a valid server-minted proof, without touching the 2FA flag', async () => {
    const token = await jwt()({
      token: PENDING(),
      trigger: 'update',
      session: { renewAuthTime: true, sessionUpdateProof: mintSessionUpdateProof(42) },
    });
    expect(token?.authTime).toBe(nowSeconds());
    expect(token?.requires2faVerification).toBe(true);
  });
});

describe('jwt callback — absolute session lifetime', () => {
  it('drops a session signed in longer ago than the max age, however active', async () => {
    const authTime = nowSeconds() - SESSION_MAX_AGE_SECONDS - 1;
    await expect(jwt()({ token: { sub: '42', authTime } })).resolves.toBeNull();
  });

  it('drops a token with no authTime (minted before the claim existed)', async () => {
    await expect(jwt()({ token: { sub: '42' } })).resolves.toBeNull();
  });

  it('keeps a session inside the max age', async () => {
    const authTime = nowSeconds() - SESSION_MAX_AGE_SECONDS + 60;
    await expect(jwt()({ token: { sub: '42', authTime } })).resolves.not.toBeNull();
  });
});
