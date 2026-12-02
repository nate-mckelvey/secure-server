/**
 * apps/web/lib/admin/load-approvals-overview.test.ts
 *
 * R3 — pure-surface tests for the approvals loader: proposal preview
 * rendering (pretty-print, clamp, garbage tolerance). The DB paths run
 * inside adminScopedQuery per the admin-loader canon and are exercised by
 * the page render + integration coverage.
 */

import { describe, expect, it } from 'vitest';

import { renderProposalPreview } from './load-approvals-overview';

describe('renderProposalPreview', () => {
  it('pretty-prints a normal payload', () => {
    const preview = renderProposalPreview({ target: 'hero', summary: 'tighten' });
    expect(preview).toContain('"target": "hero"');
    expect(preview).toContain('"summary": "tighten"');
  });

  it('clamps pathological payloads and says how much was cut', () => {
    const big = { blob: 'x'.repeat(5000) };
    const preview = renderProposalPreview(big, 2000);
    expect(preview.length).toBeLessThan(2200);
    expect(preview).toMatch(/more chars — full payload in the DB row/);
  });

  it('tolerates non-JSON-stringifiable input', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => renderProposalPreview(circular)).not.toThrow();
  });

  it('renders null/undefined without throwing', () => {
    expect(renderProposalPreview(null)).toBe('null');
    expect(() => renderProposalPreview(undefined)).not.toThrow();
  });
});
