/**
 * apps/web/app/account/security/2fa/webauthn/_lib/send-webauthn-disable-confirm-email.ts
 *
 * S103 — Resend wrapper for the webauthn per-credential disable
 * email-confirm flow. Clones the S98 disable-2FA + S103 trusted-device
 * shapes. The token kind discriminator switches the subject + consequences.
 */

import { sendEmail, type SendEmailResult } from '@client/shared';

import { WebauthnDisableEmailSendFailedError } from './action-types';

const CONFIRM_BASE_URL_DEFAULT = 'https://portal.example.com/account/security/2fa/webauthn/disable';

export interface SendWebauthnDisableConfirmEmailOpts {
  userId: number;
  userEmail: string;
  userName: string | null;
  credentialId: string;
  /** User-supplied device label (e.g. "YubiKey 5C NFC"). */
  deviceName: string;
  /** 'webauthn_disable_credential' = per-credential / 'webauthn_disable_full' = last + no TOTP. */
  tokenKind: 'webauthn_disable_credential' | 'webauthn_disable_full';
  confirmTokenPlaintext: string;
  expiresAt: Date;
  requestedIp: string | null;
  from?: string;
  env?: Record<string, string | undefined>;
}

export async function sendWebauthnDisableConfirmEmail(
  opts: SendWebauthnDisableConfirmEmailOpts
): Promise<{ ok: true; providerMessageId: string | null }> {
  const greetingName = opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there';
  const confirmLink = buildLink(opts.credentialId, opts.confirmTokenPlaintext);
  const expiryReadable = formatExpiry(opts.expiresAt);
  const ipLine = opts.requestedIp
    ? `Requested from approximate location: ${opts.requestedIp}`
    : 'Requested from an unknown location.';

  const isFull = opts.tokenKind === 'webauthn_disable_full';

  const subject = isFull
    ? `Confirm: disable LAST security key "${opts.deviceName}" — fully disables 2FA`
    : `Confirm: remove security key "${opts.deviceName}" on your Client Portal account`;

  const consequencesOne = [
    ` - Security key "${opts.deviceName}" is removed.`,
    ` - Sign-in from devices that relied on this key will require another 2FA method (TOTP / recovery code).`,
    ' - Other security keys are unaffected.',
  ];
  const consequencesFull = [
    ` - Security key "${opts.deviceName}" is removed (your last one).`,
    ' - 2FA is fully disabled on your account.',
    ' - All your OTHER sessions are signed out (the device you confirm from stays signed in).',
    ' - You will need to re-enroll a security key or TOTP to re-enable 2FA.',
  ];
  const consequences = isFull ? consequencesFull : consequencesOne;

  const text = [
    `Hi ${greetingName},`,
    ``,
    `You (or someone signed in to your Client Portal account) requested to`,
    `${isFull ? 'disable your LAST security key (this will FULLY DISABLE 2FA)' : `remove the security key "${opts.deviceName}"`}.`,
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
    ` - DO NOT click the link. Your security keys stay active.`,
    ` - Contact support@example.com immediately.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>You (or someone signed in to your Client Portal account) requested to`,
    ` <strong>${isFull ? 'disable your LAST security key (this will FULLY DISABLE 2FA)' : `remove the security key "${escapeHtml(opts.deviceName)}"`}</strong>.`,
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
    `  <li>DO NOT click the link. Your security keys stay active.</li>`,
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
        credential_id: opts.credentialId,
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new WebauthnDisableEmailSendFailedError(
      result.kind === 'misconfigured' ? result.reason : 'sendEmail returned non-ok'
    );
  }

  return { ok: true, providerMessageId: result.providerMessageId };
}

function buildLink(credentialId: string, plaintext: string): string {
  const params = new URLSearchParams({ token: plaintext });
  return `${CONFIRM_BASE_URL_DEFAULT}/${encodeURIComponent(credentialId)}/confirm?${params.toString()}`;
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
