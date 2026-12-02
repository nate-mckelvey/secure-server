/**
 * apps/web/app/admin/builder-keys/actions.ts
 *
 * Founder-only: issue and revoke personal builder MCP keys.
 *
 * A key may only be issued to an ACTIVE founder or builder — the same set
 * the endpoint admits (lib/builder-mcp/authenticate.ts). The plaintext token
 * is returned exactly once, from issueBuilderKeyAction; it is never stored
 * or logged.
 *
 * Audit log:
 *   - admin.builder_mcp_key.issued  (payload {keyId, ownerUserId, label, expiresAt})
 *   - admin.builder_mcp_key.revoked (payload {keyId, ownerUserId})
 */

'use server';

import { revalidatePath } from 'next/cache';

import { auditLog } from '@/lib/audit-log';
import { lookupUserById } from '@/lib/admin/lookup-user';
import { requireFounder } from '@/lib/auth-helpers';
import { BUILDER_MCP_ROLES } from '@/lib/builder-mcp/authenticate';
import { issueBuilderKey, revokeBuilderKey } from '@/lib/builder-mcp/keys';

const PAGE_PATH = '/admin/builder-keys';

export type IssueBuilderKeyResult =
  | { ok: true; keyId: number; token: string; expiresAt: string; ownerEmail: string }
  | { ok: false; message: string };

export async function issueBuilderKeyAction(
  _prev: IssueBuilderKeyResult | null,
  formData: FormData
): Promise<IssueBuilderKeyResult> {
  const founder = await requireFounder(PAGE_PATH);

  const userId = Number(formData.get('userId'));
  const label = String(formData.get('label') ?? '').trim();
  if (!Number.isInteger(userId) || userId <= 0) return { ok: false, message: 'Pick a person.' };
  if (label.length === 0 || label.length > 100) {
    return { ok: false, message: 'Label is required (up to 100 characters).' };
  }

  const owner = await lookupUserById(userId);
  if (!owner || owner.deletedAt !== null || !BUILDER_MCP_ROLES.has(owner.role)) {
    return {
      ok: false,
      message: 'Builder keys can only be issued to an active founder or builder.',
    };
  }

  const issued = await issueBuilderKey({
    userId,
    label,
    createdByUserId: founder.id,
    now: new Date(),
  });

  await auditLog({
    actionType: 'admin.builder_mcp_key.issued',
    actorUserId: founder.id,
    targetType: 'builder_mcp_keys',
    targetId: issued.keyId,
    payload: {
      keyId: issued.keyId,
      ownerUserId: userId,
      label,
      expiresAt: issued.expiresAt.toISOString(),
    },
    auditReason: `Founder (${founder.email}) issued builder MCP key "${label}" to ${owner.email}`,
  });

  revalidatePath(PAGE_PATH);
  return {
    ok: true,
    keyId: issued.keyId,
    token: issued.token,
    expiresAt: issued.expiresAt.toISOString(),
    ownerEmail: owner.email,
  };
}

export async function revokeBuilderKeyAction(formData: FormData): Promise<void> {
  const founder = await requireFounder(PAGE_PATH);
  const keyId = Number(formData.get('keyId'));
  if (!Number.isInteger(keyId) || keyId <= 0) return;

  const ownerUserId = await revokeBuilderKey(keyId, new Date());
  if (ownerUserId === null) return;

  await auditLog({
    actionType: 'admin.builder_mcp_key.revoked',
    actorUserId: founder.id,
    targetType: 'builder_mcp_keys',
    targetId: keyId,
    payload: { keyId, ownerUserId },
    auditReason: `Founder (${founder.email}) revoked builder MCP key #${keyId}`,
  });
  revalidatePath(PAGE_PATH);
}
