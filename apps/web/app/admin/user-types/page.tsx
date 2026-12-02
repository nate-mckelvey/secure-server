/**
 * apps/web/app/admin/user-types/page.tsx
 *
 * /admin/user-types — founder-gated registry of business user types
 * (Admin, Accounting, Operations, ...). Each type optionally carries its
 * own DevJock orchestrator agent id: members of the type get THAT agent in
 * /chat (its prompt stack + attached tools are the access boundary).
 *
 * A type with NO agent id does NOT fall back to the portal default — its
 * members' chat turns are refused. The portal default carries every
 * registered tool, so falling back would hand MORE access to precisely the
 * users an admin was scoping down. Unassigned types are flagged below.
 *
 * While AI is off (AI_PROVIDER=none) nobody can chat, so the agent fields
 * read "AI inactive" and the unassigned warning is suppressed; agent ids can
 * still be staged for the day AI is switched on.
 *
 * Provisioning a type's orchestrator:
 *   DEVJOCK_BEARER_TOKEN=… node scripts/devjock/provision-orchestrator.mjs --type <key>
 * then paste the printed agent id into the type's form here.
 */

import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Container,
  Heading,
  Stack,
  Text,
} from '@client/ui';

import { asc, db, sql, userTypes, users } from '@client/db';
import { adminScopedQuery, isAiEnabled } from '@client/shared';
import { requireFounder } from '@/lib/auth-helpers';

import { createUserTypeAction, updateUserTypeAction, setUserTypeActiveAction } from './actions';

export const dynamic = 'force-dynamic';

