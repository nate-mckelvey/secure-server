/**
 * apps/web/lib/action-errors.ts
 *
 * Server Actions never throw to the client: they catch, and serialize the
 * error as `{ ok: false, name, message }`. Which errors are safe to show
 * verbatim is a per-action allowlist of typed error classes; everything else
 * collapses to the action's fallback so an unexpected error (a driver
 * message, a stack detail) never reaches the browser.
 *
 *   const toError = makeActionErrorMapper([RateLimitedError, NotFoundError], {
 *     name: 'DisableRequestUnknownError',
 *     message: 'Could not start the request. Please try again.',
 *   });
 *   …
 *   } catch (err) { return toError(err); }
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any constructor signature
type ErrorClass = abstract new (...args: any[]) => Error;

export interface ActionErrorResult {
  ok: false;
  name: string;
  message: string;
}

export type ActionErrorFallback =
  | { name: string; message: string }
  | ((err: unknown) => { name: string; message: string });

/**
 * The admin-surface fallback: the raw message of an unexpected error, for
 * founders and admins debugging their own console. Never use it on a
 * surface members or signed-out visitors reach.
 */
export const RAW_INTERNAL_ERROR: ActionErrorFallback = (err) => ({
  name: 'InternalError',
  message: err instanceof Error ? err.message : 'unknown error',
});

export function makeActionErrorMapper(
  known: readonly ErrorClass[],
  fallback: ActionErrorFallback
): (err: unknown) => ActionErrorResult {
  return (err) => {
    if (err instanceof Error && known.some((cls) => err instanceof cls)) {
      return { ok: false, name: err.name, message: err.message };
    }
    return { ok: false, ...(typeof fallback === 'function' ? fallback(err) : fallback) };
  };
}
