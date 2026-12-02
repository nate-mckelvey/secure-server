/**
 * packages/db/src/user-trusted-devices.ts
 *
 * Path-AF-trusted-device-list / S103 — Schema-adjacent helper for the
 * `user_trusted_devices` table. 19TH schema-adjacent helper (4-over the
 * rule-of-three trigger at N=15). FIRST CONSUMER OF THE S102 helper-builder
 * FACTORY — the factory's canonical surface area is LOCKED IN at S103 by
 * what this helper needs (Q7 sign-off).
 *
 * Greenfield-with-factory pattern (S103 codification):
 *   - The 7 generic CRUD surfaces (insertOne / findByPK / listByOwnerActive /
 *     countByOwnerActive / softDeleteByPK / hardDeleteAllByOwner /
 *     touchLastUsedAt) come from `buildCrudHelpers` in ./helper-builder.
 *   - The 2 custom-key surfaces (find-active-by-token-hash + touch-by-token-
 *     hash) stay INLINE here because the factory is for PK-keyed CRUD;
 *     custom-key lookups are bespoke per S103 codification.
 *   - The user-facing surface is a single barrel of named exports —
 *     consumers don't care which surfaces come from the factory vs inline.
 *
 * Custom-key lookups (INLINE — outside the factory's canonical surface):
 *   - findActiveTrustedDeviceByTokenHash(tokenHash)
 *       Used by middleware bypass-route to resolve the cookie to a row.
 *       Active-row predicate: disabled_at IS NULL AND expires_at > NOW().
 *       Idiom note: NOW() comparison runs on the DB clock to avoid
 *       app-server skew.
 *   - touchTrustedDeviceLastUsedAtByTokenHash(tokenHash, usedAt)
 *       Ratchet last_used_at on a successful cookie hit. Atomic UPDATE
 *       keyed by token_hash (the bypass route already has the hash;
 *       additional findByPK round-trip would be wasted I/O).
 *
 * Token-hash storage:
 *   plaintext NEVER persisted. The cookie carries the plaintext + an HMAC
 *   signature (defense-in-depth pre-check). The DB row stores SHA-256 hex
 *   only. See @client/shared/trusted-device for the token primitives and
 *   the COOKIE-TRUST-AT-COOKIE-LAYER footgun.
 *
 * Lifecycle:
 *   - INSERT: at /auth/2fa verify-success (OR /account/security/2fa/webauthn
 *     verify-at-signin-success) when trust_device=true on the form.
 *   - UPDATE last_used_at: middleware bypass-route on each verified cookie hit.
 *   - UPDATE disabled_at: per-device untrust via S95 GET-confirm + POST-redeem
 *     email-confirm flow.
 *   - DELETE: GDPR cascade effect #6 (S103 — 7→8 ACTIVE effects), admin
 *     force-disable 2FA (S103 — extends to 6-step atomic UPDATE), untrust-all
 *     panic button, S99 confirmDisableTwoFactorAction full-disable path.
 */

import { adminScopedQuery } from '@client/shared';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';

import { db, userTrustedDevices } from './index';
import type { UserTrustedDevice } from './schema';
import { buildCrudHelpers } from './helper-builder';

// ---------------------------------------------------------------------------
// Factory-built CRUD surface (S102 helper-builder; S103 FIRST CONSUMER).
// ---------------------------------------------------------------------------

const crud = buildCrudHelpers<typeof userTrustedDevices, UserTrustedDevice>({
  reasonPrefix: 'user_trusted_device',
  table: userTrustedDevices,
  primaryKeyColumn: userTrustedDevices.id,
  softDeleteColumn: userTrustedDevices.disabledAt,
  softDeleteJsKey: 'disabledAt',
  tenantColumn: userTrustedDevices.userId,
  touchTimestampColumn: userTrustedDevices.lastUsedAt,
  touchTimestampJsKey: 'lastUsedAt',
});

// ---------------------------------------------------------------------------
// INSERT — called at /auth/2fa trust-mint success.
// ---------------------------------------------------------------------------

export interface InsertTrustedDeviceOptions {
  userId: number;
  tokenHash: string;
  deviceName: string;
  userAgentLabel: string;
  truncatedIp: string | null;
  trustedAt: Date;
  expiresAt: Date;
}

export async function insertTrustedDevice(opts: InsertTrustedDeviceOptions) {
  return crud.insertOne({
    userId: opts.userId,
    tokenHash: opts.tokenHash,
    deviceName: opts.deviceName,
    userAgentLabel: opts.userAgentLabel,
    truncatedIp: opts.truncatedIp,
    trustedAt: opts.trustedAt,
    expiresAt: opts.expiresAt,
  });
}

// ---------------------------------------------------------------------------
// LIST + COUNT — /account/security/2fa/trusted-devices loader + cap check.
// NOTE: factory's listByOwnerActive only filters disabled_at; we extend to
// also filter expires_at > NOW() inline (the active-row predicate per S103).
// ---------------------------------------------------------------------------

