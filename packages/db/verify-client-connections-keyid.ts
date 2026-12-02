/**
 * packages/db/verify-client-connections-keyid.ts
 *
 * S294 — READ-ONLY integrity check for the client_connections token vault.
 *
 * WHAT IT DOES
 *   Confirms every row that holds at least one non-null encrypted column is
 *   stamped a LEGITIMATE encryption_key_id for the CURRENT key configuration:
 *     - steady state: the current dedicated id ('cc-dedicated-v1') ONLY, or
 *     - a rotation window (CLIENT_CONNECTIONS_ENCRYPTION_KEY_SECONDARY set):
 *       the dedicated id OR the secondary id.
 *   Any other stamp (the pre-S292 legacy 'default' borrow id, a null, or a
 *   stray future id) is a VIOLATION — such a row can no longer be decrypted by
 *   the post-S294 path (the cross-domain 2FA-key borrow is gone), so it would
 *   need restore-from-backup.
 *
 * SAFETY
 *   - PURE READ. Issues a single grouped SELECT; performs NO writes ever.
 *   - Reusable: run it before AND after the S294 deploy, and any time during a
 *     future dedicated-key rotation, to prove the vault is consistent.
 *   - NEVER logs a token or key material — only the encryption_key_id
 *     distribution + counts.
 *
 * EXIT CODES: 0 = clean, 1 = at least one violation, 2 = misconfig (no DB URL /
 * no dedicated key).
 *
 * USAGE (prod recipe):
 *   scp -O -o KexAlgorithms=curve25519-sha256 \
 *     packages/db/verify-client-connections-keyid.ts \
 *     <ssh-user>@<server-ip>:.../public_html/packages/db/.tmp-verify-cc.ts
 *   ssh … 'cd .../public_html/packages/db
 *          set -a && . ../../../private_html/.env.production && set +a
 *          source ~/.nvm/nvm.sh
 *          pnpm exec tsx .tmp-verify-cc.ts
 *          rm -f .tmp-verify-cc.ts'
 *
 * Creates its OWN short-lived mysql connection and exits (mirrors migrate.ts).
 */

import 'dotenv/config';
import {
  CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV,
  acceptableClientConnectionKeyIds,
  adminScopedQuery,
  isAcceptableClientConnectionKeyId,
} from '@client/shared';
import { isNotNull, or, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';

import { clientConnections } from './src/schema/client_connections';

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('verify-cc: DATABASE_URL not set');
    process.exit(2);
  }
  const dedicated = process.env[CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV];
  if (!dedicated || dedicated.trim() === '') {
    console.error(
      `verify-cc: ${CLIENT_CONNECTIONS_ENCRYPTION_KEY_ENV} is not set — the dedicated key is mandatory.`
    );
    process.exit(2);
  }

  const acceptable = acceptableClientConnectionKeyIds(process.env);
  console.info(`verify-cc: acceptable encryption_key_id(s): ${acceptable.join(', ')}`);

  const conn = await mysql.createConnection(url);
  const db = drizzle(conn);

  try {
    // Cross-client read — explicitly an audited bypass of the tenant-scope guard
    // (mirrors the re-encrypt scan). Grouped distribution over rows that hold at
    // least one encrypted column. COALESCE so a NULL key_id surfaces as a value.
    const rows = await adminScopedQuery('admin.client_connections.verify_keyid_scan', async () =>
      db
        .select({
          keyId: sql<string>`COALESCE(${clientConnections.encryptionKeyId}, '(null)')`,
          count: sql<number>`COUNT(*)`,
        })
        .from(clientConnections)
        .where(
          or(
            isNotNull(clientConnections.encryptedAccessToken),
            isNotNull(clientConnections.encryptedRefreshToken)
          )
        )
        .groupBy(sql`COALESCE(${clientConnections.encryptionKeyId}, '(null)')`)
    );

    const total = rows.reduce((n, r) => n + Number(r.count), 0);
    console.info(`verify-cc: ${total} encrypted row(s) across ${rows.length} key-id group(s)`);

    const violations: string[] = [];
    for (const r of rows) {
      const realId = r.keyId === '(null)' ? null : r.keyId;
      const ok = isAcceptableClientConnectionKeyId(realId, process.env);
      console.info(`  - encryption_key_id=${r.keyId} count=${r.count} ${ok ? 'OK' : 'VIOLATION'}`);
      if (!ok) violations.push(`${r.keyId} (${r.count} row(s))`);
    }

    if (violations.length > 0) {
      console.error(
        `verify-cc: FAIL — ${violations.length} non-conforming key-id group(s): ${violations.join('; ')}. ` +
          `These rows cannot be decrypted by the post-S294 path; restore from backup or re-run the re-encrypt pass.`
      );
      process.exit(1);
    }

    console.info('verify-cc: PASS — every encrypted row carries an acceptable encryption_key_id.');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error('verify-cc: FAILED', err);
  process.exit(1);
});
