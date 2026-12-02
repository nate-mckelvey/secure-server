/**
 * packages/shared/src/client-connection-crypto.ts
 *
 * S176 Path DA — encryption-at-rest for client-connection OAuth tokens.
 *
 * Thin wrapper over the S98 AES-256-GCM substrate (./encryption.ts). The
 * client-connection vault stores third-party OAuth access/refresh tokens, so
 * they MUST be reversible (we replay them against the provider API) → the same
 * symmetric-encryption primitive the 2FA secrets use.
 *
 * KEY RESOLUTION (fully blast-radius-isolated — S294):
 *   1. CLIENT_CONNECTIONS_ENCRYPTION_KEY — the dedicated key. MANDATORY: this is
 *      the SOLE primary key for both encrypt and decrypt. Unset → hard-fail
 *      (InvalidEncryptionKeyError); never a hardcoded default, and (since S294)
 *      never a cross-domain borrow of the 2FA key.
 *   2. CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY — OPTIONAL same-domain
 *      secondary. Unset in steady state; set ONLY during a dedicated-key
 *      rotation window, where it is a second decrypt candidate (mirrors the 2FA
 *      vault's own primary/secondary key pair). Encrypt NEVER uses it.
 *
 * HISTORY — S292 dual-key cutover → S294 fallback removal.
 *   S176→S292 the vault had no key of its own: when the dedicated key was unset
 *   it BORROWED the 2FA `TOTP` key. S292 made `encryption_key_id` meaningful
 *   (`'cc-dedicated-v1'` for dedicated rows vs the legacy `'default'` for borrow
 *   rows) and made decrypt key-id-aware + dual-key so a deliberate cutover could
 *   re-encrypt every row onto the dedicated key without breakage. That cutover
 *   ran + was prod-verified 2026-06-19 (25/25 rows → `cc-dedicated-v1`).
 *
 *   S294 (this module) completes the arc: the cross-domain 2FA-key borrow is
 *   REMOVED. The dedicated key is now mandatory and the only primary; a
 *   client-token compromise can no longer touch the 2FA vault key and vice
 *   versa. In its place is a proper SAME-DOMAIN secondary slot, so a FUTURE
 *   dedicated-key rotation (v1→v2) has a clean dual-key transition window
 *   without ever reaching across domains.
 *
 *   IRREVERSIBILITY: with the borrow gone, a legacy `'default'`-stamped row
 *   (encrypted under the 2FA key, never migrated) can NO LONGER be decrypted by
 *   this path — recovery for such a row is restore-from-backup, not a code
 *   fallback. The S292 cutover migrated every prod row, so none remain; the
 *   read-only integrity check (`acceptableClientConnectionKeyIds`) guards that.
 *
 * NEVER log a plaintext token or a decoded key. NO 'server-only' import
 * (node:crypto is universal; consumed by Server Actions + route handlers).
 */

import {
  DecryptionFailedError,
  InvalidEncryptionKeyError,
  decodeBase64Key,
  decrypt,
  encrypt,
} from './encryption';

/** Env var carrying the dedicated 32-byte base64 key for this vault. MANDATORY. */
export const CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV = 'CLIENT_CONNECTIONS_ENCRYPTION_KEY';
/**
 * OPTIONAL same-domain secondary key — the previous dedicated key kept readable
 * during a dedicated-key rotation window (mirrors the 2FA vault's own
 * primary/secondary key pair). Unset in steady state; encrypt never uses it.
 */
export const CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV =
  'CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY';

/**
 * The key id stamped on rows encrypted with the CURRENT dedicated key (S292).
 * Bumping the `-vN` suffix is how a future dedicated-key rotation distinguishes
 * generations without a schema change.
 */
export const CLIENT_CONNECTIONS_DEDICATED_KEY_ID = 'cc-dedicated-v1';

