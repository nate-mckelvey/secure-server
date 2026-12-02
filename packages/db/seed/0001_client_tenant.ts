/**
 * packages/db/seed/0001_client_tenant.ts
 *
 * The single tenant `clients` row — the root that `client_connections`
 * (integration credentials) attach to. Client name + contact come from
 * `client.config.json`; this module is client-agnostic. Idempotent on the
 * client name.
 */

import { sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/mysql2';

import { loadClientConfig } from './_client-config';

export async function seedClientTenant(
  db: ReturnType<typeof drizzle>
): Promise<{ table: string; attempted: number }> {
  const cfg = loadClientConfig();
  const existing = (await db.execute(
    sql`SELECT id FROM clients WHERE name = ${cfg.client.name} LIMIT 1`
  )) as unknown as [Array<{ id: number }>, unknown];
  if (existing[0]?.[0]?.id) {
    return { table: 'clients', attempted: 0 };
  }
  await db.execute(sql`
    INSERT INTO clients (name, primary_contact_email, status, created_at, updated_at)
    VALUES (${cfg.client.name}, ${cfg.client.primaryContactEmail}, 'active', NOW(3), NOW(3))
  `);
  return { table: 'clients', attempted: 1 };
}
