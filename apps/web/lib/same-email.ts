/**
 * apps/web/lib/same-email.ts
 *
 * Email identity comparison: trimmed and case-insensitive, and never true
 * when either side is missing. Used wherever a person is matched by email
 * (workflow process owners, feedback reviewers).
 */

export function sameEmail(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}
