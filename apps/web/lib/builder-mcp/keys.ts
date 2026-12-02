/**
 * apps/web/lib/builder-mcp/keys.ts
 *
 * Personal builder MCP keys (builder_mcp_keys). A key is `psb_` + 32 random
 * bytes (base64url). Only its SHA-256 hex is stored; the plaintext is
 * returned once, at issue, and never again.
 *
 * Every query here is cross-user by nature (a bearer arrives before we know
 * who sent it; founders manage everyone's keys), so each one is wrapped in
 * adminScopedQuery with its reason.
 */

import 'server-only';

import { createHash, randomBytes } from 'node:crypto';

import { builderMcpKeys, db, desc, eq, users } from '@client/db';
import { adminScopedQuery } from '@client/shared';

export const BUILDER_KEY_PREFIX = 'psb_';
/** Default lifetime of an issued key. Founders re-issue on expiry. */
export const BUILDER_KEY_TTL_DAYS = 90;

export function hashBuilderToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function mintBuilderToken(): string {
  return BUILDER_KEY_PREFIX + randomBytes(32).toString('base64url');
}

export function looksLikeBuilderToken(raw: string): boolean {
  return raw.startsWith(BUILDER_KEY_PREFIX) && raw.length >= BUILDER_KEY_PREFIX.length + 40;
}

export interface BuilderKeyRow {
  id: number;
  userId: number;
  revokedAt: Date | null;
  expiresAt: Date;
}

export async function findBuilderKeyByToken(token: string): Promise<BuilderKeyRow | null> {
  const rows = await adminScopedQuery('builder_mcp.key_lookup', async () =>
    db
      .select({
        id: builderMcpKeys.id,
        userId: builderMcpKeys.userId,
        revokedAt: builderMcpKeys.revokedAt,
        expiresAt: builderMcpKeys.expiresAt,
      })
      .from(builderMcpKeys)
      .where(eq(builderMcpKeys.tokenHash, hashBuilderToken(token)))
      .limit(1)
  );
  const row = rows[0];
  return row ? { ...row, id: Number(row.id), userId: Number(row.userId) } : null;
}

export async function touchBuilderKey(keyId: number, now: Date): Promise<void> {
  await adminScopedQuery('builder_mcp.key_touch', async () =>
    db.update(builderMcpKeys).set({ lastUsedAt: now }).where(eq(builderMcpKeys.id, keyId))
  );
}

/** Issue a key for `userId`. Returns the plaintext token — show it once. */
export async function issueBuilderKey(opts: {
  userId: number;
  label: string;
  createdByUserId: number;
  now: Date;
}): Promise<{ keyId: number; token: string; expiresAt: Date }> {
  const token = mintBuilderToken();
  const expiresAt = new Date(opts.now.getTime() + BUILDER_KEY_TTL_DAYS * 24 * 60 * 60 * 1000);
  const result = (await adminScopedQuery('builder_mcp.key_issue', async () =>
    db.insert(builderMcpKeys).values({
      userId: opts.userId,
      label: opts.label,
      tokenHash: hashBuilderToken(token),
      createdByUserId: opts.createdByUserId,
      createdAt: opts.now,
      expiresAt,
    })
  )) as unknown as [{ insertId?: number }, unknown];
  const keyId = Number(result[0]?.insertId ?? 0);
  if (!keyId) throw new Error('builder key insert returned no id');
  return { keyId, token, expiresAt };
}

/** Revoke a key. Returns the owner id, or null when the key does not exist. */
export async function revokeBuilderKey(keyId: number, now: Date): Promise<number | null> {
  const rows = await adminScopedQuery('builder_mcp.key_revoke_lookup', async () =>
    db
      .select({ userId: builderMcpKeys.userId })
      .from(builderMcpKeys)
      .where(eq(builderMcpKeys.id, keyId))
      .limit(1)
  );
  if (!rows[0]) return null;
  await adminScopedQuery('builder_mcp.key_revoke', async () =>
    db.update(builderMcpKeys).set({ revokedAt: now }).where(eq(builderMcpKeys.id, keyId))
  );
  return Number(rows[0].userId);
}

export interface BuilderKeyListing {
  id: number;
  label: string;
  userId: number;
  userEmail: string;
  userRole: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date;
  revokedAt: Date | null;
}

export async function listBuilderKeys(): Promise<BuilderKeyListing[]> {
  const rows = await adminScopedQuery('builder_mcp.key_list', async () =>
    db
      .select({
        id: builderMcpKeys.id,
        label: builderMcpKeys.label,
        userId: builderMcpKeys.userId,
        userEmail: users.email,
        userRole: users.role,
        createdAt: builderMcpKeys.createdAt,
        lastUsedAt: builderMcpKeys.lastUsedAt,
        expiresAt: builderMcpKeys.expiresAt,
        revokedAt: builderMcpKeys.revokedAt,
      })
      .from(builderMcpKeys)
      .innerJoin(users, eq(builderMcpKeys.userId, users.id))
      .orderBy(desc(builderMcpKeys.createdAt))
      .limit(200)
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), userId: Number(r.userId) }));
}
