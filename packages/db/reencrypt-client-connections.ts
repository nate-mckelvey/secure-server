/**
 * packages/db/reencrypt-client-connections.ts
 *
 * S292 — one-time, idempotent, READ-BACK-VERIFIED re-encrypt pass for the
 * client_connections token vault (admin-go-live Note A → dual-key rotation).
 *
 * WHAT IT DOES
 *   For every client_connections row that holds at least one non-null encrypted
 *   column (access and/or refresh token), it:
 *     1. decrypts each blob with the CURRENT key resolution (dedicated +
 *        TOTP-fallback, ordered by the row's stored encryption_key_id) — i.e.
 *        the same path the live app uses,
 *     2. re-encrypts each under the DEDICATED key (CLIENT_CONNECTIONS_ENCRYPTION_KEY),
 *     3. verifies the NEW blob decrypts back to the SAME plaintext under the
 *        dedicated key ALONE (read-back BEFORE the write),
 *     4. UPDATEs the row + stamps encryption_key_id = 'cc-dedicated-v1',
 *     5. re-reads the row from the DB and decrypts again (read-back AFTER the
 *        write) to confirm the persisted bytes are good.
 *
 * SAFETY (this writes to LIVE client data):
 *   - DRY-RUN by default: prints a count + per-row plan and writes nothing.
 *     Pass `--apply` to mutate.
 *   - FAIL-CLOSED pre-pass: if ANY row fails to decrypt with the current
 *     resolution, the script aborts with ZERO writes — we never partially
 *     migrate when something is already wrong.
 *   - BACKUP-BEFORE-MUTATE: in --apply mode, the original encrypted columns of
 *     every row to be touched are exported to a JSON file BEFORE the first
 *     UPDATE. The blobs are ciphertext (not plaintext) but are still sensitive
 *     — move the file off-box and delete it once the migration is confirmed.
 *   - IDEMPOTENT: a row is "already migrated" only when it is stamped
 *     'cc-dedicated-v1' AND EVERY present column decrypts under the dedicated
 *     key alone, so a re-run is a no-op. A MIXED-state row (stamped dedicated
 *     because a proactive access-token refresh rewrote + restamped only the
 *     access column, while the refresh token is still fallback-encrypted) is
 *     correctly re-migrated so both columns end up under the dedicated key.
 *   - NEVER logs a plaintext token or any key material — only row ids,
 *     providers, key-id transitions, and counts.
 *
 * USAGE (prod recipe):
 *   scp -O -o KexAlgorithms=curve25519-sha256 \
 *     packages/db/reencrypt-client-connections.ts \
 *     <ssh-user>@<server-ip>:.../public_html/packages/db/.tmp-reencrypt-cc.ts
 *   ssh … 'cd .../public_html/packages/db
 *          set -a && . ../../../private_html/.env.production && set +a
 *          pnpm exec tsx .tmp-reencrypt-cc.ts            # dry-run
 *          pnpm exec tsx .tmp-reencrypt-cc.ts --apply    # apply
 *          rm -f .tmp-reencrypt-cc.ts'
 *
 * This script creates its OWN short-lived mysql connection and exits (mirrors
 * migrate.ts) — it does NOT touch the runtime db proxy.
 */

import { writeFileSync } from 'node:fs';

import 'dotenv/config';
import {
  CLIENT_CONNECTIONS_DEDICATED_KEY_ID,
  CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV,
  adminScopedQuery,
  decryptClientConnectionToken,
  encryptClientConnectionToken,
} from '@client/shared';
import { and, eq, isNotNull, or } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import { clientConnections } from './src/schema/client_connections';

const APPLY = process.argv.includes('--apply');
const BACKUP_ARG = process.argv.find((a) => a.startsWith('--backup-file='));

type Plan = {
  id: number;
  provider: string;
  status: 'to-migrate' | 'already-migrated' | 'decrypt-error';
  fromKeyId: string | null;
  hasAccess: boolean;
  hasRefresh: boolean;
  error?: string;
};

/** Decrypt with the live resolution (dedicated + fallback), hinted by the row. */
function decryptCurrent(blob: string, keyId: string | null): string {
  return decryptClientConnectionToken(blob, process.env, keyId);
}

/** Decrypt under the DEDICATED key ALONE — proves the new blob is bound to it. */
function decryptDedicatedOnly(blob: string): string {
  const dedicatedOnly: Record<string, string | undefined> = {
    [CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV]: process.env[CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV],
  };
  return decryptClientConnectionToken(blob, dedicatedOnly, CLIENT_CONNECTIONS_DEDICATED_KEY_ID);
}