/**
 * Ordering hint matched by the OPTIONAL secondary key during a rotation window.
 * Steady state: the secondary slot is unset, so NO stored row ever carries this
 * id — the only legitimate stamp is CLIENT_CONNECTIONS_DEDICATED_KEY_ID.
 *
 * To rotate the dedicated key (v1→v2, see
 * docs/runbooks/client-connections-encryption-key-rotation.md §7): set this
 * constant to the CURRENT value of CLIENT_CONNECTIONS_DEDICATED_KEY_ID
 * (e.g. `'cc-dedicated-v1'`), then bump CLIENT_CONNECTIONS_DEDICATED_KEY_ID
 * (e.g. `'cc-dedicated-v2'`). The secondary then matches the not-yet-migrated
 * rows' stored id so the decrypt loop tries it first for those rows.
 */
export const CLIENT_CONNECTIONS_SECONDARY_KEY_ID = 'cc-dedicated-prev';

export interface ClientConnectionKeyResolution {
  key: Buffer;
  /** Always 'dedicated' — encrypt only ever uses the mandatory primary key. */
  source: 'dedicated';
}

/** One configured key + its source + the id it stamps / matches. */
interface ClientConnectionKeyCandidate {
  key: Buffer;
  source: 'dedicated' | 'secondary';
  /** Key id this source stamps on writes (and matches a row's hint on reads). */
  keyId: string;
}

/** True when an env value is set + non-blank. */
function isPresent(v: string | undefined | null): v is string {
  return v !== undefined && v !== null && v.trim() !== '';
}

/**
 * Resolve the vault key for ENCRYPT: the mandatory dedicated key. Throws
 * InvalidEncryptionKeyError when CLIENT_CONNECTIONS_ENCRYPTION_KEY is unset (or
 * malformed). Never borrows another domain's key. Optional env override for tests.
 */
export function resolveClientConnectionsEncryptionKey(
  env?: Record<string, string | undefined>
): ClientConnectionKeyResolution {
  const source = env ?? process.env;
  const dedicated = source[CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV];
  if (isPresent(dedicated)) {
    return { key: decodeBase64Key(dedicated), source: 'dedicated' };
  }
  throw new InvalidEncryptionKeyError(`${CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV} is not set`);
}

