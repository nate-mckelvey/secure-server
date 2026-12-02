/**
 * Unit tests for the tenant-context middleware (P1-50a session 3 / S25).
 *
 * Phase 1 gate criterion 5: "tenantScopedQuery and adminScopedQuery
 * middleware tested." adminScopedQuery is exercised in the integration
 * suite + downstream callers; this file covers the tenant flavor.
 *
 * Coverage:
 *   - getTenantContext returns undefined outside a wrap.
 *   - isInsideTenantScopedQuery returns false outside a wrap.
 *   - tenantScopedQuery sets the binding and clears it after.
 *   - Nested wraps swap context and restore on inner exit.
 *   - Async work inside the wrap (Promise.all, microtasks) sees the
 *     binding (the AsyncLocalStorage promise — pun intended).
 *   - Validation: rejects tenant_id <= 0, non-integer tenant_id,
 *     and unknown scope kinds.
 *   - Errors inside the callback propagate without leaking the
 *     binding to surrounding code.
 */

import { describe, it, expect } from 'vitest';
import { tenantScopedQuery, getTenantContext, isInsideTenantScopedQuery } from './tenant';

describe('tenantScopedQuery (P1-50a session 3)', () => {
  it('returns undefined outside a wrap', () => {
    expect(getTenantContext()).toBeUndefined();
    expect(isInsideTenantScopedQuery()).toBe(false);
  });

  it('binds tenant context for the duration of the callback', async () => {
    expect(isInsideTenantScopedQuery()).toBe(false);
    const result = await tenantScopedQuery({ tenant_id: 42, scope: 'client' }, async () => {
      expect(isInsideTenantScopedQuery()).toBe(true);
      const ctx = getTenantContext();
      expect(ctx).toEqual({ tenant_id: 42, scope: 'client' });
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(isInsideTenantScopedQuery()).toBe(false);
    expect(getTenantContext()).toBeUndefined();
  });

  it('preserves the binding across awaited microtasks and Promise.all branches', async () => {
    await tenantScopedQuery({ tenant_id: 7, scope: 'prospect' }, async () => {
      await Promise.resolve();
      expect(getTenantContext()?.tenant_id).toBe(7);

      const [a, b] = await Promise.all([
        (async () => {
          await Promise.resolve();
          return getTenantContext()?.tenant_id;
        })(),
        (async () => {
          await new Promise((r) => setTimeout(r, 1));
          return getTenantContext()?.tenant_id;
        })(),
      ]);
      expect(a).toBe(7);
      expect(b).toBe(7);
    });
  });

  it('nesting swaps the binding and restores on inner exit', async () => {
    await tenantScopedQuery({ tenant_id: 1, scope: 'client' }, async () => {
      expect(getTenantContext()).toEqual({ tenant_id: 1, scope: 'client' });

      await tenantScopedQuery({ tenant_id: 2, scope: 'prospect' }, async () => {
        expect(getTenantContext()).toEqual({ tenant_id: 2, scope: 'prospect' });
      });

      // Inner wrap exited — outer binding restored.
      expect(getTenantContext()).toEqual({ tenant_id: 1, scope: 'client' });
    });

    expect(getTenantContext()).toBeUndefined();
  });

  it('errors inside the callback propagate without leaking the binding', async () => {
    await expect(
      tenantScopedQuery({ tenant_id: 99, scope: 'tenant-root' }, async () => {
        expect(getTenantContext()?.scope).toBe('tenant-root');
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    // Error didn't leave a stale binding behind.
    expect(getTenantContext()).toBeUndefined();
    expect(isInsideTenantScopedQuery()).toBe(false);
  });

  it('rejects tenant_id <= 0 (the pre-trigger INSERT sentinel)', async () => {
    await expect(
      tenantScopedQuery({ tenant_id: 0, scope: 'client' }, async () => 'unreachable')
    ).rejects.toThrow(/positive integer/);
    await expect(
      tenantScopedQuery({ tenant_id: -5, scope: 'client' }, async () => 'unreachable')
    ).rejects.toThrow(/positive integer/);
  });

  it('rejects non-integer tenant_id', async () => {
    await expect(
      tenantScopedQuery({ tenant_id: 1.5 as number, scope: 'client' }, async () => 'unreachable')
    ).rejects.toThrow(/positive integer/);
    await expect(
      tenantScopedQuery({ tenant_id: NaN as number, scope: 'client' }, async () => 'unreachable')
    ).rejects.toThrow(/positive integer/);
  });

  it('rejects unknown scope kinds', async () => {
    await expect(
      tenantScopedQuery(
        // @ts-expect-error — exercising the runtime guard
        { tenant_id: 1, scope: 'admin-context' },
        async () => 'unreachable'
      )
    ).rejects.toThrow(/scope must be/);
    await expect(
      tenantScopedQuery(
        // @ts-expect-error — exercising the runtime guard
        { tenant_id: 1, scope: '' },
        async () => 'unreachable'
      )
    ).rejects.toThrow(/scope must be/);
  });

  it('accepts all three valid scope kinds', async () => {
    await tenantScopedQuery({ tenant_id: 1, scope: 'client' }, async () => {
      expect(getTenantContext()?.scope).toBe('client');
    });
    await tenantScopedQuery({ tenant_id: 1, scope: 'prospect' }, async () => {
      expect(getTenantContext()?.scope).toBe('prospect');
    });
    await tenantScopedQuery({ tenant_id: 1, scope: 'tenant-root' }, async () => {
      expect(getTenantContext()?.scope).toBe('tenant-root');
    });
  });
});