export default async function AdminUserTypesPage() {
  await requireFounder('/admin/user-types');
  const aiOn = isAiEnabled();

  const typeRows = await adminScopedQuery('admin.user_types.list', async () =>
    db.select().from(userTypes).orderBy(asc(userTypes.typeKey)).limit(200)
  );
  // Member counts per type (soft-deleted users excluded).
  const countRows = await adminScopedQuery('admin.user_types.member_counts', async () =>
    db
      .select({ userTypeId: users.userTypeId, n: sql<number>`count(*)` })
      .from(users)
      .where(sql`${users.deletedAt} IS NULL AND ${users.userTypeId} IS NOT NULL`)
      .groupBy(users.userTypeId)
  );
  const memberCount = new Map<number, number>(
    countRows.filter((r) => r.userTypeId !== null).map((r) => [r.userTypeId!, Number(r.n)])
  );

  const activeCount = typeRows.filter((t) => t.active).length;
  const routedCount = typeRows.filter((t) => t.active && t.devjockAgentId !== null).length;

  return (
    <div className="bg-muted/30 py-8">
      <Container className="max-w-6xl">
        <Stack gap={8}>
          <header>
            <Heading level={1} size={1}>
              User types
            </Heading>
            <Text variant="muted">
              Business roles for portal users (Admin, Accounting, Operations, …). Each type can
              route its members&apos; chat to its own orchestrator agent — the agent&apos;s prompt
              stack and tool set are what limit that type&apos;s access. Admin-section access is
              separate and stays governed by the founder role on each user.
            </Text>
          </header>

          {/* KPIs */}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
            <Kpi label="Types" value={String(typeRows.length)} />
            <Kpi label="Active" value={String(activeCount)} />
            <Kpi label="With own orchestrator" value={aiOn ? String(routedCount) : 'AI inactive'} />
          </div>

          {/* Registry */}
          <Card>
            <CardHeader>
              <CardTitle>Registry</CardTitle>
            </CardHeader>
            <CardContent>
              {typeRows.length === 0 ? (
                <Text variant="muted">
                  No user types yet — create the first one below. Users without a type use the
                  portal-default orchestrator; users WITH a type are scoped to that type's own
                  agent.
                </Text>
              ) : (
                <Stack gap={6}>
                  {typeRows.map((t) => (
                    <div key={t.id} className="border-b pb-6 last:border-0 last:pb-0">
                      <div className="mb-2 flex items-center justify-between gap-4">
                        <div className="text-sm">
                          <span className="font-medium">{t.label}</span>{' '}
                          <span className="font-mono text-muted-foreground">({t.typeKey})</span>{' '}
                          <span className="text-muted-foreground">
                            · {memberCount.get(t.id) ?? 0} member
                            {(memberCount.get(t.id) ?? 0) === 1 ? '' : 's'} ·{' '}
                            {!aiOn
                              ? 'AI inactive'
                              : t.devjockAgentId
                                ? `agent ${t.devjockAgentId}`
                                : 'no agent assigned'}
                          </span>
                          {aiOn && t.devjockAgentId === null && (
                            <div className="mt-1 text-xs text-amber-700">
                              ⚠ No orchestrator assigned — members of this type cannot chat. Their
                              turns are refused rather than falling back to the portal-default
                              agent, which carries every tool and would grant them MORE access than
                              this type is meant to allow. Assign an agent below to activate them.
                            </div>
                          )}
                        </div>
                        <div className="flex items-center gap-3">
                          <span
                            className={
                              t.active ? 'text-sm text-green-600' : 'text-sm text-muted-foreground'
                            }
                          >
                            {t.active ? 'active' : 'inactive'}
                          </span>
                          <form
                            action={async (formData: FormData) => {
                              'use server';
                              await setUserTypeActiveAction(formData);
                            }}
                          >
                            <input type="hidden" name="userTypeId" value={t.id} />
                            <input type="hidden" name="active" value={t.active ? '0' : '1'} />
                            <button
                              type="submit"
                              className="text-sm underline-offset-2 hover:underline"
                            >
                              {t.active ? 'Deactivate' : 'Activate'}
                            </button>
                          </form>
                        </div>
                      </div>
                      {/* Inline edit form (key immutable) */}
                      <form
                        action={async (formData: FormData) => {
                          'use server';
                          await updateUserTypeAction(formData);
                        }}
                        className="grid max-w-3xl gap-3 sm:grid-cols-[1fr_1fr_10rem_auto]"
                      >
                        <input type="hidden" name="userTypeId" value={t.id} />
                        <label className="grid gap-1 text-sm">
                          <span className="text-muted-foreground">Label</span>
                          <input
                            name="label"
                            type="text"
                            required
                            defaultValue={t.label}
                            className="rounded border px-2 py-1.5"
                          />
                        </label>
                        <label className="grid gap-1 text-sm">
                          <span className="text-muted-foreground">Description</span>
                          <input
                            name="description"
                            type="text"
                            defaultValue={t.description ?? ''}
                            className="rounded border px-2 py-1.5"
                          />
                        </label>
                        <label className="grid gap-1 text-sm">
                          <span className="text-muted-foreground">DevJock agent id</span>
                          <input
                            name="devjockAgentId"
                            type="text"
                            inputMode="numeric"
                            defaultValue={t.devjockAgentId ?? ''}
                            placeholder="portal default"
                            className="rounded border px-2 py-1.5"
                          />
                        </label>
                        <button
                          type="submit"
                          className="self-end rounded bg-gray-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-gray-700"
                        >
                          Save
                        </button>
                      </form>
                    </div>
                  ))}
                </Stack>
              )}
            </CardContent>
          </Card>

          {/* Create */}
          <Card>
            <CardHeader>
              <CardTitle>Create a user type</CardTitle>
            </CardHeader>
            <CardContent>
              <form
                action={async (formData: FormData) => {
                  'use server';
                  await createUserTypeAction(formData);
                }}
                className="grid max-w-3xl gap-3 sm:grid-cols-[10rem_1fr_1fr_10rem_auto]"
              >
                <label className="grid gap-1 text-sm">
                  <span className="font-medium">Key</span>
                  <input
                    name="typeKey"
                    type="text"
                    required
                    pattern="[a-z][a-z0-9_-]{1,63}"
                    placeholder="accounting"
                    className="rounded border px-2 py-1.5 font-mono"
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  <span className="font-medium">Label</span>
                  <input
                    name="label"
                    type="text"
                    required
                    placeholder="Accounting"
                    className="rounded border px-2 py-1.5"
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  <span className="font-medium">Description (optional)</span>
                  <input
                    name="description"
                    type="text"
                    placeholder="Invoices, AR/AP, reconciliation"
                    className="rounded border px-2 py-1.5"
                  />
                </label>
                <label className="grid gap-1 text-sm">
                  <span className="font-medium">DevJock agent id</span>
                  <input
                    name="devjockAgentId"
                    type="text"
                    inputMode="numeric"
                    placeholder="portal default"
                    className="rounded border px-2 py-1.5"
                  />
                </label>
                <button
                  type="submit"
                  className="self-end rounded bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700"
                >
                  Create
                </button>
              </form>
              <Text variant="muted" className="mt-3">
                To give a type its own orchestrator: run{' '}
                <code className="font-mono">
                  node scripts/devjock/provision-orchestrator.mjs --type &lt;key&gt;
                </code>{' '}
                and paste the printed agent id here. The key is immutable after creation
                (provisioned agent names embed it).
              </Text>
            </CardContent>
          </Card>
        </Stack>
      </Container>
    </div>
  );
}

function Kpi({ label, value }: { label: string; value: string }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-2xl font-semibold">{value}</div>
        <div className="text-sm text-muted-foreground">{label}</div>
      </CardContent>
    </Card>
  );
}
