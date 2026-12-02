/**
 * apps/web/app/admin/approvals/_lib/decision-input.ts
 *
 * R3 — pure helpers for the approval-decision actions, split out of
 * actions.ts because 'use server' modules may only export async functions.
 * Exported for direct unit testing.
 */

import { PENDING_ACTION_CHECK_VIOLATED_ERRNO } from '@client/db';

export interface CoercedDecisionInput {
  pendingActionId: number;
  reason: string;
}

/**
 * Validate the (id, reason) pair from a decision form. Returns a string
 * error for invalid shapes. Reason: non-empty post-trim, ≤ 2000 chars
 * (decision_reason is TEXT; the bound keeps audit_reason sane).
 */
export function coerceDecisionInput(
  rawId: unknown,
  rawReason: unknown
): CoercedDecisionInput | { error: string } {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id <= 0) return { error: 'Invalid pending action id.' };
  if (typeof rawReason !== 'string') return { error: 'A decision reason is required.' };
  const reason = rawReason.trim();
  if (reason.length === 0) return { error: 'A decision reason is required.' };
  if (reason.length > 2000) return { error: 'Reason too long (2000 chars max).' };
  return { pendingActionId: id, reason };
}

/** Classify a caught error: MySQL CHECK violation (errno 3819) vs everything else. */
export function isCheckViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { errno?: number }).errno === PENDING_ACTION_CHECK_VIOLATED_ERRNO
  );
}
