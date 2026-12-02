/**
 * apps/web/app/account/security/2fa/push/_lib/send-push-disable-confirm-email.ts
 *
 * S105 — Resend wrapper for the push subscription per-subscription disable
 * email-confirm flow. Clones the S102/S103 webauthn + trusted-device email
 * shapes. The token kind discriminator switches the subject + consequences.
 */

import { sendEmail, type SendEmailResult } from '@client/shared';

import { PushDisableEmailSendFailedError } from './action-types';

const CONFIRM_BASE_URL_DEFAULT = 'https://portal.example.com/account/security/2fa/push/disable';

export interface SendPushDisableConfirmEmailOpts {
  userId: number;
  userEmail: string;
  userName: string | null;
  subscriptionId: number;
  /** User-supplied device label (or auto-derived from UA). */
  deviceName: string;
  /** 'push_disable_subscription' = per-subscription; 'push_disable_full' = last + no other 2FA. */
  tokenKind: 'push_disable_subscription' | 'push_disable_full';
  confirmTokenPlaintext: string;
  expiresAt: Date;
  requestedIp: string | null;
  from?: string;
  env?: Record<string, string | undefined>;
}

export async function sendPushDisableConfirmEmail(
  opts: SendPushDisableConfirmEmailOpts
): Promise<{ ok: true; providerMessageId: string | null }> {
  const greetingName = opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there';
  const confirmLink = buildLink(opts.subscriptionId, opts.confirmTokenPlaintext);
  const expiryReadable = formatExpiry(opts.expiresAt);
  const ipLine = opts.requestedIp
    ? `Requested from approximate location: ${opts.requestedIp}`
    : 'Requested from an unknown location.';

  const isFull = opts.tokenKind === 'push_disable_full';

  const subject = isFull
    ? `Confirm: disable LAST push subscription "${opts.deviceName}" — fully disables 2FA`
    : `Confirm: remove push subscription "${opts.deviceName}" on your Client Portal account`;

  const consequencesOne = [
    ` - Push subscription "${opts.deviceName}" is removed.`,
    ' - Sign-in from devices that relied on this subscription will require another 2FA method.',
    ' - Other push subscriptions are unaffected.',
  ];
  const consequencesFull = [
    ` - Push subscription "${opts.deviceName}" is removed (your last one).`,
    ' - 2FA is fully disabled on your account.',
    ' - All your OTHER sessions are signed out (the device you confirm from stays signed in).',
    ' - You will need to re-enroll a 2FA method to re-enable 2FA.',
  ];
  const consequences = isFull ? consequencesFull : consequencesOne;

  const text = [
    `Hi ${greetingName},`,
    ``,
    `You (or someone signed in to your Client Portal account) requested to`,
    `${isFull ? 'disable your LAST push subscription (this will FULLY DISABLE 2FA)' : `remove the push subscription "${opts.deviceName}"`}.`,
    `Confirm within the next hour:`,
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
    ` - DO NOT click the link. Your push subscriptions stay active.`,
    ` - Contact support@example.com immediately.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>You (or someone signed in to your Client Portal account) requested to`,
    ` <strong>${isFull ? 'disable your LAST push subscription (this will FULLY DISABLE 2FA)' : `remove the push subscription "${escapeHtml(opts.deviceName)}"`}</strong>.`,
    ` Confirm within the next hour:</p>`,
    `<p><a href="${confirmLink}">${confirmLink}</a></p>`,
    `<p style="font-size:12px;color:#666;">${ipLine}</p>`,
    `<p><strong>What happens when you confirm:</strong></p>`,
    `<ul>`,
    ...consequences.map((c) => `<li>${escapeHtml(c.replace(/^\s*-\s*/, ''))}</li>`),
    `<li>Link expires ${expiryReadable}.</li>`,
    `</ul>`,
    `<p><strong>Didn't request this?</strong></p>`,
    `<ul>`,
    `  <li>DO NOT click the link. Your push subscriptions stay active.</li>`,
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
        kind: opts.tokenKind,
        user_id: String(opts.userId),
        subscription_id: String(opts.subscriptionId),
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new PushDisableEmailSendFailedError(
      result.kind === 'misconfigured' ? result.reason : 'sendEmail returned non-ok'
    );
  }

  return { ok: true, providerMessageId: result.providerMessageId };
}

function buildLink(subscriptionId: number, plaintext: string): string {
  const params = new URLSearchParams({ token: plaintext });
  return `${CONFIRM_BASE_URL_DEFAULT}/${subscriptionId}/confirm?${params.toString()}`;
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