/** True iff the blob decrypts under the dedicated key alone (else false). */
function decryptsUnderDedicated(blob: string): boolean {
  try {
    decryptDedicatedOnly(blob);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('reencrypt-cc: DATABASE_URL not set');
    process.exit(2);
  }

  // The dedicated key MUST be set — we cannot re-encrypt under a key that does
  // not exist. (The TOTP fallback alone is the pre-migration steady state.)
  const dedicated = process.env[CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV];
  if (!dedicated || dedicated.trim() === '') {
    console.error(
      `reencrypt-cc: ${CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV} is not set — set the dedicated key + reload BEFORE running this script.`
    );
    process.exit(2);
  }

  console.info(`reencrypt-cc: mode=${APPLY ? 'APPLY' : 'DRY-RUN'}; connecting`);
  const conn = await mysql.createConnection(url);
  const db = drizzle(conn);

  try {
    // Cross-client one-time migration — explicitly an audited bypass of the
    // tenant-scope guard (mirrors listAllClientConnections).
    const rows = await adminScopedQuery('admin.client_connections.reencrypt_scan', async () =>
      db
        .select({
          id: clientConnections.id,
          provider: clientConnections.provider,
          encryptionKeyId: clientConnections.encryptionKeyId,
          encryptedAccessToken: clientConnections.encryptedAccessToken,
          encryptedRefreshToken: clientConnections.encryptedRefreshToken,
        })
        .from(clientConnections)
        .where(
          or(
            isNotNull(clientConnections.encryptedAccessToken),
            isNotNull(clientConnections.encryptedRefreshToken)
          )
        )
    );

    console.info(`reencrypt-cc: ${rows.length} row(s) carry at least one encrypted column`);

    // ---- Phase 1: build the plan + fail-closed decrypt pre-pass -------------
    const plan: Plan[] = [];
    for (const row of rows) {
      const hasAccess = row.encryptedAccessToken != null;
      const hasRefresh = row.encryptedRefreshToken != null;

      try {
        // Integrity gate: every present column MUST decrypt under the LIVE
        // (dual-key) resolution. A column that decrypts under neither configured
        // key is a broken row → fail closed (no writes).
        if (hasAccess) decryptCurrent(row.encryptedAccessToken as string, row.encryptionKeyId);
        if (hasRefresh) decryptCurrent(row.encryptedRefreshToken as string, row.encryptionKeyId);

        // "Already migrated" = stamped dedicated AND EVERY present column also
        // decrypts under the dedicated key ALONE. A row stamped 'cc-dedicated-v1'
        // whose refresh token is still fallback-encrypted (a MIXED state the
        // proactive access-token refresh produces — it rewrites only the access
        // column + stamps the id) is NOT fully migrated → re-migrate it so both
        // columns end up under the dedicated key.
        let fullyDedicated = row.encryptionKeyId === CLIENT_CONNECTIONS_DEDICATED_KEY_ID;
        if (fullyDedicated && hasAccess) {
          fullyDedicated = decryptsUnderDedicated(row.encryptedAccessToken as string);
        }
        if (fullyDedicated && hasRefresh) {
          fullyDedicated = decryptsUnderDedicated(row.encryptedRefreshToken as string);
        }

        plan.push({
          id: row.id,
          provider: row.provider,
          status: fullyDedicated ? 'already-migrated' : 'to-migrate',
          fromKeyId: row.encryptionKeyId,
          hasAccess,
          hasRefresh,
        });
      } catch (err) {
        plan.push({
          id: row.id,
          provider: row.provider,
          status: 'decrypt-error',
          fromKeyId: row.encryptionKeyId,
          hasAccess,
          hasRefresh,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const toMigrate = plan.filter((p) => p.status === 'to-migrate');
    const already = plan.filter((p) => p.status === 'already-migrated');
    const errors = plan.filter((p) => p.status === 'decrypt-error');

    console.info('reencrypt-cc: PLAN');
    for (const p of plan) {
      console.info(
        `  - id=${p.id} provider=${p.provider} status=${p.status} fromKeyId=${p.fromKeyId ?? '(null)'} access=${p.hasAccess} refresh=${p.hasRefresh}${p.error ? ` error="${p.error}"` : ''}`
      );
    }
    console.info(
      `reencrypt-cc: summary — to-migrate=${toMigrate.length} already-migrated=${already.length} decrypt-error=${errors.length}`
    );

    // Fail-closed: never proceed past a decrypt error.
    if (errors.length > 0) {
      console.error(
        `reencrypt-cc: ABORT — ${errors.length} row(s) failed to decrypt with the current resolution. Investigate before applying; NO writes performed.`
      );
      process.exit(1);
    }

    if (!APPLY) {
      console.info('reencrypt-cc: DRY-RUN complete — no writes. Re-run with --apply to migrate.');
      return;
    }

    if (toMigrate.length === 0) {
      console.info('reencrypt-cc: nothing to migrate (all rows already dedicated). No-op.');
      return;
    }

    // ---- Backup-before-mutate (original ciphertext columns) -----------------
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = BACKUP_ARG
      ? BACKUP_ARG.split('=').slice(1).join('=')
      : `cc-reencrypt-backup-${stamp}.json`;
    const backup = rows
      .filter((r) => toMigrate.some((p) => p.id === r.id))
      .map((r) => ({
        id: r.id,
        provider: r.provider,
        encryption_key_id: r.encryptionKeyId,
        encrypted_access_token: r.encryptedAccessToken,
        encrypted_refresh_token: r.encryptedRefreshToken,
      }));
    writeFileSync(backupPath, JSON.stringify({ takenAt: stamp, rows: backup }, null, 2), 'utf8');
    console.info(
      `reencrypt-cc: wrote ciphertext backup of ${backup.length} row(s) to ${backupPath} (move off-box + delete after confirming).`
    );

    // ---- Phase 2: re-encrypt + read-back-verify + UPDATE --------------------
    let migrated = 0;
    for (const p of toMigrate) {
      const row = rows.find((r) => r.id === p.id);
      if (!row) continue;

      const newAccess =
        row.encryptedAccessToken != null
          ? encryptClientConnectionToken(
              decryptCurrent(row.encryptedAccessToken, row.encryptionKeyId)
            )
          : null;
      const newRefresh =
        row.encryptedRefreshToken != null
          ? encryptClientConnectionToken(
              decryptCurrent(row.encryptedRefreshToken, row.encryptionKeyId)
            )
          : null;

      // Read-back BEFORE the write: the new blob must decrypt (dedicated-only)
      // back to the original plaintext. Compare ciphertext-free by re-deriving.
      if (newAccess) {
        const original = decryptCurrent(row.encryptedAccessToken as string, row.encryptionKeyId);
        if (decryptDedicatedOnly(newAccess.encryptedBlob) !== original) {
          throw new Error(`id=${row.id}: access-token read-back BEFORE write mismatch`);
        }
        if (newAccess.encryptionKeyId !== CLIENT_CONNECTIONS_DEDICATED_KEY_ID) {
          throw new Error(`id=${row.id}: re-encrypt did not stamp the dedicated key id`);
        }
      }
      if (newRefresh) {
        const original = decryptCurrent(row.encryptedRefreshToken as string, row.encryptionKeyId);
        if (decryptDedicatedOnly(newRefresh.encryptedBlob) !== original) {
          throw new Error(`id=${row.id}: refresh-token read-back BEFORE write mismatch`);
        }
      }

      await adminScopedQuery('admin.client_connections.reencrypt_update', async () =>
        db
          .update(clientConnections)
          .set({
            encryptedAccessToken: newAccess ? newAccess.encryptedBlob : null,
            encryptedRefreshToken: newRefresh ? newRefresh.encryptedBlob : null,
            encryptionKeyId: CLIENT_CONNECTIONS_DEDICATED_KEY_ID,
          })
          .where(eq(clientConnections.id, row.id))
      );

      // Read-back AFTER the write: re-read the persisted row + decrypt again.
      const [persisted] = await adminScopedQuery(
        'admin.client_connections.reencrypt_verify',
        async () =>
          db
            .select({
              encryptionKeyId: clientConnections.encryptionKeyId,
              encryptedAccessToken: clientConnections.encryptedAccessToken,
              encryptedRefreshToken: clientConnections.encryptedRefreshToken,
            })
            .from(clientConnections)
            .where(
              and(
                eq(clientConnections.id, row.id),
                eq(clientConnections.encryptionKeyId, CLIENT_CONNECTIONS_DEDICATED_KEY_ID)
              )
            )
            .limit(1)
      );

      if (!persisted)
        throw new Error(`id=${row.id}: row not found / key id not stamped after UPDATE`);
      if (persisted.encryptedAccessToken != null)
        decryptDedicatedOnly(persisted.encryptedAccessToken);
      if (persisted.encryptedRefreshToken != null)
        decryptDedicatedOnly(persisted.encryptedRefreshToken);

      migrated += 1;
      console.info(
        `reencrypt-cc: migrated id=${row.id} provider=${row.provider} → ${CLIENT_CONNECTIONS_DEDICATED_KEY_ID} (verified)`
      );
    }

    console.info(
      `reencrypt-cc: APPLY complete — migrated+verified ${migrated}/${toMigrate.length} row(s). Backup: ${backupPath}`
    );
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('reencrypt-cc: FAILED', err);
  process.exit(1);
});
