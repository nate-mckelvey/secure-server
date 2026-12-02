/**
 * packages/db/seed/0002_departments.ts
 *
 * The departments the access model scopes workflows by
 * (apps/web/lib/access-model.ts DEPARTMENT). A department is a user type:
 * a member sees only the workflows tagged with their type's key. Rename,
 * add or remove departments here AND in DEPARTMENT, in the same change.
 *
 * Insert-only: a department an admin has since relabelled, described,
 * deactivated, or bound to an orchestrator is left exactly as it is. No
 * orchestrator is bound — members have no chat today, and a typed user whose
 * type has no agent is refused by chat routing rather than given the
 * portal default.
 */

import { sql } from 'drizzle-orm';
import type { drizzle } from 'drizzle-orm/mysql2';

const DEPARTMENTS: ReadonlyArray<{ typeKey: string; label: string; description: string }> = [
  {
    typeKey: 'operations',
    label: 'Operations',
    description: 'Operations staff. Sees the workflows tagged for Operations.',
  },
  {
    typeKey: 'accounting',
    label: 'Accounting',
    description: 'Accounting staff. Sees the workflows tagged for Accounting.',
  },
  {
    typeKey: 'sales',
    label: 'Sales',
    description: 'Sales staff. Sees the workflows tagged for Sales.',
  },
  {
    typeKey: 'compliance',
    label: 'Compliance',
    description: 'Compliance staff. Sees the workflows tagged for Compliance.',
  },
];

export async function seedDepartments(
  db: ReturnType<typeof drizzle>
): Promise<{ table: string; attempted: number }> {
  for (const d of DEPARTMENTS) {
    await db.execute(sql`
      INSERT INTO user_types (type_key, label, description, devjock_agent_id, active, created_at, updated_at)
      VALUES (${d.typeKey}, ${d.label}, ${d.description}, NULL, TRUE, NOW(3), NOW(3))
      ON DUPLICATE KEY UPDATE type_key = type_key
    `);
  }
  return { table: 'user_types', attempted: DEPARTMENTS.length };
}
