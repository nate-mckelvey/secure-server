/**
 * apps/web/app/admin/users/_components/confirm-soft-delete-modal.tsx
 *
 * Confirm modal for both directions of the user soft-delete transition
 * (softDeleteUserAction / unsoftDeleteUserAction). Both record a request
 * source and reference in the audit trail; neither cascades tenant data.
 */

'use client';

import { ConfirmActionModal, type ConfirmTone } from '../../_components/confirm-action-modal';
import { softDeleteUserAction, unsoftDeleteUserAction } from '../actions';
import {
  ERASURE_REQUEST_SOURCES,
  REQUEST_REFERENCE_MIN_LENGTH,
  type UserSoftDeleteTransitionKind,
} from '../_lib/action-types';

const VARIANTS: Record<
  UserSoftDeleteTransitionKind,
  {
    action: typeof softDeleteUserAction;
    tone: ConfirmTone;
    triggerLabel: string;
    submitLabel: string;
    title: string;
    body: string;
    referenceLabel: string;
    referencePlaceholder: string;
  }
> = {
  soft_delete: {
    action: softDeleteUserAction,
    tone: 'red',
    triggerLabel: 'Soft-delete user',
    submitLabel: 'Record soft-delete',
    title: 'Record user soft-delete (GDPR Art. 17 / CCPA §1798.105 forensic trail)',
    body: 'Records an account-state soft-delete for this user (sign-in will be BLOCKED immediately). For user-driven erasure requests (GDPR / CCPA), this UI is for recording the off-channel signal you received; admin can also initiate for internal offboarding (employee leaving, service-provider rotation). Select the request-source category + provide a free-text reference describing the basis. Tenant-side data (chat_sessions / service_orders / agent_invocations) is NOT cascaded per the [US] narrow-scope rule — full GDPR erasure of authored content requires a separate orchestrator.',
    referenceLabel: `Erasure-request reference (>=${REQUEST_REFERENCE_MIN_LENGTH} chars):`,
    referencePlaceholder:
      'e.g. user emailed support@example.com 2026-05-15 requesting GDPR erasure',
  },
  un_soft_delete: {
    action: unsoftDeleteUserAction,
    tone: 'green',
    triggerLabel: 'Un-soft-delete user',
    submitLabel: 'Record restore',
    title: 'Record user un-soft-delete (restore sign-in access)',
    body: 'Restores account-state for this user — sign-in will be ALLOWED again immediately. Use when an erasure request was reversed (user re-engaged), or for internal offboarding rollback. Tenant-side data was never cascaded so no replay is needed. Select the request-source category + provide a free-text reference describing the basis.',
    referenceLabel: `Restore reference (>=${REQUEST_REFERENCE_MIN_LENGTH} chars):`,
    referencePlaceholder:
      'e.g. user emailed support@example.com 2026-05-15 requesting account restore',
  },
};

export function ConfirmSoftDeleteModal({
  userId,
  userEmail,
  transitionKind,
}: {
  userId: number;
  userEmail: string;
  transitionKind: UserSoftDeleteTransitionKind;
}) {
  const v = VARIANTS[transitionKind];
  return (
    <ConfirmActionModal
      trigger={{ label: v.triggerLabel, tone: v.tone }}
      title={v.title}
      body={v.body}
      facts={[
        { label: 'User', value: `#${userId} · ${userEmail}` },
        { label: 'Transition', value: transitionKind },
      ]}
      action={v.action}
      hidden={{ userId }}
      fields={{
        source: {
          label: 'Erasure-request source (required):',
          prompt: '— select a source —',
          options: ERASURE_REQUEST_SOURCES,
        },
        reference: {
          label: v.referenceLabel,
          placeholder: v.referencePlaceholder,
          minLength: REQUEST_REFERENCE_MIN_LENGTH,
        },
      }}
      submit={{ label: v.submitLabel, pending: 'Recording…' }}
      returnHref={`/admin/users/${userId}`}
    />
  );
}
