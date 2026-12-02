/**
 * apps/web/app/account/security/2fa/regenerate-codes/confirm/actions.test.ts
 *
 * LOAD-BEARING: fresh recovery codes are issued only to the token owner's
 * own 2FA-verified session. The emailed link alone (mailbox access) must
 * not be enough — recovery codes substitute for the second factor.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SharedModule from '@client/shared';

const mocks = vi.hoisted(() => ({
  currentVerifiedUserId: vi.fn<() => Promise<number | null>>(),
  redeemAccountSecurityTokenByHash: vi.fn(),
  deleteUnusedRecoveryCodesByUserId: vi.fn(),
  insertRecoveryCodeBatch: vi.fn(),
  auditLog: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: () => '203.0.113.7' }),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ addBreadcrumb: vi.fn(), captureException: vi.fn() }));
vi.mock('@/lib/auth-helpers', () => ({
  currentVerifiedUserId: () => mocks.currentVerifiedUserId(),
}));
vi.mock('@/lib/audit-log', () => ({ auditLog: (e: unknown) => mocks.auditLog(e) }));
vi.mock('@/lib/rate-limit/per-ip', () => ({
  checkPerIpRateLimit: async () => ({ ok: true, kind: 'allowed' }),
}));
vi.mock('@client/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof SharedModule>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@client/db', () => ({
  redeemAccountSecurityTokenByHash: (o: unknown) => mocks.redeemAccountSecurityTokenByHash(o),
  deleteUnusedRecoveryCodesByUserId: (id: unknown) => mocks.deleteUnusedRecoveryCodesByUserId(id),
  insertRecoveryCodeBatch: (o: unknown) => mocks.insertRecoveryCodeBatch(o),
}));

import { confirmRegenerateRecoveryCodesAction } from './actions';

const REDEEMED_FOR_42 = {
  kind: 'ok',
  token: { id: 9, userId: 42, kind: 'two_factor_regenerate_codes', expiresAt: new Date() },
};

function form(token = 'tok-plaintext-1234567890abcdef'): FormData {
  const fd = new FormData();
  fd.set('token', token);
  return fd;
}

beforeEach(() => {
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.deleteUnusedRecoveryCodesByUserId.mockResolvedValue({ ok: true, deletedRows: 10 });
  mocks.insertRecoveryCodeBatch.mockResolvedValue({ ok: true });
});

describe('confirmRegenerateRecoveryCodesAction — owner session', () => {
  it('without a verified session: refuses before redeeming, issues nothing', async () => {
    mocks.currentVerifiedUserId.mockResolvedValue(null);
    const r = await confirmRegenerateRecoveryCodesAction(undefined, form());
    expect(r).toMatchObject({ ok: false, name: 'TwoFactorConfirmTokenNotFoundError' });
    expect(mocks.redeemAccountSecurityTokenByHash).not.toHaveBeenCalled();
    expect(mocks.insertRecoveryCodeBatch).not.toHaveBeenCalled();
  });

  it("with someone else's session: refuses, issues nothing", async () => {
    mocks.currentVerifiedUserId.mockResolvedValue(7);
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(REDEEMED_FOR_42);
    const r = await confirmRegenerateRecoveryCodesAction(undefined, form());
    expect(r).toMatchObject({ ok: false, name: 'TwoFactorConfirmTokenNotFoundError' });
    expect(mocks.deleteUnusedRecoveryCodesByUserId).not.toHaveBeenCalled();
    expect(mocks.insertRecoveryCodeBatch).not.toHaveBeenCalled();
  });

  it("with the owner's verified session: rotates and returns 10 codes", async () => {
    mocks.currentVerifiedUserId.mockResolvedValue(42);
    mocks.redeemAccountSecurityTokenByHash.mockResolvedValue(REDEEMED_FOR_42);
    const r = await confirmRegenerateRecoveryCodesAction(undefined, form());
    expect(r).toMatchObject({ ok: true, kind: 'regenerate_confirmed' });
    if (r.ok && r.kind === 'regenerate_confirmed') expect(r.recoveryCodes).toHaveLength(10);
    expect(mocks.insertRecoveryCodeBatch).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 42 })
    );
  });
});
