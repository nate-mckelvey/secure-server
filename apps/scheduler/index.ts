/**
 * apps/scheduler/index.ts
 *
 * Entry point for the client-scheduler PM2 process.
 * Boots node-cron with the consolidated schedule from crons.ts.
 *
 * PM2 invokes this file (compiled to dist/index.js); the schedule is
 * registered once at boot and node-cron triggers handlers thereafter.
 *
 * Activated at: P15-65f (Phase 1.5).
 *
 * IMPORTANT: this process MUST run as exactly 1 PM2 instance.
 * See ecosystem.config.js comments for the client-scheduler block.
 */

import 'dotenv/config';
import { startScheduler } from './crons';
import { logger } from '@client/shared';

logger.info('scheduler.entry', {
  pid: process.pid,
  node: process.version,
  tz: process.env.TZ ?? 'unset',
});

if (process.env.TZ !== 'America/New_York') {
  logger.warn('scheduler.tz_mismatch', {
    expected: 'America/New_York',
    got: process.env.TZ ?? 'unset',
    note: 'Set TZ in ecosystem.config.js env block',
  });
}

void startScheduler();

// Surface unhandled rejections to logger + Sentry rather than crashing.
process.on('unhandledRejection', (reason) => {
  logger.error('scheduler.unhandled_rejection', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});
