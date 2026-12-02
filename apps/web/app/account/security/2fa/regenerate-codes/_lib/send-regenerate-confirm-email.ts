/**
 * apps/web/app/account/security/2fa/regenerate-codes/_lib/send-regenerate-confirm-email.ts
 *
 * S98 — Resend wrapper for the regenerate-recovery-codes confirmation
 * email. Clones the S98 disable wrapper with a different subject + body.
 */

import { buildTokenLink, sendEmail, type SendEmailResult } from '@client/shared';

import { TwoFactorRegenerateEmailSendFailedError } from '../../_lib/action-types';

const CONFIRM_BASE_URL_DEFAULT =
  'https://portal.example.com/account/security/2fa/regenerate-codes/confirm';

export interface SendRegenerateConfirmEmailOpts {
  userId: number;
  userEmail: string;
  userName: string | null;
  confirmTokenPlaintext: string;
  expiresAt: Date;
  requestedIp: string | null;
  from?: string;
  env?: Record<string, string | undefined>;
}

export async function sendRegenerateConfirmEmail(opts: SendRegenerateConfirmEmailOpts): Promise<{
  ok: true;
  providerMessageId: string | null;
}> {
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
    `REGENERATE your 2FA recovery codes. Confirm within the next hour:`,
    ``,
    `  ${confirmLink}`,
    ``,
    `${ipLine}`,
    ``,
    `What happens when you confirm:`,
    ` - All your UNUSED recovery codes are invalidated.`,
    ` - 10 NEW recovery codes are generated and displayed ONCE.`,
    ` - Save them in your password manager.`,
    ` - Link expires ${expiryReadable}.`,
    ``,
    `Didn't request this?`,
    ` - Do NOT click the link. Your existing codes stay valid.`,
    ` - Contact support@example.com if you're worried about account security.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>You (or someone signed in to your Client Portal account) requested to`,
    ` <strong>REGENERATE</strong> your 2FA recovery codes. Confirm within the`,
    ` next hour:</p>`,
    `<p><a href="${confirmLink}">${confirmLink}</a></p>`,
    `<p style="font-size:12px;color:#666;">${ipLine}</p>`,
    `<p><strong>What happens when you confirm:</strong></p>`,
    `<ul>`,
    `  <li>All your <strong>unused</strong> recovery codes are invalidated.</li>`,
    `  <li>10 <strong>new</strong> recovery codes are generated and displayed ONCE.</li>`,
    `  <li>Save them in your password manager.</li>`,
    `  <li>Link expires ${expiryReadable}.</li>`,
    `</ul>`,
    `<p><strong>Didn't request this?</strong></p>`,
    `<ul>`,
    `  <li>Do NOT click the link. Your existing codes stay valid.</li>`,
    `  <li>Contact <a href="mailto:support@example.com">support@example.com</a> if you&apos;re worried`,
    `      about account security.</li>`,
    `</ul>`,
    `<p>— Client Portal security</p>`,
  ].join('');

  const result: SendEmailResult = await sendEmail(
    {
      to: opts.userEmail,
      subject: 'Confirm: regenerate 2FA recovery codes — Client Portal',
      text,
      html,
      from: opts.from,
      tags: {
        cascade_kind: 'two_factor_regenerate_codes',
        user_id: String(opts.userId),
        confirm_link_issued: 'true',
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new TwoFactorRegenerateEmailSendFailedError(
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
