/**
 * apps/worker/src/orchestrators/_lib/send-gdpr-completion-email.ts
 *
 * S91 — GDPR-completion email wrapper for the gdpr-erasure orchestrator
 * (THIRD admin-triggered orchestrator class clone). Mirrors the S90
 * send-tenant-closure-email shape with surgical edits for the regulated-
 * data retention-hold notice.
 *
 * Per Q4 sign-off: minimal transactional body with retention-hold notice.
 * NO data-export attachment (legal complications + size limits per GDPR
 * Art 20; future S92+ candidate if regulator/customer requests).
 *
 * Recipient: confirmedSubjectEmail captured BEFORE the cascade ran (S91
 * element 3 — email-recipient-load-BEFORE-redaction). The cascade's
 * audit_log redaction step would have redacted the email from any
 * audit_log payloads by the time step 4 fires; loading the email at
 * step-4 time would return the redacted value.
 */

import { sendEmail, type SendEmailResult } from '@client/shared';

import { GdprCompletionEmailSendFailedError } from './gdpr-erasure-errors';

export interface SendGdprCompletionEmailOpts {
  userId: number;
  /** Pre-redaction email captured via the BullMQ job payload. */
  confirmedSubjectEmail: string;
  /** Cascade idempotencyKey — forwarded to Resend tags. */
  idempotencyKey: string;
  /** Erasure-request moment (ms) — embedded in the email body. */
  triggerTimestampMs: number;
  /** Erasure-request reference (regulatory basis recorded by admin). */
  requestReference: string;
  from?: string;
  env?: Record<string, string | undefined>;
}

export interface SendGdprCompletionEmailOk {
  ok: true;
  providerMessageId: string | null;
}

export async function sendGdprCompletionEmail(
  opts: SendGdprCompletionEmailOpts
): Promise<SendGdprCompletionEmailOk> {
  const result: SendEmailResult = await sendEmail(
    {
      to: opts.confirmedSubjectEmail,
      subject: `Your data-erasure request has been completed`,
      text: buildTextBody(opts),
      html: buildHtmlBody(opts),
      from: opts.from,
      tags: {
        cascade_idempotency_key: opts.idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, '_'),
        cascade_kind: 'gdpr_erasure_completion',
        user_id: String(opts.userId),
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new GdprCompletionEmailSendFailedError(
      result.kind,
      result.kind === 'misconfigured' ? result.reason : 'Resend SDK send returned error',
      result.kind === 'send-failed' ? result.error : undefined
    );
  }

  return { ok: true, providerMessageId: result.providerMessageId };
}

function buildTextBody(opts: SendGdprCompletionEmailOpts): string {
  const eraseDate = new Date(opts.triggerTimestampMs).toISOString().slice(0, 10);
  return [
    `Hello,`,
    ``,
    `This is a confirmation that your data-erasure request — reference`,
    `"${opts.requestReference}" — has been completed effective ${eraseDate}.`,
    ``,
    `What was erased:`,
    `  - Your user-authored chat messages (soft-deleted; retained for 30-day legal hold).`,
    `  - Your agent invocation history (soft-deleted; retained for 30-day legal hold).`,
    `  - Your two-factor authentication enrollment (TOTP secret + recovery codes).`,
    `  - PII fields in your audit-log history have been flagged for redaction.`,
    ``,
    `Per our retention policy your data is held for a 30-day window from`,
    `today (legal-hold semantics for restoration or completion-confirmation).`,
    `If you'd like to:`,
    `  - restore access during this window, OR`,
    `  - confirm full deletion after the window expires,`,
    `please reply to this email or contact support@example.com.`,
    ``,
    `If you didn't request this erasure, please contact us immediately.`,
    ``,
    `— Client Portal`,
    ``,
    `To unsubscribe from transactional notifications, reply with UNSUBSCRIBE.`,
  ].join('\n');
}

function buildHtmlBody(opts: SendGdprCompletionEmailOpts): string {
  const eraseDate = new Date(opts.triggerTimestampMs).toISOString().slice(0, 10);
  const safeRef = escapeHtml(opts.requestReference);
  return [
    `<p>Hello,</p>`,
    `<p>This is a confirmation that your data-erasure request — reference`,
    ` <em>${safeRef}</em> — has been completed effective`,
    ` <strong>${eraseDate}</strong>.</p>`,
    `<p><strong>What was erased:</strong></p>`,
    `<ul>`,
    `  <li>Your user-authored chat messages (soft-deleted; retained for 30-day legal hold).</li>`,
    `  <li>Your agent invocation history (soft-deleted; retained for 30-day legal hold).</li>`,
    `  <li>Your two-factor authentication enrollment (TOTP secret + recovery codes).</li>`,
    `  <li>PII fields in your audit-log history have been flagged for redaction.</li>`,
    `</ul>`,
    `<p>Per our retention policy your data is held for a 30-day window from`,
    ` today (legal-hold semantics for restoration or completion-confirmation).`,
    ` If you'd like to restore access during this window OR confirm full`,
    ` deletion after the window expires, please reply to this email or`,
    ` contact <a href="mailto:support@example.com">support@example.com</a>.</p>`,
    `<p>If you didn't request this erasure, please contact us immediately.</p>`,
    `<p>— Client Portal</p>`,
    `<hr />`,
    `<p style="font-size:12px;color:#666;">To unsubscribe from transactional`,
    ` notifications, reply with UNSUBSCRIBE.</p>`,
  ].join('');
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
