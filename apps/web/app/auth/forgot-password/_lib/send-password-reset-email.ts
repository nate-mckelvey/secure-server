/**
 * apps/web/app/auth/forgot-password/_lib/send-password-reset-email.ts
 *
 * S256 Path PE-3 — Resend wrapper for the password-reset email (clones
 * the S97 send-force-reauth-confirm-email shape). Synchronous Server
 * Action consumer; only reachable with CREDENTIALS_LOGIN_ENABLED on
 * (the action refuses first; the page 404s before that).
 *
 * Plaintext token leak surface (S95 codification): the plaintext flows
 * through this function's args + into the email body ONLY. NEVER in
 * Sentry breadcrumbs, log lines, or Resend tags (boolean issued-signal
 * instead).
 *
 * Returns a discriminated outcome instead of throwing (deviation from
 * the S97 wrapper, deliberate): the caller must return the constant
 * response EVEN when the send fails — an exception path that differed
 * between known and unknown emails would be an enumeration oracle.
 */

import { buildCredentialsPasswordResetLink, sendEmail, type SendEmailResult } from '@client/shared';

export interface SendPasswordResetEmailOpts {
  /** Subject userId (tag fingerprint only — never in the body). */
  userId: number;
  /** Account email; recipient. */
  userEmail: string;
  /** Greeting name; falls back to email-local part when null/empty. */
  userName: string | null;
  /** Plaintext token to embed in the reset link (NEVER persist). */
  resetTokenPlaintext: string;
  /** Token expiry (rendered human-readable in the body). */
  expiresAt: Date;
  /** Optional FROM override. Defaults to env RESEND_FROM_ADDRESS. */
  from?: string;
  /** Optional env override for unit tests. */
  env?: Record<string, string | undefined>;
}

export type SendPasswordResetEmailOutcome =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; reason: string };

export async function sendPasswordResetEmail(
  opts: SendPasswordResetEmailOpts
): Promise<SendPasswordResetEmailOutcome> {
  const result: SendEmailResult = await sendEmail(
    {
      to: opts.userEmail,
      subject: 'Reset your Client Portal password',
      text: buildTextBody(opts),
      html: buildHtmlBody(opts),
      from: opts.from,
      tags: {
        cascade_kind: 'credentials_password_reset',
        user_id: String(opts.userId),
        // S95 codification — boolean signal that a token-bearing link was
        // issued; the plaintext is NEVER in tags.
        reset_link_issued: 'true',
      },
    },
    opts.env
  );

  if (!result.ok) {
    return {
      ok: false,
      reason: result.kind === 'misconfigured' ? result.reason : 'Resend SDK send returned error',
    };
  }
  return { ok: true, providerMessageId: result.providerMessageId };
}

function buildTextBody(opts: SendPasswordResetEmailOpts): string {
  const greetingName = opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there';
  const resetLink = buildCredentialsPasswordResetLink(opts.resetTokenPlaintext);
  const expiryReadable = formatExpiry(opts.expiresAt);
  return [
    `Hi ${greetingName},`,
    ``,
    `Someone (hopefully you) asked to reset the password for your Client Portal`,
    `account. Set a new password by opening the link below within the next`,
    `hour (link expires ${expiryReadable}):`,
    ``,
    `  ${resetLink}`,
    ``,
    `Didn't request this?`,
    ` - You can safely ignore this email — your password stays unchanged and`,
    `   the link expires automatically.`,
    ` - If you're worried about account security, contact support@example.com.`,
    ``,
    `— Client Portal security`,
  ].join('\n');
}

function buildHtmlBody(opts: SendPasswordResetEmailOpts): string {
  const greetingName = escapeHtml(opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there');
  const resetLink = buildCredentialsPasswordResetLink(opts.resetTokenPlaintext);
  const expiryReadable = formatExpiry(opts.expiresAt);
  return [
    `<p>Hi ${greetingName},</p>`,
    `<p>Someone (hopefully you) asked to reset the password for your Client Portal`,
    ` account. Set a new password by opening the link below within the next`,
    ` hour (link expires ${expiryReadable}):</p>`,
    `<p><a href="${resetLink}">${resetLink}</a></p>`,
    `<p><strong>Didn&#39;t request this?</strong></p>`,
    `<ul>`,
    `  <li>You can safely ignore this email — your password stays unchanged`,
    `    and the link expires automatically.</li>`,
    `  <li>If you&#39;re worried about account security, contact`,
    `    <a href="mailto:support@example.com">support@example.com</a>.</li>`,
    `</ul>`,
    `<p>— Client Portal security</p>`,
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

function formatExpiry(d: Date): string {
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC`;
}
