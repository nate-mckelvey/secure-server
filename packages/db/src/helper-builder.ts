/**
 * packages/db/src/helper-builder.ts
 *
 * S102 — Schema-adjacent helper-builder factory SKELETON.
 * S103 — IMPLEMENTED with the user_trusted_devices first consumer locking
 *        in the canonical surface area.
 *
 * Canonical surface (Q7 sign-off — DO NOT extend beyond what user_trusted_devices
 * needs at S103):
 *   - insertOne({ values })
 *   - findByPK(pk)
 *   - listByOwnerActive(ownerId)
 *   - countByOwnerActive(ownerId)
 *   - softDeleteByPK({ pk, ownerId, disabledAt })       (user-scope check)
 *   - hardDeleteAllByOwner(ownerId)
 *   - touchLastUsedAt({ pk, usedAt })                    (PK-keyed)
 *
 * NOT in the factory at S103 (codified — DO NOT generalise prematurely):
 *   - Custom-key lookups (e.g. findActiveTrustedDeviceByTokenHash).
 *     trusted-device's tokenHash-keyed lookup + tokenHash-keyed touch are
 *     INLINE in packages/db/src/user-trusted-devices.ts; they're bespoke
 *     enough that adding a generic custom-key surface to the factory would
 *     bloat it without adding value.
 *   - Atomic redeem helpers (recovery codes, account-security tokens, email-
 *     unsubscribe tokens) — divergent UPDATE-then-SELECT shape; stays inline.
 *   - Counter ratchets (webauthn bumpCounter) — strictly-less-than-new
 *     predicate is bespoke; stays inline.
 *   - Per-effect cleanup helpers (deleteOldUsed...) — divergent WHERE
 *     conditions; stays inline.
 *
 * Carry-OUT-S102 migration playbook (deferred to S104+):
 *   1. Migrate user-2fa-secrets.ts onto the factory (4 functions; simplest;
 *      single-active invariant via existing UNIQUE; PK-keyed).
 *   2. Migrate user-2fa-webauthn-credentials.ts onto the factory (S102; 7
 *      functions; keeps custom bumpCounter + findByCredentialId inline).
 *   3. Migrate email-unsubscribe-tokens.ts + account-security-tokens.ts onto
 *      the factory (atomic redeem helpers stay inline; the rest go through).
 *
 * Adoption is opt-in per helper; nothing forces migration. Existing helpers
 * continue to inline their Drizzle calls + adminScopedQuery wrappers until
 * the carry-OUT-S102 migration session.
 *
 * Driver-shape defensive coercion (S102 codification):
 *   The factory's insertOne / softDeleteByPK / hardDeleteAllByOwner /
 *   touchLastUsedAt all defensively coerce the mysql2 driver result shape
 *   to extract insertId / affectedRows. Mock-friendly: tests can pass
 *   `[{ insertId: 42 }]` or `[{ affectedRows: 1 }]` to exercise the parser.
 */

import { adminScopedQuery } from '@client/shared';
import { type AnyMySqlColumn, type MySqlTable } from 'drizzle-orm/mysql-core';
import { and, count, eq, isNull } from 'drizzle-orm';

import { db } from './index';

export const HELPER_BUILDER_VERSION = 1 as const;

// ---------------------------------------------------------------------------
// Public option / result types
// ---------------------------------------------------------------------------

export interface BuildCrudHelpersOptions<TTable extends MySqlTable> {
  /** Reason-string prefix for adminScopedQuery telemetry. e.g. 'trusted_device'. */
  reasonPrefix: string;
  /** The Drizzle table descriptor. */
  table: TTable;
  /** Primary-key column reference (typically t.id) for WHERE clauses. */
  primaryKeyColumn: AnyMySqlColumn;
  /** Soft-delete column reference (typically t.disabledAt) for WHERE clauses. */
  softDeleteColumn: AnyMySqlColumn;
  /** JS property name of the soft-delete column for .set() updates (e.g. 'disabledAt'). */
  softDeleteJsKey: string;
  /** Tenant column reference (typically t.userId) for WHERE clauses. */
  tenantColumn: AnyMySqlColumn;
  /** Optional touch-timestamp column reference (typically t.lastUsedAt). */
  touchTimestampColumn?: AnyMySqlColumn;
  /** JS property name of the touch column for .set() updates (e.g. 'lastUsedAt'). */
  touchTimestampJsKey?: string;
}

