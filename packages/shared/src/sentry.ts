/**
 * packages/shared/src/sentry.ts
 *
 * S298 — a tiny shared Sentry capture helper so non-web callers (the scheduler,
 * the worker) can fire a tagged `captureException` WITHOUT importing
 * `@sentry/node` directly. The scheduler app deliberately keeps no direct
 * `@sentry/node` dependency (see crons.ts / reengagement-sweep.ts notes); this
 * routes through @client/shared, which already depends on `@sentry/node` (used by
 * email/send.ts for resend.send_failed captures).
 *
 * Never throws — a Sentry transport failure (or no DSN configured) must never
 * break the caller. When Sentry is not initialized, `captureException` is a
 * no-op in the SDK, so this is safe to call unconditionally.
 */

import * as Sentry from '@sentry/node';

import { logger } from './logger';

/**
 * Capture an exception to Sentry with structured tags. Accepts an Error or any
 * value (wrapped in an Error). Swallows its own failures (logs a warn).
 */
export function captureExceptionToSentry(error: unknown, tags: Record<string, string> = {}): void {
  try {
    const err = error instanceof Error ? error : new Error(String(error));
    Sentry.captureException(err, { tags });
  } catch (captureErr) {
    logger.warn('sentry.capture_failed', {
      error: captureErr instanceof Error ? captureErr.message : String(captureErr),
    });
  }
}
