/**
 * apps/web/app/admin/connections/actions.ts
 *
 * Founder Server Actions for the client-connection vault:
 *   - saveManualConnectionAction  — encrypt + upsert a manually-supplied
 *     credential (API key / credential JSON) for a (client, provider).
 *   - disconnectConnectionAction  — purge a stored connection (clears
 *     tokens; the row flips to 'revoked').
 *
 * All gated by requireDataStreamAccess + audited. Credential plaintext is NEVER
 * logged or written to the audit payload — only its byte length.
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import {
  encryptClientConnectionToken,
  isClientConnectionsVaultConfigured,
  logger,
} from '@client/shared';
import {
  clients,
  db,
  eq,
  getClientConnection,
  purgeClientConnection,
  upsertClientConnection,
} from '@client/db';

import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { findConnectionProvider } from '@/lib/admin/connection-providers';

import {
  ClientNotFoundError,
  ConnectionNotFoundError,
  InvalidClientIdError,
  InvalidCredentialError,
  UnknownProviderError,
  VaultNotConfiguredError,
  type SerializedClientConnectionActionResult,
} from './_lib/action-types';

const REVALIDATE_PATH = '/admin/connections';
const MAX_CREDENTIAL_BYTES = 8 * 1024;

function coerceClientId(raw: unknown): number {
  if (typeof raw !== 'string') throw new InvalidClientIdError();
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) throw new InvalidClientIdError();
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidClientIdError();
  return n;
}

function toResult(err: unknown): SerializedClientConnectionActionResult {
  if (err instanceof Error) return { ok: false, message: err.message };
  return { ok: false, message: 'Something went wrong.' };
}

/**
 * Encrypt + store a manually-supplied credential for (client, provider).
 * Form fields: client_id, provider, credential, external_account_id (optional).
 */
export async function saveManualConnectionAction(
  formData: FormData
): Promise<SerializedClientConnectionActionResult> {
  const founder = await requireDataStreamAccess('/admin/connections');
  try {
    if (!isClientConnectionsVaultConfigured()) throw new VaultNotConfiguredError();

    const clientId = coerceClientId(formData.get('client_id'));
    const providerRaw = formData.get('provider');
    const provider =
      typeof providerRaw === 'string' ? findConnectionProvider(providerRaw.trim()) : null;
    if (!provider) throw new UnknownProviderError();

    const credentialRaw = formData.get('credential');
    const credential = typeof credentialRaw === 'string' ? credentialRaw.trim() : '';
    if (credential.length === 0 || Buffer.byteLength(credential, 'utf8') > MAX_CREDENTIAL_BYTES) {
      throw new InvalidCredentialError();
    }

    const externalAccountRaw = formData.get('external_account_id');
    const externalAccountId =
      typeof externalAccountRaw === 'string' && externalAccountRaw.trim() !== ''
        ? externalAccountRaw.trim().slice(0, 255)
        : null;

    const clientRows = await db
      .select({ id: clients.id, name: clients.name })
      .from(clients)
      .where(eq(clients.id, clientId))
      .limit(1);
    const client = clientRows[0];
    if (!client) throw new ClientNotFoundError();

    const now = new Date();
    const encrypted = encryptClientConnectionToken(credential);
    await upsertClientConnection({
      clientId,
      provider: provider.id,
      status: 'connected',
      encryptedAccessToken: encrypted.encryptedBlob,
      encryptedRefreshToken: null,
      encryptionKeyId: encrypted.encryptionKeyId,
      tokenExpiresAt: null,
      scopes: null,
      externalAccountId,
      externalPropertyId: null,
      externalMetadata: { selectionSource: 'manual' },
      connectedAt: now,
      now,
    });

    await auditLog({
      actionType: 'admin.client_connection.manual_credential_saved',
      actorUserId: founder.id,
      targetType: 'client',
      targetId: clientId,
      payload: {
        provider: provider.id,
        credentialBytes: Buffer.byteLength(credential, 'utf8'),
        externalAccountId,
      },
      auditReason: `Manual ${provider.label} credential saved for ${client.name}`,
    });

    revalidatePath(REVALIDATE_PATH);
    return { ok: true, message: `${provider.label} credential saved for ${client.name}.` };
  } catch (err) {
    logger.error('admin.client_connection.save_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    Sentry.captureException(err, { tags: { area: 'admin.client_connections.save' } });
    return toResult(err);
  }
}

/**
 * Purge a stored connection's tokens (row flips to 'revoked').
 * Form fields: client_id, provider.
 */
export async function disconnectConnectionAction(
  formData: FormData
): Promise<SerializedClientConnectionActionResult> {
  const founder = await requireDataStreamAccess('/admin/connections');
  try {
    const clientId = coerceClientId(formData.get('client_id'));
    const providerRaw = formData.get('provider');
    const providerId = typeof providerRaw === 'string' ? providerRaw.trim() : '';
    if (providerId === '') throw new ConnectionNotFoundError();

    const existing = await getClientConnection({ clientId, provider: providerId });
    if (!existing) throw new ConnectionNotFoundError();

    await purgeClientConnection({ clientId, provider: providerId, now: new Date() });

    await auditLog({
      actionType: 'admin.client_connection.disconnected',
      actorUserId: founder.id,
      targetType: 'client',
      targetId: clientId,
      payload: { provider: providerId },
      auditReason: `Connection ${providerId} disconnected for client #${clientId}`,
    });

    revalidatePath(REVALIDATE_PATH);
    return { ok: true, message: 'Connection disconnected.' };
  } catch (err) {
    logger.error('admin.client_connection.disconnect_failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    Sentry.captureException(err, { tags: { area: 'admin.client_connections.disconnect' } });
    return toResult(err);
  }
}
