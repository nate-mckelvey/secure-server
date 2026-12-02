/**
 * apps/web/app/admin/users/_components/confirm-set-password-modal.tsx
 *
 * Confirm modal for adminSetUserPasswordAction: stage (or rotate) a bcrypt
 * password for a user. Additive — Google sign-in and live sessions are
 * untouched.
 */

'use client';

import { ConfirmActionModal } from '../../_components/confirm-action-modal';
import { adminSetUserPasswordAction } from '../actions';

// Client-side UX hints ONLY. A client component must NOT import from
// @client/shared (its barrel pulls Node-only deps — async_hooks/net/child_process
// — that break the browser bundle; the reset-password form uses the same
// literal-8 precedent). The AUTHORITATIVE policy is enforced server-side in
// setUserPasswordCore (which imports the real CREDENTIALS_PASSWORD_MIN_LENGTH /
// PASSWORD_MAX_LENGTH from @client/shared) — a client/server drift here is only a
// display mismatch, never a security gap.
const CREDENTIALS_PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 256;

export function ConfirmSetPasswordModal({
  userId,
  userEmail,
  credentialsLoginEnabled,
}: {
  userId: number;
  userEmail: string;
  credentialsLoginEnabled: boolean;
}) {
  return (
    <ConfirmActionModal
      trigger={{ label: 'Set / change password', tone: 'slate' }}
      title="Set / change password"
      body={
        <>
          Stages a bcrypt password in <span className="font-mono">user_credentials</span> so this
          user can sign in with email + password (the same hashing the legacy-client migration + the
          forgot-password reset use). This is <strong>additive</strong> — it does NOT touch their
          Google sign-in or any active session. Re-setting rotates the password and invalidates any
          outstanding reset links. Type the subject email to confirm.
        </>
      }
      notice={
        credentialsLoginEnabled ? undefined : (
          <>
            Credentials login is currently <span className="font-mono">OFF</span> — this stages the
            password; it becomes usable once{' '}
            <span className="font-mono">CREDENTIALS_LOGIN_ENABLED</span> is enabled.
          </>
        )
      }
      facts={[
        { label: 'User', value: `#${userId} · ${userEmail}` },
        { label: 'Action kind', value: 'admin_set_password' },
      ]}
      action={adminSetUserPasswordAction}
      hidden={{ userId }}
      fields={{
        password: { minLength: CREDENTIALS_PASSWORD_MIN_LENGTH, maxLength: PASSWORD_MAX_LENGTH },
        typed: {
          name: 'typeConfirm',
          label: 'Type the subject email to confirm (case-sensitive exact match):',
          expected: userEmail,
          mismatchHint: 'type-to-confirm does not match the subject email — re-type carefully',
        },
      }}
      submit={{ label: 'Set password', pending: 'Saving…' }}
      returnHref={`/admin/users/${userId}`}
      successDetails={(r) =>
        r.kind === 'admin_set_password' && (
          <>
            <div>credentialCreated: {String(r.credentialCreated)}</div>
            <div>outstandingResetTokensExpired: {String(r.outstandingResetTokensExpired)}</div>
            <div>credentialsLoginEnabled: {String(r.credentialsLoginEnabled)}</div>
          </>
        )
      }
    />
  );
}
