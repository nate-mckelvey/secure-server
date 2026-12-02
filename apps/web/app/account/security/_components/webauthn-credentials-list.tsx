/**
 * apps/web/app/account/security/_components/webauthn-credentials-list.tsx
 *
 * S102 — Client component rendering the user's active WebAuthn credentials
 * with a per-row "Remove" button. Remove flow uses type-to-confirm: clicking
 * Remove reveals an input that must match the device name verbatim before
 * the form can submit (Q7 alternative path; codified as the friction layer
 * for per-credential remove without the email-confirm round-trip).
 */

'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';

import { Button, Stack, Text } from '@client/ui';

import { removeWebauthnCredentialAction } from '../2fa/webauthn/actions';

interface CredentialRowProps {
  credentialId: string;
  deviceName: string;
  createdAt: string;
  lastUsedAt: string | null;
}

interface Props {
  credentials: CredentialRowProps[];
}

export function WebauthnCredentialsList({ credentials }: Props) {
  if (credentials.length === 0) {
    return (
      <Text variant="muted">
        No security keys enrolled yet. Add one to make sign-in faster and phishing-resistant.
      </Text>
    );
  }

  return (
    <Stack gap={3}>
      {credentials.map((c) => (
        <CredentialRow key={c.credentialId} {...c} />
      ))}
    </Stack>
  );
}

function CredentialRow(props: CredentialRowProps) {
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const [typeConfirm, setTypeConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function onRemoveSubmit(e: FormEvent) {
    e.preventDefault();
    if (typeConfirm.trim() !== props.deviceName) {
      setError(`Type "${props.deviceName}" exactly to confirm removal.`);
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      const formData = new FormData();
      formData.set('credentialId', props.credentialId);
      formData.set('typeConfirm', typeConfirm.trim());
      const result = await removeWebauthnCredentialAction(undefined, formData);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      // Refresh the page so the list reloads from the server.
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove the security key.');
    } finally {
      setSubmitting(false);
    }
  }

  const lastUsedLabel = props.lastUsedAt
    ? `Last used ${formatRelative(props.lastUsedAt)}`
    : 'Never used';

  return (
    <div className="rounded-md border border-input bg-background p-3">
      <Stack gap={2}>
        <Stack direction="row" gap={2} align="center" className="justify-between">
          <Stack gap={0}>
            <Text>
              <strong>{props.deviceName}</strong>
            </Text>
            <Text variant="caption">
              Added {formatRelative(props.createdAt)} · {lastUsedLabel}
            </Text>
          </Stack>
          {!confirming ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirming(true)}>
              Remove
            </Button>
          ) : null}
        </Stack>
        {confirming ? (
          <form onSubmit={onRemoveSubmit}>
            <Stack gap={2}>
              <Text variant="caption">
                Type the device name <strong>{props.deviceName}</strong> exactly to confirm removal.
              </Text>
              <input
                type="text"
                value={typeConfirm}
                onChange={(e) => setTypeConfirm(e.target.value)}
                placeholder={props.deviceName}
                className="rounded border px-2 py-1 text-sm"
                aria-label={`Type ${props.deviceName} to confirm removal`}
                disabled={submitting}
                autoFocus
              />
              {error ? (
                <Text variant="small" className="text-destructive" role="alert">
                  {error}
                </Text>
              ) : null}
              <Stack direction="row" gap={2}>
                <Button
                  type="submit"
                  variant="destructive"
                  size="sm"
                  disabled={typeConfirm.trim() !== props.deviceName || submitting}
                >
                  {submitting ? 'Removing…' : 'Confirm remove'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setConfirming(false);
                    setTypeConfirm('');
                    setError(null);
                  }}
                  disabled={submitting}
                >
                  Cancel
                </Button>
              </Stack>
            </Stack>
          </form>
        ) : null}
      </Stack>
    </div>
  );
}

function formatRelative(iso: string): string {
  try {
    const d = new Date(iso);
    return d.toISOString().slice(0, 10);
  } catch {
    return iso;
  }
}
