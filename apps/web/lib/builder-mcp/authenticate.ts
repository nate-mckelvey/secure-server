/**
 * apps/web/lib/builder-mcp/authenticate.ts
 *
 * Who is calling /api/mcp/builder? A personal key resolves to exactly one
 * person, and that person must STILL hold builder access at call time:
 *
 *   - key exists, is not revoked, and has not expired;
 *   - its owner exists and is not soft-deleted;
 *   - the owner's role is founder or builder (BUILDER_MCP_ROLES).
 *
 * Demoting or deleting a builder therefore cuts their MCP access on the next
 * call, without anyone having to remember to revoke the key. Every failure
 * collapses to a single 401 at the route so a caller cannot probe which
 * check failed.
 *
 * Collaborators are injected so the matrix is unit-tested without a DB.
 */

import type { BuilderKeyRow } from './keys';

export const BUILDER_MCP_ROLES: ReadonlySet<string> = new Set(['founder', 'builder']);

export interface BuilderMcpCaller {
  keyId: number;
  userId: number;
  email: string;
  role: string;
}

export type BuilderMcpAuthDenyReason =
  | 'missing_bearer'
  | 'malformed_token'
  | 'unknown_key'
  | 'revoked'
  | 'expired'
  | 'owner_inactive'
  | 'role_not_allowed'
  | 'lookup_failed';

export type BuilderMcpAuthResult =
  | { ok: true; caller: BuilderMcpCaller }
  | { ok: false; reason: BuilderMcpAuthDenyReason; keyId?: number; userId?: number };

export interface BuilderMcpAuthDeps {
  looksLikeToken: (raw: string) => boolean;
  findKey: (token: string) => Promise<BuilderKeyRow | null>;
  findUser: (
    userId: number
  ) => Promise<{ id: number; email: string; role: string; deletedAt: Date | null } | null>;
  now: () => Date;
}

export async function authenticateBuilderMcp(
  authorizationHeader: string | null,
  deps: BuilderMcpAuthDeps
): Promise<BuilderMcpAuthResult> {
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader?.trim() ?? '');
  if (!match) return { ok: false, reason: 'missing_bearer' };
  const token = match[1]!;
  if (!deps.looksLikeToken(token)) return { ok: false, reason: 'malformed_token' };

  try {
    const key = await deps.findKey(token);
    if (!key) return { ok: false, reason: 'unknown_key' };
    if (key.revokedAt !== null) return { ok: false, reason: 'revoked', keyId: key.id };
    if (key.expiresAt.getTime() <= deps.now().getTime()) {
      return { ok: false, reason: 'expired', keyId: key.id };
    }

    const user = await deps.findUser(key.userId);
    if (!user || user.deletedAt !== null) {
      return { ok: false, reason: 'owner_inactive', keyId: key.id, userId: key.userId };
    }
    if (!BUILDER_MCP_ROLES.has(user.role)) {
      return { ok: false, reason: 'role_not_allowed', keyId: key.id, userId: user.id };
    }

    return {
      ok: true,
      caller: { keyId: key.id, userId: user.id, email: user.email, role: user.role },
    };
  } catch {
    return { ok: false, reason: 'lookup_failed' };
  }
}
