/**
 * apps/web/app/account/security/2fa/email-otp/disable/_lib/
 *   send-email-otp-disable-confirm-email.ts
 *
 * S113 — Resend wrapper for the disable-email-OTP confirmation email.
 * Clones the S98 send-disable-confirm-email shape verbatim with email-OTP-
 * specific subject + body. The plaintext token flows through this function's
 * args into the email body, then is dropped.
 */

import { buildTokenLink, sendEmail, type SendEmailResult } from '@client/shared';

import { EmailOtpDisableEmailSendFailedError } from '../../_lib/action-types';

const CONFIRM_BASE_URL_DEFAULT =
  'https://portal.example.com/account/security/2fa/email-otp/disable/confirm';

export interface SendEmailOtpDisableConfirmEmailOpts {
  userId: number;
  userEmail: string;
  userName: string | null;
  confirmTokenPlaintext: string;
  expiresAt: Date;
  requestedIp: string | null;
  from?: string;
  env?: Record<string, string | undefined>;
}

export async function sendEmailOtpDisableConfirmEmail(
  opts: SendEmailOtpDisableConfirmEmailOpts
): Promise<{ ok: true; providerMessageId: string | null }> {
  const greetingName = opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there';
  const confirmLink = buildTokenLink({
    plaintext: opts.confirmTokenPlaintext,
    baseUrl: CONFIRM_BASE_URL_DEFAULT,
  });
  const expiryReadable = formatExpiry(opts.expiresAt);
  const ipLine = opts.requestedIp
    ? `Requested from approximate location: ${opts.requestedIp}`
    : 'Requested from an unknown location.';

  const text = [
    `Hi ${greetingName},`,
    ``,
    `You (or someone signed in to your Client Portal account) requested to`,
    `DISABLE email-OTP two-factor authentication. Confirm within the next hour:`,
    ``,
    `  ${confirmLink}`,
    ``,
    `${ipLine}`,
    ``,
    `What happens when you confirm:`,
    ` - You'll be asked for a fresh email-OTP code OR a recovery code.`,
    `   (We require both email confirmation AND a working second factor.)`,
    ` - All your pending email-OTP codes are deleted.`,
    ` - All your unused recovery codes are deleted.`,
    ` - All your OTHER sessions are signed out (security precaution).`,
    ` - The device that confirms stays signed in.`,
    ` - Link expires ${expiryReadable}.`,
    ``,
    `Didn't request this?`,
    ` - DO NOT click the link. Your 2FA stays active.`,
    ` - Contact support@example.com immediately — your account may be compromised.`,
    ``,
    `Lost access to recovery codes AND can't receive email?`,
    ` - Contact support@example.com. Self-service disable always requires a working second factor.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>You (or someone signed in to your Client Portal account) requested to`,
    ` <strong>DISABLE</strong> email-OTP two-factor authentication. Confirm`,
    ` within the next hour:</p>`,
    `<p><a href="${confirmLink}">${confirmLink}</a></p>`,
    `<p style="font-size:12px;color:#666;">${ipLine}</p>`,
    `<p><strong>What happens when you confirm:</strong></p>`,
    `<ul>`,
    `  <li>You&apos;ll be asked for a fresh email-OTP code OR a recovery code.`,
    `      (We require both email confirmation AND a working second factor.)</li>`,
    `  <li>All your pending email-OTP codes are deleted.</li>`,
    `  <li>All your unused recovery codes are deleted.</li>`,
    `  <li>All your OTHER sessions are signed out.</li>`,
    `  <li>The device that confirms stays signed in.</li>`,
    `  <li>Link expires ${expiryReadable}.</li>`,
    `</ul>`,
    `<p><strong>Didn't request this?</strong></p>`,
    `<ul>`,
    `  <li>DO NOT click the link. Your 2FA stays active.</li>`,
    `  <li>Contact <a href="mailto:support@example.com">support@example.com</a> immediately —`,
    `      your account may be compromised.</li>`,
    `</ul>`,
    `<p><strong>Lost access to recovery codes AND can't receive email?</strong>`,
    `  Contact <a href="mailto:support@example.com">support@example.com</a>. Self-service`,
    `  disable always requires a working second factor.</p>`,
    `<p>— Client Portal security</p>`,
  ].join('');

  const result: SendEmailResult = await sendEmail(
    {
      to: opts.userEmail,
      subject: 'Confirm: disable email-OTP two-factor authentication — Client Portal',
      text,
      html,
      from: opts.from,
      tags: {
        cascade_kind: 'email_otp_disable',
        user_id: String(opts.userId),
        confirm_link_issued: 'true',
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new EmailOtpDisableEmailSendFailedError(
      result.kind === 'misconfigured' ? result.reason : 'Resend send returned non-ok'
    );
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

function formatExpiry(d: Date): string {
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC`;
}
