/**
 * packages/db/seed/0000_initial_users.ts
 *
 * Initial portal users, read from `client.config.json` (`users[]`) — this
 * module is client-agnostic; edit the config, not this file. Idempotent
 * (INSERT ... ON DUPLICATE KEY UPDATE keyed on the UNIQUE email) so
 * re-running on every deploy is safe and never clobbers later profile edits
 * (only the role is re-asserted).
 *
 * NO passwords here — bootstrap sign-in paths:
 *   - Google-account users sign in with Google OAuth (the adapter links to
 *     the row by email).
 *   - Everyone else gets a password set by a founder via /admin/users →
 *     "Set password" (CREDENTIALS_LOGIN_ENABLED=1), then signs in with
 *     email + password. For the very first founder before any OAuth client
 *     exists, use scripts/ops/bootstrap-founder (bcrypt user_credentials row).
 */

import { sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/mysql2';

import { loadClientConfig } from './_client-config';

export async function seedInitialUsers(
  db: ReturnType<typeof drizzle>
): Promise<{ table: string; attempted: number }> {
  const users = loadClientConfig().users;
  for (const u of users) {
    await db.execute(sql`
      INSERT INTO users (email, name, role, created_at, updated_at)
      VALUES (${u.email}, ${u.name}, ${u.role}, NOW(3), NOW(3))
      ON DUPLICATE KEY UPDATE
        role = VALUES(role),
        updated_at = NOW(3)
    `);
  }
  return { table: 'users', attempted: users.length };
}
