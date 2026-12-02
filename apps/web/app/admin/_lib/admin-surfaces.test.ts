/**
 * apps/web/app/admin/_lib/admin-surfaces.test.ts
 *
 * Registry integrity tests for the /admin index inventory.
 *
 * The /admin landing surface enumerates every founder-only resource at
 * apps/web/app/admin/<resource>/. The registry MUST stay in lockstep with
 * the filesystem; these tests guardrail the registry shape so a stale
 * entry / typo trips at CI rather than at "where is /admin/foo?" time.
 */

import { describe, expect, it } from 'vitest';

import { DATA_STREAM_SURFACES, WORKFLOW_DEPARTMENTS } from '@/lib/access-model';
import { WORKFLOW_PACKAGES } from '@client/workflows';

import {
  ADMIN_SURFACE_CATEGORIES,
  ADMIN_SURFACES,
  type AdminSurfaceCategory,
} from './admin-surfaces';

const CATEGORY_KEYS = new Set<AdminSurfaceCategory>(ADMIN_SURFACE_CATEGORIES.map((c) => c.key));

describe('ADMIN_SURFACE_CATEGORIES', () => {
  it('declares between 3 and 6 categories', () => {
    // Bound on either side so a future refactor that collapses everything
    // to "all" OR explodes into 20 micro-categories trips the gate.
    expect(ADMIN_SURFACE_CATEGORIES.length).toBeGreaterThanOrEqual(3);
    expect(ADMIN_SURFACE_CATEGORIES.length).toBeLessThanOrEqual(6);
  });

  it('declares unique category keys', () => {
    const keys = ADMIN_SURFACE_CATEGORIES.map((c) => c.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('declares non-empty label + description on every category', () => {
    for (const cat of ADMIN_SURFACE_CATEGORIES) {
      expect(cat.label.length).toBeGreaterThan(0);
      expect(cat.description.length).toBeGreaterThan(0);
    }
  });

  it('expected canonical categories are present', () => {
    expect(CATEGORY_KEYS.has('customers')).toBe(true);
    expect(CATEGORY_KEYS.has('workflows')).toBe(true);
    expect(CATEGORY_KEYS.has('observability')).toBe(true);
    expect(CATEGORY_KEYS.has('operations')).toBe(true);
    expect(CATEGORY_KEYS.has('settings')).toBe(true);
  });
});

describe('access-model parity', () => {
  it('every workflow is department-tagged, and every tag names a real workflow', () => {
    // An untagged workflow would be invisible to every member; a stale tag
    // would point at nothing. Either is a silent access bug.
    const workflows = ADMIN_SURFACES.filter((s) => s.category === 'workflows').map((s) => s.href);
    expect([...workflows].sort()).toEqual(Object.keys(WORKFLOW_DEPARTMENTS).sort());
    for (const departments of Object.values(WORKFLOW_DEPARTMENTS)) {
      expect(departments.length).toBeGreaterThan(0);
    }
  });

  it('every workflow package names a real workflow surface and the same departments', () => {
    // The manifest is what reviewers read; it must not disagree with the
    // rule that actually gates the page.
    for (const pkg of WORKFLOW_PACKAGES) {
      const { surface, departments, key } = pkg.manifest;
      expect(WORKFLOW_DEPARTMENTS[surface], `${key}: ${surface} is not a workflow`).toBeDefined();
      expect([...departments].sort(), key).toEqual([...WORKFLOW_DEPARTMENTS[surface]!].sort());
    }
  });

  it('every data-stream entry is a registered, non-workflow surface', () => {
    const hrefs = new Set(ADMIN_SURFACES.map((s) => s.href));
    for (const href of DATA_STREAM_SURFACES) {
      expect(hrefs.has(href), `${href} is not in ADMIN_SURFACES`).toBe(true);
      expect(ADMIN_SURFACES.find((s) => s.href === href)?.category).not.toBe('workflows');
    }
  });
});

describe('ADMIN_SURFACES', () => {
  it('declares at least 15 surfaces (one per top-level admin subdir)', () => {
    // Lower-bound only — adding new admin surfaces should push the count
    // up. If this trips because a surface was removed, update the bound
    // intentionally rather than masking the deletion.
    expect(ADMIN_SURFACES.length).toBeGreaterThanOrEqual(15);
  });

  it('declares unique hrefs across all surfaces', () => {
    const hrefs = ADMIN_SURFACES.map((s) => s.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
  });

  it('every href starts with /admin/', () => {
    for (const surface of ADMIN_SURFACES) {
      expect(surface.href.startsWith('/admin/')).toBe(true);
    }
  });

  it('every surface references a valid category key', () => {
    for (const surface of ADMIN_SURFACES) {
      expect(CATEGORY_KEYS.has(surface.category)).toBe(true);
    }
  });

  it('every surface has non-empty label + description', () => {
    for (const surface of ADMIN_SURFACES) {
      expect(surface.label.length).toBeGreaterThan(0);
      expect(surface.description.length).toBeGreaterThan(0);
    }
  });

  it('every category has at least one surface', () => {
    for (const category of ADMIN_SURFACE_CATEGORIES) {
      const surfaces = ADMIN_SURFACES.filter((s) => s.category === category.key);
      expect(surfaces.length).toBeGreaterThan(0);
    }
  });

  it('canonical observability surfaces are categorized as observability', () => {
    const expectObservability = [
      '/admin/production-health',
      '/admin/audit-log',
      '/admin/agent-invocations',
      '/admin/queues',
    ];
    for (const href of expectObservability) {
      const surface = ADMIN_SURFACES.find((s) => s.href === href);
      expect(surface, `expected surface entry for ${href}`).toBeDefined();
      expect(surface?.category).toBe('observability');
    }
  });

  it('client surfaces are categorized as customers', () => {
    const customers = ['/admin/company-account', '/admin/connections'];
    for (const href of customers) {
      const surface = ADMIN_SURFACES.find((s) => s.href === href);
      expect(surface?.category).toBe('customers');
    }
  });

  it('settings surfaces are categorized as settings', () => {
    const settings = ['/admin/users'];
    for (const href of settings) {
      const surface = ADMIN_SURFACES.find((s) => s.href === href);
      expect(surface?.category).toBe('settings');
    }
  });
});
