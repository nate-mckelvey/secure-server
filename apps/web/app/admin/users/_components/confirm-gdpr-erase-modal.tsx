/**
 * apps/web/app/admin/users/_components/confirm-gdpr-erase-modal.tsx
 *
 * Confirm modal for gdprEraseUserWithCascadeAction. Rendered only for users
 * already soft-deleted. The result is amber when the cascade could not be
 * enqueued (no queue available) and green otherwise.
 */

'use client';

import { ConfirmActionModal } from '../../_components/confirm-action-modal';
import { gdprEraseUserWithCascadeAction } from '../actions';
import { ERASURE_REQUEST_SOURCES, REQUEST_REFERENCE_MIN_LENGTH } from '../_lib/action-types';

export function ConfirmGdprEraseModal({
  userId,
  userEmail,
}: {
  userId: number;
  userEmail: string;
}) {
  return (
    <ConfirmActionModal
      trigger={{ label: 'GDPR full erasure (cascade)', tone: 'rose' }}
      title="GDPR Article 17 / CCPA §1798.105 full erasure"
      body={
        <>
          Enqueues a BullMQ cascade for the regulated-data effects. The user is ALREADY soft-deleted
          (sign-in is blocked); this cascade soft-deletes user-authored chat_messages
          (role=&apos;user&apos;) + soft-deletes agent_invocations attributed to this user +
          ACCELERATES the audit_log payload redaction that the daily cron would do at the 30-day
          mark + sends a GDPR-completion email confirming retention-hold + a 30-day window for
          restoration or full-deletion confirmation. The user row is NOT hard-deleted
          (retention-hold preserves FK targets per S91 Q3). Select the regulatory basis + provide a
          free-text reference; both flow into the audit_log payload.
        </>
      }
      facts={[
        { label: 'User', value: `#${userId} · ${userEmail}` },
        { label: 'Cascade kind', value: 'gdpr_erase_with_cascade' },
      ]}
      action={gdprEraseUserWithCascadeAction}
      hidden={{ userId }}
      fields={{
        source: {
          label: 'Erasure-request source (required):',
          prompt: '— select a source —',
          options: ERASURE_REQUEST_SOURCES,
        },
        reference: {
          label: `Erasure-request reference (>=${REQUEST_REFERENCE_MIN_LENGTH} chars):`,
          placeholder:
            'e.g. user emailed support@example.com 2026-05-15 requesting GDPR Art 17 erasure',
          minLength: REQUEST_REFERENCE_MIN_LENGTH,
        },
      }}
      submit={{ label: 'GDPR full erasure (with cascade)', pending: 'Enqueueing…' }}
      returnHref={`/admin/users/${userId}`}
      successTone={(r) =>
        r.kind === 'gdpr_erase_with_cascade' && !r.cascadeEnqueued ? 'amber' : 'green'
      }
      successDetails={(r) =>
        r.kind === 'gdpr_erase_with_cascade' && (
          <>
            <div>idempotencyKey: {r.idempotencyKey}</div>
            {r.cascadeJobId && <div>cascadeJobId: {r.cascadeJobId}</div>}
            <div>requestSource: {r.requestSource}</div>
          </>
        )
      }
    />
  );
}