export async function listActiveTrustedDevicesByUserId(
  userId: number
): Promise<UserTrustedDevice[]> {
  const rows = (await adminScopedQuery('list_active_trusted_devices.select', async () =>
    db
      .select()
      .from(userTrustedDevices)
      .where(
        and(
          eq(userTrustedDevices.userId, userId),
          isNull(userTrustedDevices.disabledAt),
          gt(userTrustedDevices.expiresAt, new Date())
        )
      )
      .orderBy(sql`last_used_at IS NULL, last_used_at DESC`)
  )) as UserTrustedDevice[];
  return rows;
}

export async function countActiveTrustedDevicesByUserId(userId: number): Promise<number> {
  const rows = (await adminScopedQuery('count_active_trusted_devices.select', async () =>
    db
      .select({ n: sql<number>`COUNT(*)` })
      .from(userTrustedDevices)
      .where(
        and(
          eq(userTrustedDevices.userId, userId),
          isNull(userTrustedDevices.disabledAt),
          gt(userTrustedDevices.expiresAt, new Date())
        )
      )
  )) as Array<{ n: number }>;
  const head = rows[0];
  if (!head || typeof head.n !== 'number') return 0;
  return head.n;
}

// ---------------------------------------------------------------------------
// findByPK — used by the per-device untrust GET-confirm preview page.
// ---------------------------------------------------------------------------

export async function findTrustedDeviceById(id: number): Promise<UserTrustedDevice | null> {
  return crud.findByPK(id);
}

// ---------------------------------------------------------------------------
// findActiveByTokenHash — INLINE (custom-key lookup; outside factory surface).
// Used by middleware bypass-route to resolve the cookie to a row.
// ---------------------------------------------------------------------------

export type FindActiveTrustedDeviceOutcome =
  | { kind: 'ok'; device: UserTrustedDevice }
  | { kind: 'expired'; device: UserTrustedDevice }
  | { kind: 'soft_deleted'; device: UserTrustedDevice }
  | { kind: 'not_found' };

/**
 * Look up a row by token_hash. Returns a discriminated outcome so the
 * bypass-route can audit the rejection reason (codified S103 footgun:
 * cookie_replay_detected MUST be audit_logged at FATAL).
 */
export async function findActiveTrustedDeviceByTokenHash(
  tokenHash: string
): Promise<FindActiveTrustedDeviceOutcome> {
  const rows = (await adminScopedQuery('find_active_trusted_device.select', async () =>
    db.select().from(userTrustedDevices).where(eq(userTrustedDevices.tokenHash, tokenHash)).limit(1)
  )) as UserTrustedDevice[];
  const row = rows[0];
  if (!row) return { kind: 'not_found' };
  if (row.disabledAt !== null && row.disabledAt !== undefined) {
    return { kind: 'soft_deleted', device: row };
  }
  if (row.expiresAt.getTime() <= Date.now()) {
    return { kind: 'expired', device: row };
  }
  return { kind: 'ok', device: row };
}

// ---------------------------------------------------------------------------
// touchByTokenHash — INLINE (custom-key touch; outside factory surface).
// Ratchet last_used_at via tokenHash key on a successful bypass-route hit.
// ---------------------------------------------------------------------------

export type TouchTrustedDeviceOutcome =
  | { ok: true; touchedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export async function touchTrustedDeviceLastUsedAtByTokenHash(
  tokenHash: string,
  usedAt: Date
): Promise<TouchTrustedDeviceOutcome> {
  let result: unknown;
  try {
    result = await adminScopedQuery('touch_trusted_device_last_used_at.update', async () =>
      db
        .update(userTrustedDevices)
        .set({ lastUsedAt: usedAt })
        .where(
          and(eq(userTrustedDevices.tokenHash, tokenHash), isNull(userTrustedDevices.disabledAt))
        )
    );
  } catch (error) {
    return { ok: false, kind: 'persist_failed', error };
  }
  return { ok: true, touchedRows: extractAffectedRows(result) };
}

// ---------------------------------------------------------------------------
// SOFT DELETE — per-device untrust (S95 GET-confirm + POST-redeem flow).
// Factory's softDeleteByPK; user-scope check baked in.
// ---------------------------------------------------------------------------

export async function softDeleteTrustedDeviceById(opts: {
  id: number;
  userId: number;
  disabledAt: Date;
}) {
  return crud.softDeleteByPK({
    pk: opts.id,
    ownerId: opts.userId,
    disabledAt: opts.disabledAt,
  });
}

// ---------------------------------------------------------------------------
// HARD DELETE ALL — untrust-all panic + admin force-disable + GDPR cascade
// + S99 full-disable extension. Factory's hardDeleteAllByOwner.
// ---------------------------------------------------------------------------

export async function deleteAllTrustedDevicesByUserId(userId: number) {
  return crud.hardDeleteAllByOwner(userId);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function extractAffectedRows(result: unknown): number {
  if (!Array.isArray(result) || result.length === 0) return 0;
  const head = result[0];
  if (!head || typeof head !== 'object' || !('affectedRows' in head)) return 0;
  const n = (head as { affectedRows?: number }).affectedRows;
  return typeof n === 'number' && n >= 0 ? n : 0;
}
