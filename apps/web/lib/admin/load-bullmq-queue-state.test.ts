/**
 * apps/web/lib/admin/load-bullmq-queue-state.test.ts
 *
 * S131 — Unit tests for the pure exports of the load-bullmq-queue-state
 * helper. The full per-queue + Redis-backed integration coverage lives in
 * `apps/web/app/admin/queues/page.integration.test.ts` using
 * the S117 BullMQ harness.
 */

import { describe, expect, it } from 'vitest';

import {
  FAILED_REASON_TRUNCATE_CHARS,
  isBullmqQueueRow,
  truncateFailedReason,
  type BullmqQueueResult,
} from './load-bullmq-queue-state';

describe('truncateFailedReason', () => {
  it('returns empty string for null', () => {
    expect(truncateFailedReason(null)).toBe('');
  });

  it('returns empty string for undefined', () => {
    expect(truncateFailedReason(undefined)).toBe('');
  });

  it('returns the input unchanged when under the cap', () => {
    expect(truncateFailedReason('boom')).toBe('boom');
  });

  it('returns the input unchanged when EXACTLY at the cap', () => {
    const exact = 'x'.repeat(FAILED_REASON_TRUNCATE_CHARS);
    expect(truncateFailedReason(exact)).toBe(exact);
  });

  it('truncates strings over the cap and appends a marker', () => {
    const long = 'a'.repeat(FAILED_REASON_TRUNCATE_CHARS + 50);
    const out = truncateFailedReason(long);
    expect(out.startsWith('a'.repeat(FAILED_REASON_TRUNCATE_CHARS))).toBe(true);
    expect(out.endsWith('… (truncated)')).toBe(true);
  });

  it('scrubs a long payload-echo string by truncation', () => {
    // Realistic shape: BullMQ stack traces sometimes embed the input payload.
    // No fake secret tokens here — Gitleaks `generic-api-key` rule fires on
    // realistic-looking key shapes (S106 GITLEAKS-ALLOWLIST-SCOPE: remove the
    // string, don't allowlist). We exercise the DEFENSE FORM (truncation
    // marker + length bound) using only generic identifiers + filler.
    const payloadEcho =
      'Error: send-failed\n  at handler (/app/node_modules/x/dist/index.js:42:7)\n' +
      '  payload: { recipient: "<redacted>", subject: "<redacted>", ' +
      'opaque: "' +
      'X'.repeat(FAILED_REASON_TRUNCATE_CHARS * 2) +
      '" }';
    const out = truncateFailedReason(payloadEcho);
    expect(out.length).toBeLessThanOrEqual(FAILED_REASON_TRUNCATE_CHARS + '… (truncated)'.length);
    expect(out.endsWith('… (truncated)')).toBe(true);
  });
});

describe('isBullmqQueueRow', () => {
  it('returns true for healthy queue rows', () => {
    const row: BullmqQueueResult = {
      name: 'gdpr-erasure',
      counts: {
        waiting: 0,
        active: 0,
        completed: 0,
        failed: 0,
        delayed: 0,
        paused: 0,
        prioritized: 0,
        'waiting-children': 0,
      },
      latestFailed: [],
      queuePaused: false,
    };
    expect(isBullmqQueueRow(row)).toBe(true);
  });

  it('returns false for unreachable queue rows', () => {
    const row: BullmqQueueResult = {
      name: 'gdpr-erasure',
      unreachable: true,
      error: 'timed out',
    };
    expect(isBullmqQueueRow(row)).toBe(false);
  });
});
