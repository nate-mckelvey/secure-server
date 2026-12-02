/**
 * apps/web/app/not-found.test.ts
 *
 * S169 Path CT — guardrail asserting `app/not-found.tsx` exports
 * `dynamic = 'force-dynamic'`. The S163–S166 homepage-404 saga was rooted
 * in Next.js prerendering `_not-found.html` into the standalone build
 * tree; force-dynamic is the architectural defense against that bug class
 * re-emerging on a future Next.js upgrade.
 *
 * If this test fails, do NOT change the assertion — investigate why the
 * not-found route was made static.
 */

import { describe, expect, it, vi } from 'vitest';

// S172.1 — MarketingChrome now resolves auth state server-side via @/auth.
// The not-found page transitively pulls in next-auth, which Vitest can't
// resolve cleanly. Mock both before importing the module under test.
vi.mock('@/auth', () => ({
  auth: vi.fn(async () => null),
  signOut: vi.fn(async () => undefined),
}));
vi.mock('@/lib/admin/lookup-user', () => ({
  lookupUserById: vi.fn(async () => null),
}));

import * as notFoundModule from './not-found';

describe('app/not-found.tsx — S169 force-dynamic guard', () => {
  it('exports dynamic = "force-dynamic"', () => {
    expect((notFoundModule as { dynamic?: unknown }).dynamic).toBe('force-dynamic');
  });

  it('exports a default React component', () => {
    expect(typeof notFoundModule.default).toBe('function');
  });

  it('does not export `revalidate` (would conflict with force-dynamic)', () => {
    expect((notFoundModule as { revalidate?: unknown }).revalidate).toBeUndefined();
  });
});
