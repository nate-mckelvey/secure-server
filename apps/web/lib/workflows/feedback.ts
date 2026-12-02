/**
 * apps/web/lib/workflows/feedback.ts
 *
 * Phase D4 — who may submit, see and triage workflow feedback, and what a
 * valid submission / triage looks like. Pure (no DB, no Next).
 *
 *   submit  anyone who can open the workflow (canAccessWorkflow)
 *   see     founders, admins (IT) and builders see every workflow's
 *           feedback; a workflow's initiative owner sees that workflow's
 *   triage  founders, admins, and that workflow's initiative owner — v4:
 *           the owner decides what a submission becomes; builders see the
 *           queue but do not record outcomes
 *
 * Nothing a submission says changes a workflow. A triage outcome records a
 * decision; the change itself (rule, memory, SOP, case, code) is a PR.
 */

import { WORKFLOW_PACKAGES } from '@client/workflows';

import {
  WORKFLOW_DEPARTMENTS,
  canAccessWorkflow,
  hasWideAccess,
  workflowPackageForSurface,
  type AccessSubject,
} from '@/lib/access-model';
import { sameEmail } from '@/lib/same-email';

export const FEEDBACK_OUTCOMES = [
  'rule',
  'memory',
  'sop',
  'test_case',
  'code_fix',
  'nothing',
] as const;
export type FeedbackOutcome = (typeof FEEDBACK_OUTCOMES)[number];

export const FEEDBACK_OUTCOME_LABELS: Readonly<Record<FeedbackOutcome, string>> = {
  rule: 'Rule change',
  memory: 'Memory entry',
  sop: 'SOP revision',
  test_case: 'New test case',
  code_fix: 'Code fix',
  nothing: 'No change',
};

export const MAX_FEEDBACK_COMMENT = 2000;

/** Workflow key for a surface: the package key, else the surface slug. */
export function feedbackKeyForSurface(href: string): string {
  return workflowPackageForSurface(href)?.key ?? href.replace(/^\/admin\//, '');
}

/** Every workflow that can receive feedback, keyed for the queue. */
export function feedbackWorkflows(): Array<{
  key: string;
  surface: string;
  version: string | null;
}> {
  return Object.keys(WORKFLOW_DEPARTMENTS).map((surface) => ({
    key: feedbackKeyForSurface(surface),
    surface,
    version: workflowPackageForSurface(surface)?.version ?? null,
  }));
}

function initiativeOwnerOf(key: string): string | null {
  return WORKFLOW_PACKAGES.find((p) => p.manifest.key === key)?.manifest.initiativeOwner ?? null;
}

export function canSubmitFeedback(subject: AccessSubject, surface: string): boolean {
  return canAccessWorkflow(subject, surface);
}

/** Workflow keys whose feedback this person may see in the review queue. */
export function feedbackKeysVisibleTo(subject: Pick<AccessSubject, 'role' | 'email'>): string[] {
  const all = feedbackWorkflows().map((w) => w.key);
  if (hasWideAccess(subject.role)) return all;
  return all.filter((key) => sameEmail(subject.email, initiativeOwnerOf(key)));
}

export function canTriageFeedback(
  subject: Pick<AccessSubject, 'role' | 'email'>,
  workflowKey: string
): boolean {
  if (subject.role === 'founder' || subject.role === 'admin') return true;
  return sameEmail(subject.email, initiativeOwnerOf(workflowKey));
}

export type FeedbackInput = {
  rating: 'up' | 'down' | null;
  isSuggestion: boolean;
  comment: string | null;
  runRef: string | null;
};

export type ParsedFeedback = { ok: true; value: FeedbackInput } | { ok: false; message: string };

/** A submission needs at least a rating or a comment; a suggestion needs a comment. */
export function parseFeedbackInput(raw: {
  rating: unknown;
  isSuggestion: unknown;
  comment: unknown;
  runRef: unknown;
}): ParsedFeedback {
  const rating = raw.rating === 'up' || raw.rating === 'down' ? raw.rating : null;
  if (raw.rating !== null && raw.rating !== undefined && raw.rating !== '' && rating === null) {
    return { ok: false, message: 'Rating must be up or down.' };
  }
  const isSuggestion =
    raw.isSuggestion === true || raw.isSuggestion === 'on' || raw.isSuggestion === 'true';
  const comment =
    typeof raw.comment === 'string' && raw.comment.trim() !== '' ? raw.comment.trim() : null;
  if (comment && comment.length > MAX_FEEDBACK_COMMENT) {
    return { ok: false, message: `Keep comments under ${MAX_FEEDBACK_COMMENT} characters.` };
  }
  if (!rating && !comment)
    return { ok: false, message: 'Give a thumbs up or down, or write a comment.' };
  if (isSuggestion && !comment)
    return { ok: false, message: 'Describe the improvement you suggest.' };
  const runRef =
    typeof raw.runRef === 'string' && /^[\w:.-]{1,100}$/.test(raw.runRef) ? raw.runRef : null;
  return { ok: true, value: { rating, isSuggestion, comment, runRef } };
}

export function parseTriageOutcome(raw: unknown): FeedbackOutcome | null {
  return (FEEDBACK_OUTCOMES as readonly unknown[]).includes(raw) ? (raw as FeedbackOutcome) : null;
}
