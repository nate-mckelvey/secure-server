/**
 * apps/web/lib/typed-confirm.ts
 *
 * The "type the name to confirm" guardrail on high-blast-radius actions
 * (force-disable 2FA, set a password, clear a queue, trigger a cron,
 * remove a passkey). Both sides are trimmed; an empty entry never matches,
 * even against an empty expected value.
 *
 * `caseInsensitive` is for identifiers people retype loosely (queue and cron
 * names). Emails and device names compare exactly.
 */

export function typedConfirmMatches(
  typed: unknown,
  expected: string,
  opts: { caseInsensitive?: boolean } = {}
): boolean {
  if (typeof typed !== 'string') return false;
  let a = typed.trim();
  let b = expected.trim();
  if (a.length === 0) return false;
  if (opts.caseInsensitive) {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  return a === b;
}
