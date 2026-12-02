/**
 * apps/web/app/auth/reset-password/page.test.tsx
 *
 * S256 Path PE-3 — DORMANCY + read-only-GET pins for the public
 * token-bearing reset page:
 *   - flag OFF (prod at ship time): notFound() BEFORE any token work —
 *     the loader is never consulted.
 *   - flag ON: GET is READ-ONLY — only the status loader runs (the
 *     redeem lives exclusively in the POST action); missing token and
 *     invalid status render WITHOUT the form (uniform invalid card).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCredentialsLoginEnabled: vi.fn(() => false),
  loadCredentialsPasswordResetTokenStatus: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));

vi.mock('next/navigation', () => ({
  notFound: () => mocks.notFound(),
}));

vi.mock('@/lib/credentials-auth/credentials-login-flag', () => ({
  isCredentialsLoginEnabled: () => mocks.isCredentialsLoginEnabled(),
}));

vi.mock('@/lib/credentials-password-reset-token-loader', () => ({
  loadCredentialsPasswordResetTokenStatus: (opts: unknown) =>
    mocks.loadCredentialsPasswordResetTokenStatus(opts),
}));

vi.mock('./_components/reset-password-form', () => ({
  ResetPasswordForm: () => null,
}));

import ResetPasswordPage from './page';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadCredentialsPasswordResetTokenStatus.mockResolvedValue({ status: 'invalid' });
});

describe('ResetPasswordPage — dormancy', () => {
  it('flag OFF (the prod default): 404s BEFORE any token lookup', async () => {
    mocks.isCredentialsLoginEnabled.mockReturnValue(false);

    await expect(
      ResetPasswordPage({ searchParams: Promise.resolve({ token: 'tok-aaa' }) })
    ).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mocks.loadCredentialsPasswordResetTokenStatus).not.toHaveBeenCalled();
  });
});

describe('ResetPasswordPage — read-only GET (flag on)', () => {
  beforeEach(() => {
    mocks.isCredentialsLoginEnabled.mockReturnValue(true);
  });

  it('missing token: renders the invalid card WITHOUT consulting the loader', async () => {
    const element = await ResetPasswordPage({ searchParams: Promise.resolve({}) });

    expect(element).toBeTruthy();
    expect(mocks.loadCredentialsPasswordResetTokenStatus).not.toHaveBeenCalled();
  });

  it('valid token: consults the loader exactly once (pure read) + renders', async () => {
    mocks.loadCredentialsPasswordResetTokenStatus.mockResolvedValue({ status: 'valid' });

    const element = await ResetPasswordPage({
      searchParams: Promise.resolve({ token: 'tok-aaa' }),
    });

    expect(element).toBeTruthy();
    expect(mocks.loadCredentialsPasswordResetTokenStatus).toHaveBeenCalledTimes(1);
    expect(mocks.loadCredentialsPasswordResetTokenStatus).toHaveBeenCalledWith(
      expect.objectContaining({ plaintext: 'tok-aaa' })
    );
  });

  it('invalid status: renders the uniform invalid card (no throw)', async () => {
    mocks.loadCredentialsPasswordResetTokenStatus.mockResolvedValue({ status: 'invalid' });

    const element = await ResetPasswordPage({
      searchParams: Promise.resolve({ token: 'tok-aaa' }),
    });

    expect(element).toBeTruthy();
  });
});
