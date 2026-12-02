/**
 * apps/web/app/auth/forgot-password/page.test.tsx
 *
 * S256 Path PE-3 — DORMANCY pin for the public forgot-password page:
 * with CREDENTIALS_LOGIN_ENABLED off (prod at ship time) the page calls
 * notFound() — the surface is a 404, byte-identical to the
 * pre-PE-3 era. With the flag on it renders the request form.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  isCredentialsLoginEnabled: vi.fn(() => false),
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

vi.mock('./_components/forgot-password-form', () => ({
  ForgotPasswordForm: () => null,
}));

import ForgotPasswordPage from './page';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ForgotPasswordPage — dormancy', () => {
  it('flag OFF (the prod default): 404s via notFound()', async () => {
    mocks.isCredentialsLoginEnabled.mockReturnValue(false);

    await expect(ForgotPasswordPage()).rejects.toThrow('NEXT_NOT_FOUND');
    expect(mocks.notFound).toHaveBeenCalledTimes(1);
  });

  it('flag ON: renders (no notFound)', async () => {
    mocks.isCredentialsLoginEnabled.mockReturnValue(true);

    const element = await ForgotPasswordPage();

    expect(element).toBeTruthy();
    expect(mocks.notFound).not.toHaveBeenCalled();
  });
});
