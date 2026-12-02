/**
 * packages/shared/src/production-health-substrates.test.ts
 *
 * S140 Path BQ — unit tests for the PRODUCTION_HEALTH_SUBSTRATES registry +
 * findProductionHealthSubstrate lookup. Pure shape + invariant checks; full
 * end-to-end coverage of the loader probing each substrate lives at
 * apps/web/lib/admin/load-production-health.test.ts.
 */

import { describe, expect, it } from 'vitest';

import {
  PRODUCTION_HEALTH_SUBSTRATES,
  findProductionHealthSubstrate,
  type ProductionHealthSubstrateSlug,
} from './production-health-substrates';

describe('PRODUCTION_HEALTH_SUBSTRATES registry', () => {
  it('has exactly 2 substrate entries (DB + Redis chassis substrates)', () => {
    expect(PRODUCTION_HEALTH_SUBSTRATES).toHaveLength(2);
  });

  it('exposes DB + Redis as critical substrates', () => {
    const dbEntry = PRODUCTION_HEALTH_SUBSTRATES.find((s) => s.slug === 'db');
    const redisEntry = PRODUCTION_HEALTH_SUBSTRATES.find((s) => s.slug === 'redis');
    expect(dbEntry?.critical).toBe(true);
    expect(redisEntry?.critical).toBe(true);
  });

  it('every entry carries a non-empty label and description', () => {
    for (const entry of PRODUCTION_HEALTH_SUBSTRATES) {
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
    }
  });

  it('has no duplicate slugs', () => {
    const slugs = PRODUCTION_HEALTH_SUBSTRATES.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  it('renders in the canonical order db → redis', () => {
    const expected: ProductionHealthSubstrateSlug[] = ['db', 'redis'];
    expect(PRODUCTION_HEALTH_SUBSTRATES.map((s) => s.slug)).toEqual(expected);
  });
});

describe('findProductionHealthSubstrate', () => {
  it('returns the matching entry for each known slug', () => {
    for (const entry of PRODUCTION_HEALTH_SUBSTRATES) {
      expect(findProductionHealthSubstrate(entry.slug)).toBe(entry);
    }
  });

  it('returns null for an unknown slug', () => {
    expect(findProductionHealthSubstrate('not-a-substrate')).toBeNull();
    expect(findProductionHealthSubstrate('')).toBeNull();
  });
});
