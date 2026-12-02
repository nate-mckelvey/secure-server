/**
 * apps/web/app/account/security/2fa/trusted-devices/_lib/send-untrust-confirm-email.ts
 *
 * S103 — Resend wrapper for the trusted-device untrust confirmation
 * emails. Two flavors:
 *   - kind='trusted_device_untrust'      → per-device (one row removed)
 *   - kind='trusted_device_untrust_all'  → panic (all rows removed)
 *
 * Both flavors share a common shape (greeting + confirm link + expiry +
 * audit-IP + safety footer). The variant string switches the subject
 * line + the description paragraph.
 *
 * Plaintext flows through `confirmTokenPlaintext` into the email body,
 * then is dropped. Never persisted in audit_log / Sentry / Resend tags.
 */

import { sendEmail, type SendEmailResult } from '@client/shared';
import {
  buildTrustedDeviceUntrustConfirmLink,
  buildTrustedDeviceUntrustAllConfirmLink,
  type TrustedDeviceTokenKind,
} from '@client/shared';

import { TrustedDeviceEmailSendFailedError } from './action-types';

export interface SendUntrustConfirmEmailOpts {
  userId: number;
  userEmail: string;
  userName: string | null;
  kind: TrustedDeviceTokenKind;
  /** Required when kind='trusted_device_untrust'; ignored for untrust_all. */
  deviceId?: number;
  /** Required when kind='trusted_device_untrust'; ignored for untrust_all. */
  deviceName?: string;
  confirmTokenPlaintext: string;
  expiresAt: Date;
  requestedIp: string | null;
  from?: string;
  env?: Record<string, string | undefined>;
}

export async function sendUntrustConfirmEmail(
  opts: SendUntrustConfirmEmailOpts
): Promise<{ ok: true; providerMessageId: string | null }> {
  const greetingName = opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there';
  const isAll = opts.kind === 'trusted_device_untrust_all';

  const confirmLink = isAll
    ? buildTrustedDeviceUntrustAllConfirmLink(opts.confirmTokenPlaintext)
    : buildTrustedDeviceUntrustConfirmLink(opts.confirmTokenPlaintext, opts.deviceId ?? 0);

  const expiryReadable = formatExpiry(opts.expiresAt);
  const ipLine = opts.requestedIp
    ? `Requested from approximate location: ${opts.requestedIp}`
    : 'Requested from an unknown location.';

  const subject = isAll
    ? 'Untrust ALL trusted devices on your Client Portal account'
    : `Untrust "${opts.deviceName ?? 'a trusted device'}" on your Client Portal account`;

  const description = isAll
    ? "remove EVERY trusted device on your account (you'll need to enter 2FA on every device next sign-in)"
    : `remove the trusted device "${opts.deviceName ?? 'unknown'}"`;

  const consequencesAll = [
    ' - Every trusted device is removed.',
    " - You'll be asked for 2FA on every next sign-in.",
    ' - All your OTHER sessions are signed out (security precaution).',
    ' - The device that confirms stays signed in.',
  ];
  const consequencesOne = [
    ' - That trusted device is removed.',
    ' - Sign-in from that device will ask for 2FA again.',
    ' - Other trusted devices are unaffected.',
  ];
  const consequences = isAll ? consequencesAll : consequencesOne;

  const text = [
    `Hi ${greetingName},`,
    ``,
    `You (or someone signed in to your Client Portal account) requested to`,
    `${description}. Confirm within the next hour:`,
    ``,
    `  ${confirmLink}`,
    ``,
    `${ipLine}`,
    ``,
    `What happens when you confirm:`,
    ...consequences,
    ` - Link expires ${expiryReadable}.`,
    ``,
    `Didn't request this?`,
    ` - DO NOT click the link. Your trusted devices stay active.`,
    ` - Contact support@example.com immediately if you didn't request this.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>You (or someone signed in to your Client Portal account) requested to`,
    ` <strong>${escapeHtml(description)}</strong>. Confirm within the next hour:</p>`,
    `<p><a href="${confirmLink}">${confirmLink}</a></p>`,
    `<p style="font-size:12px;color:#666;">${ipLine}</p>`,
    `<p><strong>What happens when you confirm:</strong></p>`,
    `<ul>`,
    ...consequences.map((c) => `<li>${escapeHtml(c.replace(/^\s*-\s*/, ''))}</li>`),
    `<li>Link expires ${expiryReadable}.</li>`,
    `</ul>`,
    `<p><strong>Didn't request this?</strong></p>`,
    `<ul>`,
    `  <li>DO NOT click the link. Your trusted devices stay active.</li>`,
    `  <li>Contact <a href="mailto:support@example.com">support@example.com</a> immediately.</li>`,
    `</ul>`,
    `<p>— Client Portal security</p>`,
  ].join('');

  const result: SendEmailResult = await sendEmail(
    {
      to: opts.userEmail,
      subject,
      text,
      html,
      from: opts.from,
      tags: {
        kind: opts.kind,
        user_id: String(opts.userId),
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new TrustedDeviceEmailSendFailedError(
      result.kind === 'misconfigured' ? result.reason : 'sendEmail returned non-ok'
    );
  }

  return { ok: true, providerMessageId: result.providerMessageId };
}

function formatExpiry(date: Date): string {
  try {
    return date.toUTCString();
  } catch {
    return date.toISOString();
  }
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
