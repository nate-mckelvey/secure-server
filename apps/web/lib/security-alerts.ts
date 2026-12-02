/**
 * apps/web/lib/security-alerts.ts
 *
 * Routes high-severity `security_events` rows to a human via email AND
 * persists every alert-eligible event to the security_events table.
 *
 * Email transport is provider-agnostic via `@client/shared` `sendEmail` —
 * `EMAIL_PROVIDER=gmail` uses nodemailer + Gmail App Password (Phase 1 path,
 * kept for local dev / rollback); `EMAIL_PROVIDER=resend` uses the Resend
 * SDK (Phase 2 / S61, prod). The switch is config-only; this file is
 * provider-blind past the `sendEmail` import.
 *
 * P0-17 drafted; P0-25 flipped from Sentry-only stand-in to a real
 * Drizzle INSERT into `security_events` with `alerted_at` stamped after
 * a successful email send. S61 / P2-78b swapped the inline nodemailer
 * transport for the `sendEmail` helper. S63 / P2-79 relocated the helper
 * from `apps/web/lib/email/send.ts` to `packages/shared/src/email/send.ts`
 * so the worker (running the LinkedIn campaign delivery pattern) could
 * call the same singleton.
 *
 * Behavior summary:
 *   - low/medium  → INSERT row only (alerted_at = NULL); no email.
 *   - high/critical → INSERT row, send email, UPDATE alerted_at on success.
 *
 * The function never throws — DB write failures and mailer failures both
 * route to Sentry and the caller continues.
 */

import 'server-only';
import * as Sentry from '@sentry/nextjs';

import { db, eq, securityEvents, type SecurityEventSeverity } from '@client/db';
import { sendEmail } from '@client/shared';

export type SecurityAlertEvent = {
  /** Matches `security_events.event_type`. See schema header for taxonomy. */
  eventType: string;
  severity: SecurityEventSeverity;
  /** Free-form structured context written verbatim into payload_json. */
  payload: Record<string, unknown>;
  /** Optional — request IP if available. */
  sourceIp?: string;
  /** Optional — actor user id if known. */
  actorUserId?: number;
};

/**
 * Severity → "do we email immediately?" gate. low/medium batch into the
 * weekly digest at Phase 2; high/critical fire now.
 */
function shouldEmailImmediately(severity: SecurityEventSeverity): boolean {
  return severity === 'high' || severity === 'critical';
}

function renderBody(event: SecurityAlertEvent): string {
  const lines = [
    `Event:    ${event.eventType}`,
    `Severity: ${event.severity}`,
    `When:     ${new Date().toISOString()}`,
    event.actorUserId !== undefined ? `Actor:    user_id=${event.actorUserId}` : null,
    event.sourceIp ? `Source:   ${event.sourceIp}` : null,
    '',
    'Payload:',
    JSON.stringify(event.payload, null, 2),
  ].filter((l): l is string => l !== null);
  return lines.join('\n');
}

/**
 * Persist the row, then (for high/critical) send the email and stamp
 * `alerted_at`. Never throws — DB and mailer failures route to Sentry.
 */
export async function sendSecurityAlert(event: SecurityAlertEvent): Promise<void> {
  // 1. Persist the security_events row first. We need the row id for the
  //    optional alerted_at UPDATE below.
  let insertedId: number | null = null;
  try {
    const [result] = await db.insert(securityEvents).values({
      eventType: event.eventType,
      severity: event.severity,
      actorUserId: event.actorUserId,
      sourceIp: event.sourceIp,
      payloadJson: event.payload,
      createdAt: new Date(),
    });
    insertedId = (result as { insertId?: number }).insertId ?? null;
  } catch (err) {
    Sentry.captureException(err, {
      tags: { component: 'security-alerts', eventType: event.eventType, stage: 'insert' },
      extra: { severity: event.severity },
    });
    // Even if the DB write fails we still attempt the email — for
    // high/critical events the human notification is the load-bearing
    // path; the row is the audit trail.
  }

  if (!shouldEmailImmediately(event.severity)) return;

  const to = process.env.SECURITY_ALERT_TO_EMAIL;
  if (!to) {
    Sentry.captureMessage(`security-alerts: misconfigured (skipped ${event.eventType})`, {
      level: 'warning',
      tags: { component: 'security-alerts', eventType: event.eventType },
      extra: { hasRecipient: false },
    });
    return;
  }

  // Per-call FROM lets the security-alerts category stay on its own
  // sender mailbox (so opt-outs / reputation tracking are isolated from
  // outreach + transactional senders once those land). Falls through to
  // the provider's default (RESEND_FROM_ADDRESS for resend, GMAIL_SMTP_USER
  // for gmail) when SECURITY_ALERT_FROM_EMAIL is not set.
  const result = await sendEmail({
    to,
    from: process.env.SECURITY_ALERT_FROM_EMAIL,
    subject: `[Client Portal ${event.severity.toUpperCase()}] ${event.eventType}`,
    text: renderBody(event),
    tags: {
      category: 'security-alert',
      severity: event.severity,
      event_type: event.eventType.replace(/\./g, '_'),
    },
  });

  if (!result.ok) {
    Sentry.captureMessage(`security-alerts: send failed (${event.eventType})`, {
      level: 'warning',
      tags: {
        component: 'security-alerts',
        eventType: event.eventType,
        provider: result.provider,
        kind: result.kind,
      },
      extra: {
        severity: event.severity,
        ...(result.kind === 'misconfigured'
          ? { reason: result.reason }
          : { error: result.error instanceof Error ? result.error.message : String(result.error) }),
      },
    });
    return;
  }

  // Stamp alerted_at on success — only if we actually got a row id.
  if (insertedId !== null) {
    try {
      await db
        .update(securityEvents)
        .set({ alertedAt: new Date() })
        .where(eq(securityEvents.id, insertedId));
    } catch (err) {
      Sentry.captureException(err, {
        tags: { component: 'security-alerts', eventType: event.eventType, stage: 'alerted_at' },
      });
    }
  }
}
