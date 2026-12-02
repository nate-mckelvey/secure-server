/**
 * apps/web/app/auth/2fa/_lib/send-recovery-codes-exhausted-email.ts
 *
 * S98 — Resend wrapper for the recovery-codes-exhausted notification
 * email (Q4 sign-off). Fires when a user redeems their LAST unused
 * recovery code at /auth/2fa, prompting them to regenerate codes once
 * they're back on a healthy device.
 *
 * Synchronous Server Action consumer (not a BullMQ orchestrator — single
 * email side-effect of the verify path; clones S97 send-force-reauth-
 * confirm-email.ts shape).
 *
 * Plaintext leak surface: NEVER includes any recovery code plaintext OR
 * the TOTP secret. The body just says "you've used all your codes;
 * regenerate from /account/security".
 */

import { sendEmail, type SendEmailResult } from '@client/shared';
import { db, eq, users } from '@client/db';

export interface SendRecoveryCodesExhaustedEmailOpts {
  userId: number;
  from?: string;
  env?: Record<string, string | undefined>;
}

export interface SendRecoveryCodesExhaustedEmailOk {
  ok: true;
  providerMessageId: string | null;
}

export async function sendRecoveryCodesExhaustedEmail(
  opts: SendRecoveryCodesExhaustedEmailOpts
): Promise<SendRecoveryCodesExhaustedEmailOk> {
  const rows = await db
    .select({ email: users.email, name: users.name })
    .from(users)
    .where(eq(users.id, opts.userId))
    .limit(1);
  const userRow = rows[0];
  if (!userRow || !userRow.email) {
    // No email on the row — skip (extremely unlikely; defensive).
    return { ok: true, providerMessageId: null };
  }

  const greetingName = userRow.name?.trim() || userRow.email.split('@')[0] || 'there';
  const regenLink = 'https://portal.example.com/account/security';

  const text = [
    `Hi ${greetingName},`,
    ``,
    `You just used your LAST two-factor recovery code on your Client Portal`,
    `account. You have 0 recovery codes left.`,
    ``,
    `Please generate a new batch of recovery codes as soon as possible:`,
    ``,
    `  ${regenLink}`,
    ``,
    `Without recovery codes, if you lose access to your authenticator app`,
    `(lost phone, broken device, app reset), the ONLY way to regain access`,
    `is to contact support@example.com. Don't get stuck — generate codes now`,
    `and save them somewhere safe.`,
    ``,
    `Didn't recognize this activity?`,
    ` - Contact support@example.com immediately — your account may be compromised.`,
    ``,
    `— Client Portal security`,
  ].join('\n');

  const html = [
    `<p>Hi ${escapeHtml(greetingName)},</p>`,
    `<p>You just used your <strong>LAST</strong> two-factor recovery code on your`,
    ` Client Portal account. You have <strong>0</strong> recovery codes left.</p>`,
    `<p>Please generate a new batch of recovery codes as soon as possible:</p>`,
    `<p><a href="${regenLink}">${regenLink}</a></p>`,
    `<p>Without recovery codes, if you lose access to your authenticator app`,
    ` (lost phone, broken device, app reset), the <strong>only</strong> way to regain`,
    ` access is to contact <a href="mailto:support@example.com">support@example.com</a>.`,
    ` Don't get stuck — generate codes now and save them somewhere safe.</p>`,
    `<p><strong>Didn't recognize this activity?</strong></p>`,
    `<ul>`,
    `  <li>Contact <a href="mailto:support@example.com">support@example.com</a> immediately —`,
    `      your account may be compromised.</li>`,
    `</ul>`,
    `<p>— Client Portal security</p>`,
  ].join('');

  const result: SendEmailResult = await sendEmail(
    {
      to: userRow.email,
      subject: 'Last 2FA recovery code used — regenerate now',
      text,
      html,
      from: opts.from,
      tags: {
        cascade_kind: 'two_factor_recovery_codes_exhausted',
        user_id: String(opts.userId),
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
