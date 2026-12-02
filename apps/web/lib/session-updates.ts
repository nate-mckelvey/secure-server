/**
 * apps/web/lib/session-updates.ts
 *
 * The ONLY ways to grant something on the current session's JWT. Each one
 * re-mints the cookie through Auth.js with a short-lived server-only proof
 * bound to the session's own user (lib/session-update-proof.ts), which the
 * jwt callback in auth.ts requires. With no session they do nothing.
 *
 *   clearTwoFactorGate()  — after a second factor was verified server-side.
 *   renewSessionAuthTime(subjectUserId) — after subjectUserId's
 *     users.session_version_bumped_at was bumped by their own action, so
 *     THIS device survives the revocation every other session just
 *     received. A session belonging to anyone else (a forwarded confirm
 *     link) is left alone.
 */

import 'server-only';

import { auth, unstable_update } from '@/auth';

import { mintSessionUpdateProof } from './session-update-proof';

type UpdatePayload = Parameters<typeof unstable_update>[0];

async function updateWithProof(
  payload: Record<string, unknown>,
  onlyForUserId?: number
): Promise<void> {
  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) return;
  if (onlyForUserId !== undefined && Number(userId) !== onlyForUserId) return;
  await unstable_update({
    ...payload,
    sessionUpdateProof: mintSessionUpdateProof(userId),
  } as UpdatePayload);
}

export async function clearTwoFactorGate(): Promise<void> {
  await updateWithProof({ user: { requires2faVerification: false } });
}

export async function renewSessionAuthTime(subjectUserId: number): Promise<void> {
  await updateWithProof({ renewAuthTime: true }, subjectUserId);
}
