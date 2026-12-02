/**
 * packages/shared/src/credentials-password-reset-tokens.test.ts
 *
 * S256 Path PE-3 — surface-constant + delegate pins for the
 * forgot/reset-password token module. The byte-for-byte crypto behavior
 * is locked in crypto.test.ts; here we pin the SURFACE-SPECIFIC values
 * (kind string, 1h expiry, 5/24h budget, base URL) so a drift surfaces
 * at unit-test time, not in prod.
 */

import { describe, it, expect } from 'vitest';

import {
  CREDENTIALS_PASSWORD_RESET_BASE_URL_DEFAULT,
  CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_DAY,
  CREDENTIALS_PASSWORD_RESET_REQUEST_RATE_WINDOW_HOURS,
  CREDENTIALS_PASSWORD_RESET_TOKEN_BYTE_LENGTH,
  CREDENTIALS_PASSWORD_RESET_TOKEN_EXPIRY_HOURS,
  CREDENTIALS_PASSWORD_RESET_TOKEN_KIND,
  buildCredentialsPasswordResetLink,
  computeCredentialsPasswordResetTokenExpiry,
  generateCredentialsPasswordResetToken,
  hashCredentialsPasswordResetToken,
} from './credentials-password-reset-tokens';
import { hashToken } from './crypto';

describe('credentials-password-reset-tokens — surface constants', () => {
  it('kind matches the migration-0076 enum value', () => {
    expect(CREDENTIALS_PASSWORD_RESET_TOKEN_KIND).toBe('credentials_password_reset');
  });

  it('expiry is 1 hour (the S97 user-facing security-action window)', () => {
    expect(CREDENTIALS_PASSWORD_RESET_TOKEN_EXPIRY_HOURS).toBe(1);
  });

  it('per-user budget mirrors the S97 5/24h shape', () => {
    expect(CREDENTIALS_PASSWORD_RESET_REQUEST_MAX_PER_DAY).toBe(5);
    expect(CREDENTIALS_PASSWORD_RESET_REQUEST_RATE_WINDOW_HOURS).toBe(24);
  });

  it('token entropy is the 256-bit house default', () => {
    expect(CREDENTIALS_PASSWORD_RESET_TOKEN_BYTE_LENGTH).toBe(32);
  });

  it('base URL points at the public /auth/reset-password page', () => {
    expect(CREDENTIALS_PASSWORD_RESET_BASE_URL_DEFAULT).toBe(
      'https://portal.example.com/auth/reset-password'
    );
  });
});

describe('credentials-password-reset-tokens — delegates', () => {
  it('generate → hash parity with the canonical crypto primitive', () => {
    const generated = generateCredentialsPasswordResetToken();
    expect(generated.hash).toBe(hashToken(generated.plaintext));
    expect(hashCredentialsPasswordResetToken(generated.plaintext)).toBe(generated.hash);
  });

  it('builds the canonical token-bearing link', () => {
    const link = buildCredentialsPasswordResetLink('tok-aaa');
    expect(link).toBe('https://portal.example.com/auth/reset-password?token=tok-aaa');
  });

  it('honors a baseUrl override', () => {
    const link = buildCredentialsPasswordResetLink(
      'tok-aaa',
      'http://localhost:3000/auth/reset-password'
    );
    expect(link).toBe('http://localhost:3000/auth/reset-password?token=tok-aaa');
  });

  it('computes a +1h expiry', () => {
    const issuedAt = new Date('2026-06-12T12:00:00.000Z');
    expect(computeCredentialsPasswordResetTokenExpiry(issuedAt).toISOString()).toBe(
      '2026-06-12T13:00:00.000Z'
    );
  });
});
