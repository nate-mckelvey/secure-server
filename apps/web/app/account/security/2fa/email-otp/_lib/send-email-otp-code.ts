/**
 * apps/web/app/account/security/2fa/email-otp/_lib/send-email-otp-code.ts
 *
 * S112 — Resend wrapper for the email-OTP code delivery email. Used by BOTH
 * the enrollment send-code Server Action AND the sign-in send-code Server
 * Action — the email body is the same (6-digit code, 10-minute TTL,
 * "you requested this" explanation). The `purpose` tag discriminates
 * enrollment-vs-signin for downstream analytics + Sentry filtering.
 *
 * Synchronous Server Action consumer (not a BullMQ orchestrator — single
 * email side-effect of the send-code action; clones S97 send-force-reauth-
 * confirm-email.ts shape).
 *
 * Plaintext leak surface (S112 codification):
 *   The 6-digit plaintext code appears in the email body (text + HTML),
 *   the user's inbox, AND the Resend payload. NEVER in Resend tags,
 *   audit_log, Sentry, or logger. The `generationBatchId` (tag) is the
 *   correlation handle for cross-system tracing — NOT the code itself.
 */

import { sendEmail, type SendEmailResult } from '@client/shared';

export type EmailOtpPurpose = 'enrollment' | 'signin';

export interface SendEmailOtpCodeOpts {
  /** Owning user id — tag-only for cross-system tracing. */
  userId: number;
  /** Recipient address — snapshot at send time. */
  to: string;
  /** Optional display name for personalization. */
  toName?: string | null;
  /** Plaintext 6-digit code. NEVER persisted server-side; flows to inbox + dropped. */
  code: string;
  /** ISO timestamp the user can compute a countdown from. */
  expiresAt: Date;
  /** Distinguishes enrollment-send from signin-send for tags + body framing. */
  purpose: EmailOtpPurpose;
  /** Correlation handle for cross-row tracing (audit_log + Resend tags). */
  generationBatchId: string;
  /** Override 'from' header in tests / staging. */
  from?: string;
  /** Override env in tests. */
  env?: Record<string, string | undefined>;
}

export interface SendEmailOtpCodeOk {
  ok: true;
  providerMessageId: string | null;
}

export async function sendEmailOtpCode(opts: SendEmailOtpCodeOpts): Promise<SendEmailOtpCodeOk> {
  const greetingName = opts.toName?.trim() || opts.to.split('@')[0] || 'there';
  const ttlMinutes = Math.max(1, Math.round((opts.expiresAt.getTime() - Date.now()) / 60_000));
  const subject =
    opts.purpose === 'enrollment'
      ? 'Your Client Portal two-factor enrollment code'
      : 'Your Client Portal two-factor sign-in code';
  const reasonLine =
    opts.purpose === 'enrollment'
      ? "You're enabling two-factor authentication on your Client Portal account."
      : "You're signing in to your Client Portal account.";

  const text = [
    `Hi ${greetingName},`,
    ``,
    reasonLine,
    ``,
    `Your code is:`,
    ``,
    `  ${opts.code}`,
    ``,
    `It expires in about ${ttlMinutes} minute(s). Enter it on the page where you`,
    `requested it. Each code can only be used once.`,
    ``,
    `Didn't request this?`,
    ` - Ignore this email — your code can't be used without your action.`,
    ` - If you see repeated codes you didn't request, contact support@example.com.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>${escapeHtml(reasonLine)}</p>`,
    `<p>Your code is:</p>`,
    `<p style="font-size: 24px; font-weight: bold; letter-spacing: 4px;">${escapeHtml(opts.code)}</p>`,
    `<p>It expires in about <strong>${ttlMinutes} minute(s)</strong>. Enter it on the page where you`,
    ` requested it. Each code can only be used once.</p>`,
    `<p><strong>Didn't request this?</strong></p>`,
    `<ul>`,
    `  <li>Ignore this email — your code can't be used without your action.</li>`,
    `  <li>If you see repeated codes you didn't request, contact`,
    `      <a href="mailto:support@example.com">support@example.com</a>.</li>`,
    `</ul>`,
    `<p>— Client Portal security</p>`,
  ].join('');

  const result: SendEmailResult = await sendEmail(
    {
      to: opts.to,
      subject,
      text,
      html,
      from: opts.from,
      tags: {
        cascade_kind: 'two_factor_email_otp_code',
        purpose: opts.purpose,
        user_id: String(opts.userId),
        generation_batch_id: opts.generationBatchId,
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new Error(result.kind === 'misconfigured' ? result.reason : 'sendEmail returned non-ok');
  }

  return { ok: true, providerMessageId: result.providerMessageId };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
