/**
 * apps/web/app/account/security/_lib/send-force-reauth-confirm-email.ts
 *
 * S97 — Resend wrapper for the self-service force-reauthentication
 * confirmation email. Synchronous Server Action consumer (not a worker
 * cascade — there's no orchestrator class here; the email is one
 * side-effect of the request Server Action).
 *
 * Body shape echoes S95 send-reengagement-email.ts:
 *   - Clickable confirm link valid for 1 hour
 *   - Plain-text fallback for accessibility / HTML-blocking
 *   - Brief explanation of WHY the email was triggered (so a user who
 *     didn't initiate it can ignore / contact support)
 *
 * Plaintext token leak surface (S95 codification):
 *   The plaintext flows through this function's args + into the email
 *   body. NEVER add it to Sentry breadcrumbs, log lines, or Resend tags
 *   (use the tokenId or a generic "issued=true" boolean signal instead).
 */

import { buildAccountSecurityConfirmLink, sendEmail, type SendEmailResult } from '@client/shared';

import { ForceReauthEmailSendFailedError } from './action-types';

export interface SendForceReauthConfirmEmailOpts {
  /** Subject userId (debug fingerprint only — never embedded in the email body). */
  userId: number;
  /** Account email; recipient. */
  userEmail: string;
  /** Greeting name; falls back to email-local part when null/empty. */
  userName: string | null;
  /** Plaintext token to embed in the confirm link (NEVER persist). */
  confirmTokenPlaintext: string;
  /** Token expiry (rendered as a human-readable date in the body). */
  expiresAt: Date;
  /** Request-time IP (truncated form, defensive — embed in body so the
   *  user can recognize whether they triggered this themselves). */
  requestedIp: string | null;
  /** Optional FROM override. Defaults to env RESEND_FROM_ADDRESS. */
  from?: string;
  /** Optional env override for unit tests. */
  env?: Record<string, string | undefined>;
}

export interface SendForceReauthConfirmEmailOk {
  ok: true;
  providerMessageId: string | null;
}

export async function sendForceReauthConfirmEmail(
  opts: SendForceReauthConfirmEmailOpts
): Promise<SendForceReauthConfirmEmailOk> {
  const result: SendEmailResult = await sendEmail(
    {
      to: opts.userEmail,
      subject: 'Confirm sign-out of other sessions — Client Portal',
      text: buildTextBody(opts),
      html: buildHtmlBody(opts),
      from: opts.from,
      tags: {
        cascade_kind: 'self_service_force_reauth',
        user_id: String(opts.userId),
        // S95 codification — boolean signal that a token-bearing link was
        // issued; the plaintext is NEVER in tags.
        confirm_link_issued: 'true',
      },
    },
    opts.env
  );

  if (!result.ok) {
    throw new ForceReauthEmailSendFailedError(
      result.kind === 'misconfigured' ? result.reason : 'Resend SDK send returned error'
    );
  }

  return { ok: true, providerMessageId: result.providerMessageId };
}

function buildTextBody(opts: SendForceReauthConfirmEmailOpts): string {
  const greetingName = opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there';
  const confirmLink = buildAccountSecurityConfirmLink(opts.confirmTokenPlaintext);
  const expiryReadable = formatExpiry(opts.expiresAt);
  const ipLine = opts.requestedIp
    ? `Requested from approximate location: ${opts.requestedIp}`
    : 'Requested from an unknown location.';
  return [
    `Hi ${greetingName},`,
    ``,
    `You (or someone signed in to your Client Portal account) requested to sign`,
    `out of all OTHER sessions. Confirm by clicking the link below within`,
    `the next hour (link expires ${expiryReadable}):`,
    ``,
    `  ${confirmLink}`,
    ``,
    `${ipLine}`,
    ``,
    `What happens when you confirm:`,
    ` - All your sessions on OTHER devices will be signed out.`,
    ` - The device that confirmed will stay signed in.`,
    ` - You can sign back in on those other devices via Google whenever.`,
    ``,
    `Didn't request this?`,
    ` - You can safely ignore this email — the link expires automatically.`,
    ` - If you're worried about account security, contact support@example.com.`,
    ``,
    `— Client Portal security`,
  ].join('\n');
}

function buildHtmlBody(opts: SendForceReauthConfirmEmailOpts): string {
  const greetingName = escapeHtml(opts.userName?.trim() || opts.userEmail.split('@')[0] || 'there');
  const confirmLink = buildAccountSecurityConfirmLink(opts.confirmTokenPlaintext);
  const expiryReadable = formatExpiry(opts.expiresAt);
  const ipLine = opts.requestedIp
    ? `Requested from approximate location: <code>${escapeHtml(opts.requestedIp)}</code>`
    : 'Requested from an unknown location.';
  return [
    `<p>Hi ${greetingName},</p>`,
    `<p>You (or someone signed in to your Client Portal account) requested to sign`,
    ` out of all <strong>other</strong> sessions. Confirm by clicking the link`,
    ` below within the next hour (link expires ${expiryReadable}):</p>`,
    `<p><a href="${confirmLink}">${confirmLink}</a></p>`,
    `<p style="font-size:12px;color:#666;">${ipLine}</p>`,
    `<p><strong>What happens when you confirm:</strong></p>`,
    `<ul>`,
    `  <li>All your sessions on <strong>other</strong> devices will be signed out.</li>`,
    `  <li>The device that confirmed will stay signed in.</li>`,
    `  <li>You can sign back in on those other devices via Google whenever.</li>`,
    `</ul>`,
    `<p><strong>Didn't request this?</strong></p>`,
    `<ul>`,
    `  <li>You can safely ignore this email — the link expires automatically.</li>`,
    `  <li>If you're worried about account security, contact`,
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
  // Format as ISO date + UTC time (the body explains "within the next hour"
  // so the rendered timestamp is just a reference; we don't try to localize
  // to the user's timezone).
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi} UTC`;
}
