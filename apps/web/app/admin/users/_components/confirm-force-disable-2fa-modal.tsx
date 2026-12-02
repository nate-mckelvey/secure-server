/**
 * apps/web/app/admin/users/_components/confirm-force-disable-2fa-modal.tsx
 *
 * Confirm modal for adminForceDisable2faAction — the support escape hatch
 * for a user who lost both their authenticator and their recovery codes.
 * Needs a basis, a reference and the subject email typed exactly.
 */

'use client';

import { ConfirmActionModal } from '../../_components/confirm-action-modal';
import { adminForceDisable2faAction } from '../actions';
import {
  ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES,
  REQUEST_REFERENCE_MIN_LENGTH,
} from '../_lib/action-types';

export function ConfirmForceDisable2faModal({
  userId,
  userEmail,
}: {
  userId: number;
  userEmail: string;
}) {
  return (
    <ConfirmActionModal
      trigger={{ label: 'Force-disable 2FA', tone: 'red' }}
      title="Force-disable 2FA (support escape hatch)"
      body={
        <>
          Drops the user from 2-factor to 1-factor (Google OAuth only). Use ONLY when the user
          cannot self-service via <span className="font-mono">/account/security/2fa/disable</span> —
          typically because they lost the authenticator AND exhausted their recovery codes.
          Outstanding JWTs are invalidated immediately (
          <span className="font-mono">users.session_version_bumped_at</span> bump); the user is
          redirected to Google sign-in on next protected-route page load. After signing in, they can
          re-enroll from <span className="font-mono">/account/security/2fa/enroll</span> (fresh
          secret + fresh recovery codes). Select the basis + provide a free-text reference + type
          the subject email to confirm.
        </>
      }
      facts={[
        { label: 'User', value: `#${userId} · ${userEmail}` },
        { label: 'Action kind', value: 'admin_force_disable_2fa' },
      ]}
      action={adminForceDisable2faAction}
      hidden={{ userId }}
      fields={{
        source: {
          label: 'Force-disable 2FA basis (required):',
          prompt: '— select a basis —',
          options: ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES,
        },
        reference: {
          label: `Reference (>=${REQUEST_REFERENCE_MIN_LENGTH} chars):`,
          placeholder: 'e.g. user emailed support 2026-05-17 — phone stolen, codes lost',
          minLength: REQUEST_REFERENCE_MIN_LENGTH,
        },
        typed: {
          name: 'typeConfirm',
          label: 'Type the subject email to confirm (case-sensitive exact match):',
          expected: userEmail,
          mismatchHint: 'type-to-confirm does not match the subject email — re-type carefully',
        },
      }}
      submit={{ label: 'Force-disable 2FA', pending: 'Disabling…' }}
      returnHref={`/admin/users/${userId}`}
      successDetails={(r) =>
        r.kind === 'admin_force_disable_2fa' && (
          <>
            <div>previousTwoFactorEnabledAt: {r.previousTwoFactorEnabledAt}</div>
            <div>deletedRecoveryCodes: {r.deletedRecoveryCodes}</div>
            <div>requestSource: {r.requestSource}</div>
          </>
        )
      }
    />
  );
}