/** True when the mandatory dedicated key is configured (for dormant-detection). */
export function isClientConnectionsVaultConfigured(
  env?: Record<string, string | undefined>
): boolean {
  try {
    resolveClientConnectionsEncryptionKey(env);
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the ordered set of CONFIGURED decrypt keys: the MANDATORY dedicated key
 * first, then the OPTIONAL same-domain secondary (when set). Each malformed-but-
 * set key throws via decodeBase64Key — a typo fails loud rather than silently
 * disabling a key. Throws InvalidEncryptionKeyError when the dedicated key is
 * unset — even if the secondary is set (the dedicated key is mandatory).
 */
function resolveClientConnectionKeyCandidates(
  env?: Record<string, string | undefined>
): ClientConnectionKeyCandidate[] {
  const source = env ?? process.env;

  const dedicated = source[CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV];
  if (!isPresent(dedicated)) {
    throw new InvalidEncryptionKeyError(`${CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV} is not set`);
  }
  const candidates: ClientConnectionKeyCandidate[] = [
    {
      key: decodeBase64Key(dedicated),
      source: 'dedicated',
      keyId: CLIENT_CONNECTIONS_DEDICATED_KEY_ID,
    },
  ];

  const secondary = source[CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV];
  if (isPresent(secondary)) {
    candidates.push({
      key: decodeBase64Key(secondary),
      source: 'secondary',
      keyId: CLIENT_CONNECTIONS_SECONDARY_KEY_ID,
    });
  }

  return candidates;
}

/**
 * The set of encryption_key_ids that are LEGITIMATE on a stored row right now:
 * always the current dedicated id; PLUS the secondary id when (and only when) a
 * secondary key is configured (a rotation window). Pure — reads only the env.
 * Used by the read-only integrity check + the regression guard.
 */
export function acceptableClientConnectionKeyIds(
  env?: Record<string, string | undefined>
): string[] {
  const source = env ?? process.env;
  const ids = [CLIENT_CONNECTIONS_DEDICATED_KEY_ID];
  if (isPresent(source[CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY_ENV])) {
    ids.push(CLIENT_CONNECTIONS_SECONDARY_KEY_ID);
  }
  return ids;
}

/**
 * True when `keyId` is a legitimate stamp given the current key configuration.
 * A `null`/`undefined` id or any legacy id (e.g. the pre-S292 `'default'`
 * borrow stamp) is NOT acceptable — those rows can no longer be decrypted.
 */
export function isAcceptableClientConnectionKeyId(
  keyId: string | null | undefined,
  env?: Record<string, string | undefined>
): boolean {
  return keyId != null && acceptableClientConnectionKeyIds(env).includes(keyId);
}

export interface EncryptedClientToken {
  encryptedBlob: string;
  encryptionKeyId: string;
}

/**
 * Encrypt a plaintext OAuth token for storage. Uses the mandatory dedicated key
 * and stamps CLIENT_CONNECTIONS_DEDICATED_KEY_ID (`'cc-dedicated-v1'`). Returns
 * the base64 blob + that id to persist on the row. Caller MUST drop the
 * plaintext after this call. Hard-fails when the dedicated key is unset.
 */
export function encryptClientConnectionToken(
  plaintext: string,
  env?: Record<string, string | undefined>
): EncryptedClientToken {
  const { key } = resolveClientConnectionsEncryptionKey(env);
  const result = encrypt({ plaintext, key, encryptionKeyId: CLIENT_CONNECTIONS_DEDICATED_KEY_ID });
  return { encryptedBlob: result.encryptedBlob, encryptionKeyId: result.encryptionKeyId };
}

/**
 * Decrypt a stored OAuth-token blob. Tries each configured key — the mandatory
 * dedicated key + the optional same-domain secondary — ordered by the row's
 * stored `encryptionKeyId` hint, catching DecryptionFailedError between
 * attempts, so a blob encrypted under EITHER decrypts regardless of which is
 * canonical now (the dual-key rotation transition).
 *
 * `encryptionKeyId` is the value persisted on the row (pass
 * `connection.encryptionKeyId`); it only orders the attempts, it is never
 * trusted as the sole selector — a mislabeled row still decrypts as long as one
 * configured key matches. Omitting it falls back to dedicated-first order.
 *
 * Throws InvalidEncryptionKeyError when the dedicated key is unset (hard-fail —
 * never a cross-domain borrow), or DecryptionFailedError (from the LAST attempt)
 * when every configured key fails the GCM auth-tag check (tamper / both keys
 * wrong / a legacy row whose original key is no longer configured).
 */
export function decryptClientConnectionToken(
  encryptedBlob: string,
  env?: Record<string, string | undefined>,
  encryptionKeyId?: string | null
): string {
  const candidates = orderCandidatesByHint(
    resolveClientConnectionKeyCandidates(env),
    encryptionKeyId
  );

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return decrypt({ encryptedBlob, key: candidate.key });
    } catch (err) {
      // Only an auth-tag/key mismatch is worth trying the next key for. A
      // malformed-blob error (bad base64, too short) is independent of the key,
      // so propagate it immediately rather than masking it behind a fallback.
      if (!(err instanceof DecryptionFailedError)) throw err;
      lastError = err;
    }
  }
  throw lastError;
}

/**
 * Order the configured candidates so the one whose `keyId` matches the row's
 * stored hint is tried first; ties/unknowns keep the dedicated-first order from
 * resolveClientConnectionKeyCandidates. Pure; never reads the clock or env.
 */
function orderCandidatesByHint(
  candidates: ClientConnectionKeyCandidate[],
  encryptionKeyId?: string | null
): ClientConnectionKeyCandidate[] {
  if (!encryptionKeyId || candidates.length < 2) return candidates;
  const matchFirst = candidates.filter((c) => c.keyId === encryptionKeyId);
  if (matchFirst.length === 0) return candidates;
  const rest = candidates.filter((c) => c.keyId !== encryptionKeyId);
  return [...matchFirst, ...rest];
}
