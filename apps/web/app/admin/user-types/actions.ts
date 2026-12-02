/**
 * apps/web/app/admin/user-types/actions.ts
 *
 * Server Actions for the admin-manageable user-type registry (see
 * packages/db/src/schema/user_types.ts for the model). Each action is
 * founder-gated (`requireFounder`), validates inputs, writes the DB row +
 * an `admin.user_type.*` audit_log entry, and revalidates the list page.
 *
 * Actions:
 *   - createUserTypeAction      → new type (key, label, description, agent id)
 *   - updateUserTypeAction      → label / description / devjock agent id
 *                                  (the type KEY is immutable — provisioned
 *                                  agent names embed it)
 *   - setUserTypeActiveAction   → activate / deactivate. Deactivating keeps
 *                                  users + history; their /chat falls back to
 *                                  the portal-default orchestrator.
 *
 * Audit log shape (target_type='user_type', target_id=userTypeId):
 *   - admin.user_type.created     payload: {typeKey, label, devjockAgentId}
 *   - admin.user_type.updated     payload: {typeKey, changes}
 *   - admin.user_type.activated / .deactivated  payload: {typeKey}
 */

'use server';

import { revalidatePath } from 'next/cache';
import * as Sentry from '@sentry/nextjs';

import { requireFounder } from '@/lib/auth-helpers';
import { auditLog } from '@/lib/audit-log';
import { logger, adminScopedQuery } from '@client/shared';
import { db, userTypes, eq } from '@client/db';

import {
  UserTypeNotFoundError,
  InvalidTypeKeyError,
  InvalidLabelError,
  InvalidAgentIdError,
  type SerializedActionResult,
} from './_lib/action-types';
import { makeActionErrorMapper, RAW_INTERNAL_ERROR } from '@/lib/action-errors';

const REVALIDATE_LIST = '/admin/user-types';
const TYPE_KEY_RE = /^[a-z][a-z0-9_-]{1,63}$/;

// ---------------------------------------------------------------------------
// Input coercion
// ---------------------------------------------------------------------------

function coerceTypeKey(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new InvalidTypeKeyError('empty');
  }
  const key = raw.trim().toLowerCase();
  if (!TYPE_KEY_RE.test(key)) throw new InvalidTypeKeyError('bad_format');
  return key;
}

function coerceLabel(raw: unknown): string {
  if (typeof raw !== 'string') throw new InvalidLabelError('empty');
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new InvalidLabelError('empty');
  if (trimmed.length > 100) throw new InvalidLabelError('too_long');
  return trimmed;
}

function coerceDescription(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return trimmed.slice(0, 500);
}

/** Empty string → null (portal-default orchestrator). */
function coerceAgentId(raw: unknown): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string' && raw.trim().length === 0) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new InvalidAgentIdError(raw);
  }
  return n;
}

function coerceUserTypeId(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) {
    throw new UserTypeNotFoundError(0);
  }
  return n;
}

const toActionError = makeActionErrorMapper(
  [UserTypeNotFoundError, InvalidTypeKeyError, InvalidLabelError, InvalidAgentIdError],
  RAW_INTERNAL_ERROR
);

// ---------------------------------------------------------------------------
// Action 1 — createUserTypeAction
// ---------------------------------------------------------------------------

export async function createUserTypeAction(formData: FormData): Promise<SerializedActionResult> {
  try {
    const founder = await requireFounder('/admin/user-types');
    const typeKey = coerceTypeKey(formData.get('typeKey'));
    const label = coerceLabel(formData.get('label'));
    const description = coerceDescription(formData.get('description'));
    const devjockAgentId = coerceAgentId(formData.get('devjockAgentId'));

    const existing = await adminScopedQuery('admin.user_type.create.check_dup', async () =>
      db.select({ id: userTypes.id }).from(userTypes).where(eq(userTypes.typeKey, typeKey)).limit(1)
    );
    if (existing[0]) throw new InvalidTypeKeyError('duplicate');

    await adminScopedQuery('admin.user_type.create.insert', async () =>
      db.insert(userTypes).values({ typeKey, label, description, devjockAgentId })
    );
    const inserted = await adminScopedQuery('admin.user_type.create.read_back', async () =>
      db.select({ id: userTypes.id }).from(userTypes).where(eq(userTypes.typeKey, typeKey)).limit(1)
    );
    const userTypeId = inserted[0]!.id;

    await auditLog({
      actionType: 'admin.user_type.created',
      actorUserId: founder.id,
      targetType: 'user_type',
      targetId: userTypeId,
      payload: { typeKey, label, devjockAgentId },
      auditReason: `Admin (${founder.email}) created user_type "${typeKey}" (${userTypeId})`,
    });
    logger.info('admin.user_type.created.ok', {
      userTypeId,
      typeKey,
      actorUserId: founder.id,
      devjockAgentId,
    });

    revalidatePath(REVALIDATE_LIST);
    return { ok: true, kind: 'created', userTypeId, typeKey };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.user_type.created' } });
    return toActionError(err);
  }
}

