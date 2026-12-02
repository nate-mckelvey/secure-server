/**
 * apps/web/lib/workflows/feedback.test.ts
 *
 * D4 feedback rules. LOAD-BEARING pins:
 *   - a submission needs a rating or a comment; a suggestion needs a comment
 *   - only people who can open the workflow may submit
 *   - founders / admins / builders see every workflow's feedback; an
 *     initiative owner sees only theirs; members see none
 *   - only founders, admins and the initiative owner record triage outcomes
 *     (builders see the queue but do not triage)
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import {
  canSubmitFeedback,
  canTriageFeedback,
  feedbackKeyForSurface,
  feedbackKeysVisibleTo,
  feedbackWorkflows,
  parseFeedbackInput,
  parseTriageOutcome,
} from './feedback';

// invoice-check's manifest names this initiative owner.
const OWNER = 'Owner@Example.com';

describe('parseFeedbackInput', () => {
  const base = { rating: null, isSuggestion: null, comment: null, runRef: null };

  it('accepts a thumbs up alone', () => {
    expect(parseFeedbackInput({ ...base, rating: 'up' })).toMatchObject({
      ok: true,
      value: { rating: 'up', comment: null, isSuggestion: false },
    });
  });

  it('accepts a comment alone, trimmed', () => {
    expect(parseFeedbackInput({ ...base, comment: '  missed line 4  ' })).toMatchObject({
      ok: true,
      value: { rating: null, comment: 'missed line 4' },
    });
  });

  it('accepts a suggestion on a GOOD result', () => {
    const r = parseFeedbackInput({
      ...base,
      rating: 'up',
      isSuggestion: 'on',
      comment: 'add fuel',
    });
    expect(r).toMatchObject({ ok: true, value: { rating: 'up', isSuggestion: true } });
  });

  it('rejects an empty submission, a suggestion without words, and a bogus rating', () => {
    expect(parseFeedbackInput(base).ok).toBe(false);
    expect(parseFeedbackInput({ ...base, rating: 'up', isSuggestion: 'on' }).ok).toBe(false);
    expect(parseFeedbackInput({ ...base, rating: 'meh' }).ok).toBe(false);
  });

  it('rejects an over-long comment and drops a malformed run reference', () => {
    expect(parseFeedbackInput({ ...base, comment: 'x'.repeat(2001) }).ok).toBe(false);
    const r = parseFeedbackInput({ ...base, rating: 'down', runRef: 'run:7; DROP' });
    expect(r).toMatchObject({ ok: true, value: { runRef: null } });
  });
});

describe('workflow keys', () => {
  it('uses the package key for packaged workflows and the surface slug otherwise', () => {
    expect(feedbackKeyForSurface('/admin/invoice-check')).toBe('invoice-check');
    expect(feedbackKeyForSurface('/admin/unpackaged-report')).toBe('unpackaged-report');
    expect(
      feedbackWorkflows()
        .map((w) => w.key)
        .sort()
    ).toEqual(['invoice-check']);
  });

  it('records the package version where there is one', () => {
    const invoice = feedbackWorkflows().find((w) => w.key === 'invoice-check');
    expect(invoice?.version).toMatch(/^\d+\.\d+\.\d+$/);
  });
});

describe('who may submit, see and triage', () => {
  it('submitting follows workflow access', () => {
    const liveStages = { 'invoice-check': 'production' };
    expect(
      canSubmitFeedback(
        { role: 'client_user', departmentKey: 'accounting', liveStages },
        '/admin/invoice-check'
      )
    ).toBe(true);
    expect(
      canSubmitFeedback(
        { role: 'operator', departmentKey: 'operations', liveStages },
        '/admin/invoice-check'
      )
    ).toBe(false);
  });

  it('founders, admins and builders see every workflow; members see none', () => {
    for (const role of ['founder', 'admin', 'builder']) {
      expect(feedbackKeysVisibleTo({ role, email: 'x@y' })).toEqual(['invoice-check']);
    }
    expect(feedbackKeysVisibleTo({ role: 'operator', email: 'staff@client.test' })).toEqual([]);
  });

  it("the initiative owner sees their workflow's feedback, even as a member (email case-insensitive)", () => {
    expect(feedbackKeysVisibleTo({ role: 'client_user', email: OWNER })).toEqual(['invoice-check']);
  });

  it('builders see the queue but do not triage; founders, admins and the owner do', () => {
    expect(canTriageFeedback({ role: 'builder', email: 'b@x' }, 'invoice-check')).toBe(false);
    expect(canTriageFeedback({ role: 'founder', email: 'f@x' }, 'unpackaged-report')).toBe(true);
    expect(canTriageFeedback({ role: 'admin', email: 'it@x' }, 'unpackaged-report')).toBe(true);
    expect(canTriageFeedback({ role: 'client_user', email: OWNER }, 'invoice-check')).toBe(true);
    expect(canTriageFeedback({ role: 'client_user', email: OWNER }, 'unpackaged-report')).toBe(
      false
    );
  });

  it('only known triage outcomes are accepted', () => {
    expect(parseTriageOutcome('test_case')).toBe('test_case');
    expect(parseTriageOutcome('delete_workflow')).toBeNull();
  });
});
