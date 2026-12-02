/**
 * apps/web/lib/admin/load-orchestrator-dlq.test.ts
 *
 * Direct unit coverage for the pure exports of load-orchestrator-dlq.ts
 * (kind extraction + drilldown URL derivation).
 */

import { describe, it, expect } from 'vitest';

import { ORCHESTRATOR_QUEUE_NAMES } from '@client/shared';

import {
  CASCADE_KINDS,
  extractCascadeKindFromActionType,
  deriveDrilldownUrl,
} from './load-orchestrator-dlq';

describe('extractCascadeKindFromActionType', () => {
  it.each(CASCADE_KINDS)('extracts %s from its canonical actionType', (kind) => {
    expect(extractCascadeKindFromActionType(`orchestrator.${kind}.dead_letter`)).toBe(kind);
  });

  it('returns "unknown" for the removed orchestrators of the previous project', () => {
    for (const kind of ['close_cascade', 'convert_to_client', 'reengage_prospect']) {
      expect(extractCascadeKindFromActionType(`orchestrator.${kind}.dead_letter`)).toBe('unknown');
    }
  });

  it('returns "unknown" for malformed actionType', () => {
    expect(extractCascadeKindFromActionType('orchestrator.gdpr_erasure.started')).toBe('unknown');
    expect(extractCascadeKindFromActionType('admin.user.gdpr_erase_with_cascade.started')).toBe(
      'unknown'
    );
    expect(extractCascadeKindFromActionType('')).toBe('unknown');
    expect(extractCascadeKindFromActionType('not-a-pattern')).toBe('unknown');
  });

  it('does not match dotted-extension actionTypes (only exact .dead_letter suffix)', () => {
    expect(extractCascadeKindFromActionType('orchestrator.gdpr_erasure.dead_letter.extra')).toBe(
      'unknown'
    );
  });

  it('does not match hyphen-shaped kind names (canonical uses underscores)', () => {
    expect(extractCascadeKindFromActionType('orchestrator.gdpr-erasure.dead_letter')).toBe(
      'unknown'
    );
  });
});

describe('deriveDrilldownUrl', () => {
  it('derives /admin/users/[id] for gdpr_erasure + targetType=user', () => {
    expect(deriveDrilldownUrl('gdpr_erasure', 'user', 13)).toBe('/admin/users/13');
  });

  it('returns null for gdpr_erasure with a mismatched targetType', () => {
    expect(deriveDrilldownUrl('gdpr_erasure', 'client', 13)).toBeNull();
  });

  it('returns null for cleanup_tokens (system-wide, no target page)', () => {
    expect(deriveDrilldownUrl('cleanup_tokens', 'system', 1)).toBeNull();
  });

  it('returns null for unknown kind', () => {
    expect(deriveDrilldownUrl('unknown', 'user', 42)).toBeNull();
  });

  it('returns null when targetId is null', () => {
    expect(deriveDrilldownUrl('gdpr_erasure', 'user', null)).toBeNull();
  });
});

describe('CASCADE_KINDS allowlist', () => {
  it('matches the queues apps/worker consumes', () => {
    expect([...CASCADE_KINDS].map((k) => k.replace(/_/g, '-')).sort()).toEqual(
      [...ORCHESTRATOR_QUEUE_NAMES].sort()
    );
  });
});