// ---------------------------------------------------------------------------
// Action 2 — updateUserTypeAction (label / description / agent id; key immutable)
// ---------------------------------------------------------------------------

export async function updateUserTypeAction(formData: FormData): Promise<SerializedActionResult> {
  try {
    const founder = await requireFounder('/admin/user-types');
    const userTypeId = coerceUserTypeId(formData.get('userTypeId'));
    const label = coerceLabel(formData.get('label'));
    const description = coerceDescription(formData.get('description'));
    const devjockAgentId = coerceAgentId(formData.get('devjockAgentId'));

    const rows = await adminScopedQuery('admin.user_type.update.load', async () =>
      db.select().from(userTypes).where(eq(userTypes.id, userTypeId)).limit(1)
    );
    const row = rows[0];
    if (!row) throw new UserTypeNotFoundError(userTypeId);

    await adminScopedQuery('admin.user_type.update.write', async () =>
      db
        .update(userTypes)
        .set({ label, description, devjockAgentId, updatedAt: new Date() })
        .where(eq(userTypes.id, userTypeId))
    );

    const changes = {
      label: row.label === label ? undefined : { from: row.label, to: label },
      description:
        row.description === description ? undefined : { from: row.description, to: description },
      devjockAgentId:
        row.devjockAgentId === devjockAgentId
          ? undefined
          : { from: row.devjockAgentId, to: devjockAgentId },
    };
    await auditLog({
      actionType: 'admin.user_type.updated',
      actorUserId: founder.id,
      targetType: 'user_type',
      targetId: userTypeId,
      payload: { typeKey: row.typeKey, changes },
      auditReason: `Admin (${founder.email}) updated user_type "${row.typeKey}" (${userTypeId})`,
    });
    logger.info('admin.user_type.updated.ok', {
      userTypeId,
      typeKey: row.typeKey,
      actorUserId: founder.id,
      devjockAgentId,
    });

    revalidatePath(REVALIDATE_LIST);
    return { ok: true, kind: 'updated', userTypeId, typeKey: row.typeKey };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.user_type.updated' } });
    return toActionError(err);
  }
}

// ---------------------------------------------------------------------------
// Action 3 — setUserTypeActiveAction
// ---------------------------------------------------------------------------

export async function setUserTypeActiveAction(formData: FormData): Promise<SerializedActionResult> {
  try {
    const founder = await requireFounder('/admin/user-types');
    const userTypeId = coerceUserTypeId(formData.get('userTypeId'));
    const active = formData.get('active') === '1';

    const rows = await adminScopedQuery('admin.user_type.set_active.load', async () =>
      db.select().from(userTypes).where(eq(userTypes.id, userTypeId)).limit(1)
    );
    const row = rows[0];
    if (!row) throw new UserTypeNotFoundError(userTypeId);

    await adminScopedQuery('admin.user_type.set_active.write', async () =>
      db
        .update(userTypes)
        .set({ active, updatedAt: new Date() })
        .where(eq(userTypes.id, userTypeId))
    );

    const kind = active ? ('activated' as const) : ('deactivated' as const);
    await auditLog({
      actionType: `admin.user_type.${kind}`,
      actorUserId: founder.id,
      targetType: 'user_type',
      targetId: userTypeId,
      payload: { typeKey: row.typeKey },
      auditReason: `Admin (${founder.email}) ${kind} user_type "${row.typeKey}" (${userTypeId})`,
    });
    logger.info(`admin.user_type.${kind}.ok`, {
      userTypeId,
      typeKey: row.typeKey,
      actorUserId: founder.id,
    });

    revalidatePath(REVALIDATE_LIST);
    return { ok: true, kind, userTypeId, typeKey: row.typeKey };
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'admin.user_type.set_active' } });
    return toActionError(err);
  }
}