export type InsertOneResult =
  | { ok: true; id: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export type SoftDeleteByPKResult =
  | { ok: true; disabledRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export type HardDeleteAllByOwnerResult =
  | { ok: true; deletedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export type TouchLastUsedAtResult =
  | { ok: true; touchedRows: number }
  | { ok: false; kind: 'persist_failed'; error: unknown };

export interface CrudHelpers<TRow> {
  insertOne(values: Record<string, unknown>): Promise<InsertOneResult>;
  findByPK(pk: number): Promise<TRow | null>;
  listByOwnerActive(ownerId: number): Promise<TRow[]>;
  countByOwnerActive(ownerId: number): Promise<number>;
  softDeleteByPK(opts: {
    pk: number;
    ownerId: number;
    disabledAt: Date;
  }): Promise<SoftDeleteByPKResult>;
  hardDeleteAllByOwner(ownerId: number): Promise<HardDeleteAllByOwnerResult>;
  touchLastUsedAt(opts: { pk: number; usedAt: Date }): Promise<TouchLastUsedAtResult>;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function buildCrudHelpers<TTable extends MySqlTable, TRow>(
  opts: BuildCrudHelpersOptions<TTable>
): CrudHelpers<TRow> {
  const {
    reasonPrefix,
    table,
    primaryKeyColumn,
    softDeleteColumn,
    softDeleteJsKey,
    tenantColumn,
    touchTimestampColumn,
    touchTimestampJsKey,
  } = opts;

  return {
    async insertOne(values: Record<string, unknown>): Promise<InsertOneResult> {
      let result: unknown;
      try {
        result = await adminScopedQuery(`${reasonPrefix}.insert`, async () =>
          (db.insert(table) as { values: (v: Record<string, unknown>) => Promise<unknown> }).values(
            values
          )
        );
      } catch (error) {
        return { ok: false, kind: 'persist_failed', error };
      }
      const id = extractInsertId(result);
      if (id === null) {
        return {
          ok: false,
          kind: 'persist_failed',
          error: new Error(`${reasonPrefix}.insert_returned_no_id`),
        };
      }
      return { ok: true, id };
    },

    async findByPK(pk: number): Promise<TRow | null> {
      const rows = (await adminScopedQuery(`${reasonPrefix}.find_by_pk`, async () =>
        db.select().from(table).where(eq(primaryKeyColumn, pk)).limit(1)
      )) as TRow[];
      return rows[0] ?? null;
    },

    async listByOwnerActive(ownerId: number): Promise<TRow[]> {
      const rows = (await adminScopedQuery(`${reasonPrefix}.list_by_owner_active`, async () =>
        db
          .select()
          .from(table)
          .where(and(eq(tenantColumn, ownerId), isNull(softDeleteColumn)))
      )) as TRow[];
      return rows;
    },

    async countByOwnerActive(ownerId: number): Promise<number> {
      const rows = (await adminScopedQuery(`${reasonPrefix}.count_by_owner_active`, async () =>
        db
          .select({ n: count() })
          .from(table)
          .where(and(eq(tenantColumn, ownerId), isNull(softDeleteColumn)))
      )) as Array<{ n: number }>;
      const head = rows[0];
      if (!head || typeof head.n !== 'number') return 0;
      return head.n;
    },

    async softDeleteByPK(o: {
      pk: number;
      ownerId: number;
      disabledAt: Date;
    }): Promise<SoftDeleteByPKResult> {
      let result: unknown;
      try {
        result = await adminScopedQuery(`${reasonPrefix}.soft_delete_by_pk`, async () =>
          (
            db.update(table) as {
              set: (v: Record<string, unknown>) => {
                where: (cond: unknown) => Promise<unknown>;
              };
            }
          )
            .set({ [softDeleteJsKey]: o.disabledAt })
            .where(
              and(eq(primaryKeyColumn, o.pk), eq(tenantColumn, o.ownerId), isNull(softDeleteColumn))
            )
        );
      } catch (error) {
        return { ok: false, kind: 'persist_failed', error };
      }
      return { ok: true, disabledRows: extractAffectedRows(result) };
    },

    async hardDeleteAllByOwner(ownerId: number): Promise<HardDeleteAllByOwnerResult> {
      let result: unknown;
      try {
        result = await adminScopedQuery(`${reasonPrefix}.hard_delete_all_by_owner`, async () =>
          db.delete(table).where(eq(tenantColumn, ownerId))
        );
      } catch (error) {
        return { ok: false, kind: 'persist_failed', error };
      }
      return { ok: true, deletedRows: extractAffectedRows(result) };
    },

    async touchLastUsedAt(o: { pk: number; usedAt: Date }): Promise<TouchLastUsedAtResult> {
      if (!touchTimestampColumn || !touchTimestampJsKey) {
        return {
          ok: false,
          kind: 'persist_failed',
          error: new Error(
            `${reasonPrefix}.touch_last_used_at_not_configured: pass touchTimestampColumn + touchTimestampJsKey to buildCrudHelpers to enable`
          ),
        };
      }
      let result: unknown;
      try {
        result = await adminScopedQuery(`${reasonPrefix}.touch_last_used_at`, async () =>
          (
            db.update(table) as {
              set: (v: Record<string, unknown>) => {
                where: (cond: unknown) => Promise<unknown>;
              };
            }
          )
            .set({ [touchTimestampJsKey]: o.usedAt })
            .where(eq(primaryKeyColumn, o.pk))
        );
      } catch (error) {
        return { ok: false, kind: 'persist_failed', error };
      }
      return { ok: true, touchedRows: extractAffectedRows(result) };
    },
  };
}

// ---------------------------------------------------------------------------
// Internals — driver-shape defensive coercion (S102 codification)
// ---------------------------------------------------------------------------

function extractInsertId(result: unknown): number | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const head = result[0];
  if (!head || typeof head !== 'object' || !('insertId' in head)) return null;
  const id = (head as { insertId?: number }).insertId;
  return typeof id === 'number' && id > 0 ? id : null;
}

function extractAffectedRows(result: unknown): number {
  if (!Array.isArray(result) || result.length === 0) return 0;
  const head = result[0];
  if (!head || typeof head !== 'object' || !('affectedRows' in head)) return 0;
  const n = (head as { affectedRows?: number }).affectedRows;
  return typeof n === 'number' && n >= 0 ? n : 0;
}
