/**
 * apps/web/lib/session-update-proof.ts
 *
 * Why this exists: Auth.js exposes POST /api/auth/session, which runs the
 * jwt callback with trigger='update' and `session` = whatever JSON the
 * BROWSER sent (CSRF-checked, nothing more). So any session change that
 * grants something — clearing the 2FA gate, renewing the sign-in time that
 * force-reauth compares against — must carry a proof the browser cannot
 * produce: an HMAC (keyed by AUTH_SECRET) over the user id and a short
 * expiry, minted server-side and handed to the jwt callback inside the
 * same server-side unstable_update call (lib/session-updates.ts). It is
 * never written to the token or the session, so it never reaches the client.
 *
 * Pure (node:crypto only) so auth.ts and its tests can use it directly.
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

export const SESSION_UPDATE_PROOF_TTL_MS = 60_000;

function key(secret: string | undefined): string {
  if (!secret) throw new Error('AUTH_SECRET is required to mint or verify a session update proof');
  return `session-update:${secret}`;
}

function sign(body: string, secret: string | undefined): string {
  return createHmac('sha256', key(secret)).update(body).digest('base64url');
}

export function mintSessionUpdateProof(
  userId: number | string,
  opts: { now?: number; secret?: string } = {}
): string {
  const expiresAt = (opts.now ?? Date.now()) + SESSION_UPDATE_PROOF_TTL_MS;
  const body = `${String(userId)}.${expiresAt}`;
  return `${body}.${sign(body, opts.secret ?? process.env.AUTH_SECRET)}`;
}

/** True only for an unexpired proof minted for exactly this user. Never throws. */
export function verifySessionUpdateProof(
  proof: unknown,
  userId: string | undefined,
  opts: { now?: number; secret?: string } = {}
): boolean {
  if (typeof proof !== 'string' || !userId) return false;
  const parts = proof.split('.');
  if (parts.length !== 3) return false;
  const [proofUserId, expiresRaw, mac] = parts as [string, string, string];
  if (proofUserId !== userId) return false;
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt < (opts.now ?? Date.now())) return false;
  try {
    const expected = Buffer.from(
      sign(`${proofUserId}.${expiresRaw}`, opts.secret ?? process.env.AUTH_SECRET)
    );
    const given = Buffer.from(mac);
    return expected.length === given.length && timingSafeEqual(expected, given);
  } catch {
    return false;
  }
}
