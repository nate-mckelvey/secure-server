/**
 * apps/web/app/admin/users/_components/confirm-force-reauth-modal.tsx
 *
 * Confirm modal for forceReauthAction. No type-to-confirm: revocation is
 * undone by the user simply signing in again. Rendered only for active
 * users; the action refuses soft-deleted ones itself.
 */

'use client';

import { ConfirmActionModal } from '../../_components/confirm-action-modal';
import { forceReauthAction } from '../actions';
import { REAUTH_REQUEST_SOURCES, REQUEST_REFERENCE_MIN_LENGTH } from '../_lib/action-types';

export function ConfirmForceReauthModal({
  userId,
  userEmail,
}: {
  userId: number;
  userEmail: string;
}) {
  return (
    <ConfirmActionModal
      trigger={{ label: 'Force re-authentication', tone: 'slate' }}
      title="Force re-authentication (OAuth substrate)"
      body={
        <>
          Invalidates the user&apos;s outstanding JWTs by stamping{' '}
          <span className="font-mono">users.session_version_bumped_at</span> to{' '}
          <span className="font-mono">NOW()</span>. On the user&apos;s next protected-route page
          load (admin OR /chat), the auth helpers compare the column against the JWT{' '}
          <span className="font-mono">iat</span> claim and redirect to{' '}
          <span className="font-mono">/auth/signin?reauth=required</span>. The user signs in via
          Google again and a fresh JWT is minted with{' '}
          <span className="font-mono">iat &gt; bumped_at</span>, restoring access immediately. NO
          password change (this auth substrate has no password); NO email sent (out of S93 scope).
          Select the security basis + provide a free-text reference; both flow into the audit_log
          payload.
        </>
      }
      facts={[
        { label: 'User', value: `#${userId} · ${userEmail}` },
        { label: 'Action kind', value: 'force_reauth' },
      ]}
      action={forceReauthAction}
      hidden={{ userId }}
      fields={{
        source: {
          label: 'Reauth-request source (required):',
          prompt: '— select a source —',
          options: REAUTH_REQUEST_SOURCES,
        },
        reference: {
          label: `Reauth-request reference (>=${REQUEST_REFERENCE_MIN_LENGTH} chars):`,
          placeholder: 'e.g. user reported phone stolen 2026-05-15 via support@example.com',
          minLength: REQUEST_REFERENCE_MIN_LENGTH,
        },
      }}
      submit={{ label: 'Force re-authentication', pending: 'Force-reauthing…' }}
      returnHref={`/admin/users/${userId}`}
      successDetails={(r) =>
        r.kind === 'force_reauth' && (
          <>
            <div>previousBumpedAt: {r.previousBumpedAt ?? 'never'}</div>
            <div>newBumpedAt: {r.newBumpedAt}</div>
            <div>requestSource: {r.requestSource}</div>
          </>
        )
      }
    />
  );
}
