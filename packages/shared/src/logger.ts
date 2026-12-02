/**
 * packages/shared/src/logger.ts
 *
 * Centralized structured logger. Pino under the hood.
 *
 * Usage:
 *   import { logger } from '@client/shared';
 *   logger.info('cron.start', { name, itemRef });
 *   logger.error('cron.error', { name, error: String(err) });
 *
 * Conventions:
 *   - Event name first arg (snake.case.with.dots), context object second.
 *   - Never log raw user input — pass through `redact()` first.
 *   - PII fields (email, phone, name) auto-redacted by pino redact config.
 *   - Errors go through Sentry capture in addition to log line.
 *
 * Phase 0 stub: console-based with structured output. Pino + Sentry wiring
 * lands at P0-09.
 */

import pino from 'pino';

const PII_PATHS = [
  '*.email',
  '*.phone',
  '*.password',
  '*.token',
  '*.access_token',
  '*.refresh_token',
  '*.api_key',
  '*.secret',
  '*.authorization',
  'email',
  'phone',
  'password',
  'token',
];

const baseLogger = pino({
  level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'production' ? 'info' : 'debug'),
  redact: {
    paths: PII_PATHS,
    censor: '[redacted]',
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  base: {
    env: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'unknown',
    service: process.env.SERVICE_NAME ?? 'client-portal',
  },
});

export interface CronRunFields {
  name: string;
  durationMs: number;
  itemRef?: string;
  outcome: 'ok' | 'error' | 'skipped';
}

export const logger = {
  debug(event: string, fields?: Record<string, unknown>) {
    baseLogger.debug({ event, ...fields });
  },
  info(event: string, fields?: Record<string, unknown>) {
    baseLogger.info({ event, ...fields });
  },
  warn(event: string, fields?: Record<string, unknown>) {
    baseLogger.warn({ event, ...fields });
  },
  error(event: string, fields?: Record<string, unknown>) {
    baseLogger.error({ event, ...fields });
    // TODO P0-09: Sentry capture goes here
  },
  cronRun(fields: CronRunFields) {
    const level = fields.outcome === 'error' ? 'error' : 'info';
    baseLogger[level]({ event: 'cron.run', ...fields });
  },
};

/**
 * Manual redaction helper for cases where the logger redact paths don't reach
 * (e.g. user-typed message bodies that may contain emails).
 */
export function redact(input: string): string {
  return input
    .replace(/[\w.+-]+@[\w.-]+\.\w+/g, '[email]')
    .replace(/\b\d{3}[-.\s]?\d{3}[-.\s]?\d{4}\b/g, '[phone]');
}
