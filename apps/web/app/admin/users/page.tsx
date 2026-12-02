/**
 * /admin/users — S84 admin observability surface (EIGHTH admin observability
 * surface; THIRD surface inheriting BOTH S81 browse + S82 egress templates
 * from day one).
 *
 * Server component, founder-only. Cross-tenant browse over `users` with
 * KPIs + filters (period on createdAt / role / emailLike / showDeleted) +
 * paginated table + per-row drilldown to detail view.
 *
 * Pure observability — NO mutations (user account state changes have auth
 * blast radius; defer to S85+ Server Action surface IF concrete admin
 * write-need emerges per S84 Q4 pre-commit).
 */

import Link from 'next/link';

import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Container,
  Heading,
  Stack,
  Text,
} from '@client/ui';

import { requireFounder } from '@/lib/auth-helpers';
import { adminScopedQuery } from '@client/shared';
import {
  loadUsersOverview,
  USERS_PAGE_SIZE_DEFAULT,
  USER_ROLES_DISPLAY_ORDER,
  type AdminPeriodPreset,
  type UsersOverviewFilters,
  type UsersOverviewKpis,
  type UsersOverviewRow,
} from '@/lib/admin/load-users-overview';
import { asc, db, eq, userTypes, type UserRole } from '@client/db';
import { parseSearchParams } from './_lib/parse-search-params';
import { createUserAction } from './user-management-actions';
import { ASSIGNABLE_ROLE_LABELS, ASSIGNABLE_USER_ROLES } from './_lib/user-management-action-types';
import { formatDate, formatDateTime, toYmd } from '@/lib/format/date';
import { RoleBadge, roleBadgeClass } from './_components/role-badge';

export const dynamic = 'force-dynamic';

interface PageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function AdminUsersPage({ searchParams }: PageProps) {
  const sp = await searchParams;
  const filters = parseSearchParams(sp);

  const callbackPath = buildCallbackPath(filters);
  const founder = await requireFounder(callbackPath);

  const overview = await loadUsersOverview(filters);
  const activeTypes = await adminScopedQuery('admin.users.type_dropdown', async () =>
    db
      .select({ id: userTypes.id, label: userTypes.label })
      .from(userTypes)
      .where(eq(userTypes.active, true))
      .orderBy(asc(userTypes.label))
      .limit(200)
  );

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
        </Text>
        <Heading className="text-2xl font-semibold">Users</Heading>
        <Text className="text-sm text-muted-foreground">
          Browse <code className="font-mono">users</code> by creation date. Create users below;
          per-user actions live on the detail page.
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiSection kpis={overview.kpis} filters={overview.filters} />
        <FiltersSection filters={overview.filters} />
        <UsersTableSection
          rows={overview.rows}
          totalCount={overview.totalCount}
          filters={overview.filters}
        />
        <CreateUserSection activeTypes={activeTypes} />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// Create user
// ---------------------------------------------------------------------------

function CreateUserSection({ activeTypes }: { activeTypes: Array<{ id: number; label: string }> }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Create user</CardTitle>
        <CardDescription>
          Creates the account with no password. First sign-in: Google OAuth (linked by email), or
          set a password from the user&apos;s detail page (&quot;Set password&quot;).
          <br />
          <strong>Access role</strong>: a member (client_user or operator) sees only the workflows
          released to their department; builder and admin see every workflow and the data streams.
          Founder is never granted here.
          <br />
          <strong>User type</strong> is the department: it decides which workflows a member sees
          (and, once AI is on, which orchestrator their chat uses). Manage types at{' '}
          <Link href="/admin/user-types" className="underline hover:no-underline">
            /admin/user-types
          </Link>
          .
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          action={async (formData: FormData) => {
            'use server';
            await createUserAction(formData);
          }}
          className="grid max-w-4xl gap-3 sm:grid-cols-[1fr_1fr_10rem_10rem_auto]"
        >
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Name</span>
            <input name="name" type="text" required className="rounded border px-2 py-1.5" />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Email</span>
            <input name="email" type="email" required className="rounded border px-2 py-1.5" />
          </label>
          <label className="grid gap-1 text-sm">
            <span className="font-medium">Access role</span>
            <select name="role" className="rounded border px-2 py-1.5" defaultValue="client_user">
              {ASSIGNABLE_USER_ROLES.map((r) => (
                <option key={r} value={r}>
                  {ASSIGNABLE_ROLE_LABELS[r]}
                </option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-sm">
            <span className="font-medium">User type</span>
            <select name="userTypeId" className="rounded border px-2 py-1.5" defaultValue="">
              <option value="">— none (portal default) —</option>
              {activeTypes.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="self-end rounded bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700"
          >
            Create
          </button>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Callback path + filter URL serialization
// ---------------------------------------------------------------------------

function buildCallbackPath(filters: UsersOverviewFilters): string {
  const params = filtersToQuery(filters);
  return params.length === 0 ? '/admin/users' : `/admin/users?${params}`;
}

function filtersToQuery(
  filters: UsersOverviewFilters,
  overrides: Record<string, string> = {}
): string {
  const parts: string[] = [];
  const merged: Record<string, string | undefined> = {
    period: filters.period.preset !== 'trailing_30d' ? filters.period.preset : undefined,
    from: filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : undefined,
    to: filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : undefined,
    role: filters.role,
    emailLike: filters.emailLike,
    showDeleted: filters.showDeleted ? '1' : undefined,
    page: filters.page > 1 ? String(filters.page) : undefined,
    pageSize: filters.pageSize !== USERS_PAGE_SIZE_DEFAULT ? String(filters.pageSize) : undefined,
    ...overrides,
  };
  for (const [k, v] of Object.entries(merged)) {
    if (v === undefined || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
  }
  return parts.join('&');
}

// ---------------------------------------------------------------------------
// KPI section
// ---------------------------------------------------------------------------

function KpiSection({ kpis, filters }: { kpis: UsersOverviewKpis; filters: UsersOverviewFilters }) {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <PeriodKpiCard
          period={filters.period.preset}
          from={filters.period.periodStart}
          to={filters.period.periodEnd}
        />
        <KpiCard
          label="Users in period"
          value={kpis.totalUsers.toLocaleString()}
          sublabel="createdAt in window"
        />
        <KpiCard
          label="Email verified"
          value={kpis.emailVerifiedCount.toLocaleString()}
          sublabel="emailVerified IS NOT NULL"
        />
        <KpiCard
          label="Soft-deleted"
          value={kpis.softDeletedCount.toLocaleString()}
          sublabel="deletedAt IS NOT NULL"
          accent={kpis.softDeletedCount > 0 ? 'negative' : 'neutral'}
        />
      </div>
      <ByRoleBadges byRole={kpis.byRole} />
    </div>
  );
}

function PeriodKpiCard({ period, from, to }: { period: AdminPeriodPreset; from: Date; to: Date }) {
  const label = {
    current_month: 'Current month',
    trailing_30d: 'Trailing 30 days',
    trailing_90d: 'Trailing 90 days',
    trailing_year: 'Trailing year',
    custom: 'Custom range',
  }[period];
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">Period</div>
        <div className="mt-1 text-lg font-semibold">{label}</div>
        <div className="text-xs text-muted-foreground mt-1 font-mono">
          {formatDate(from)} → {formatDate(to)}
        </div>
      </CardContent>
    </Card>
  );
}

function KpiCard({
  label,
  value,
  sublabel,
  accent = 'neutral',
}: {
  label: string;
  value: string;
  sublabel: string;
  accent?: 'neutral' | 'positive' | 'negative';
}) {
  const colorClass =
    accent === 'positive' ? 'text-green-700' : accent === 'negative' ? 'text-red-700' : '';
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
        <div className={`mt-1 text-2xl font-semibold ${colorClass}`}>{value}</div>
        <div className="text-xs text-muted-foreground mt-1">{sublabel}</div>
      </CardContent>
    </Card>
  );
}

function ByRoleBadges({ byRole }: { byRole: Record<UserRole, number> }) {
  return (
    <Card>
      <CardContent className="pt-6">
        <div className="text-xs text-muted-foreground uppercase tracking-wide mb-3">By role</div>
        <div className="flex flex-wrap gap-2">
          {USER_ROLES_DISPLAY_ORDER.map((r) => (
            <span
              key={r}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-mono ${roleBadgeClass(r)}`}
            >
              <span>{r}</span>
              <span className="font-semibold">{byRole[r]}</span>
            </span>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Filters section
// ---------------------------------------------------------------------------

function FiltersSection({ filters }: { filters: UsersOverviewFilters }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Filters</CardTitle>
        <CardDescription>
          Period (createdAt) + role + email contains + show soft-deleted. All combinable via URL
          search params (deep-linkable).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          method="get"
          action="/admin/users"
          className="grid grid-cols-1 md:grid-cols-4 gap-3 text-sm"
        >
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Period</span>
            <select
              name="period"
              defaultValue={filters.period.preset}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="trailing_30d">Trailing 30 days</option>
              <option value="current_month">Current month</option>
              <option value="trailing_90d">Trailing 90 days</option>
              <option value="trailing_year">Trailing year</option>
              <option value="custom">Custom</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">From (UTC, custom only)</span>
            <input
              type="date"
              name="from"
              defaultValue={
                filters.period.preset === 'custom' ? toYmd(filters.period.periodStart) : ''
              }
              className="border rounded px-2 py-1 bg-background"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">To (UTC, custom only)</span>
            <input
              type="date"
              name="to"
              defaultValue={
                filters.period.preset === 'custom' ? toYmd(filters.period.periodEnd) : ''
              }
              className="border rounded px-2 py-1 bg-background"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Role</span>
            <select
              name="role"
              defaultValue={filters.role ?? ''}
              className="border rounded px-2 py-1 bg-background"
            >
              <option value="">any</option>
              {USER_ROLES_DISPLAY_ORDER.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">Email contains</span>
            <input
              type="text"
              name="emailLike"
              defaultValue={filters.emailLike ?? ''}
              placeholder="case-insensitive"
              className="border rounded px-2 py-1 bg-background"
              maxLength={100}
            />
          </label>
          <label className="flex flex-row items-center gap-2 mt-5">
            <input
              type="checkbox"
              name="showDeleted"
              value="1"
              defaultChecked={filters.showDeleted ?? false}
            />
            <span className="text-xs text-muted-foreground">Show soft-deleted</span>
          </label>
          <div className="md:col-span-4 flex gap-2">
            <button
              type="submit"
              className="px-3 py-1.5 rounded bg-primary text-primary-foreground text-sm font-medium hover:opacity-90"
            >
              Apply
            </button>
            <Link
              href="/admin/users"
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Reset
            </Link>
            <a
              href={`/api/admin/users/export?${filtersToQuery(filters, { format: 'csv' })}`}
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted ml-auto"
            >
              Export CSV
            </a>
            <a
              href={`/api/admin/users/export?${filtersToQuery(filters, { format: 'json' })}`}
              className="px-3 py-1.5 rounded border text-sm font-medium hover:bg-muted"
            >
              Export JSON
            </a>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Users table section
// ---------------------------------------------------------------------------

function UsersTableSection({
  rows,
  totalCount,
  filters,
}: {
  rows: UsersOverviewRow[];
  totalCount: number;
  filters: UsersOverviewFilters;
}) {
  const startIdx = totalCount === 0 ? 0 : (filters.page - 1) * filters.pageSize + 1;
  const endIdx = Math.min(filters.page * filters.pageSize, totalCount);
  const totalPages = totalCount === 0 ? 1 : Math.ceil(totalCount / filters.pageSize);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Users</CardTitle>
        <CardDescription>
          {totalCount === 0
            ? 'No matching users.'
            : `${startIdx}–${endIdx} of ${totalCount.toLocaleString()} (page ${filters.page} of ${totalPages})`}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {rows.length === 0 ? (
          <Text className="text-sm text-muted-foreground">
            No users in this period match the current filters.
          </Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">User</th>
                  <th className="py-2 pr-3">Email</th>
                  <th className="py-2 pr-3">Name</th>
                  <th className="py-2 pr-3">Role</th>
                  <th className="py-2 pr-3">Verified</th>
                  <th className="py-2 pr-3">Created</th>
                  <th className="py-2 pr-3">Chats</th>
                  <th className="py-2 pr-3">Invocations</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <UserRow key={String(r.user.id)} row={r} />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalPages > 1 && <PaginationControls filters={filters} totalPages={totalPages} />}
      </CardContent>
    </Card>
  );
}

function UserRow({ row }: { row: UsersOverviewRow }) {
  const u = row.user;
  const rowClass =
    u.deletedAt !== null
      ? 'bg-red-50 border-b border-border last:border-b-0 align-top'
      : 'border-b border-border last:border-b-0 align-top';
  return (
    <tr className={rowClass}>
      <td className="py-2 pr-3 font-mono whitespace-nowrap">
        <Link href={`/admin/users/${String(u.id)}`} className="underline hover:no-underline">
          user#{String(u.id)}
        </Link>
        {u.deletedAt !== null && <div className="text-[10px] text-red-700">soft-deleted</div>}
      </td>
      <td className="py-2 pr-3 font-mono text-[11px] break-all">{u.email}</td>
      <td className="py-2 pr-3 break-all">{u.name ?? '—'}</td>
      <td className="py-2 pr-3">
        <RoleBadge role={u.role} />
      </td>
      <td className="py-2 pr-3 font-mono text-[10px]">{u.emailVerified !== null ? 'yes' : '—'}</td>
      <td className="py-2 pr-3 font-mono text-[11px] text-muted-foreground whitespace-nowrap">
        {formatDateTime(u.createdAt)}
      </td>
      <td className="py-2 pr-3 font-mono text-right">{row.chatSessionsCount}</td>
      <td className="py-2 pr-3 font-mono text-right">{row.agentInvocationsCount}</td>
    </tr>
  );
}

function PaginationControls({
  filters,
  totalPages,
}: {
  filters: UsersOverviewFilters;
  totalPages: number;
}) {
  const prevQuery = filtersToQuery(filters, { page: String(Math.max(1, filters.page - 1)) });
  const nextQuery = filtersToQuery(filters, {
    page: String(Math.min(totalPages, filters.page + 1)),
  });
  const prevHref = `/admin/users${prevQuery ? `?${prevQuery}` : ''}`;
  const nextHref = `/admin/users${nextQuery ? `?${nextQuery}` : ''}`;
  return (
    <div className="flex items-center justify-between mt-3 text-sm">
      {filters.page > 1 ? (
        <Link href={prevHref} className="px-3 py-1.5 rounded border hover:bg-muted">
          ← Previous
        </Link>
      ) : (
        <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">
          ← Previous
        </span>
      )}
      <span className="text-muted-foreground">
        Page {filters.page} of {totalPages}
      </span>
      {filters.page < totalPages ? (
        <Link href={nextHref} className="px-3 py-1.5 rounded border hover:bg-muted">
          Next →
        </Link>
      ) : (
        <span className="px-3 py-1.5 rounded border text-muted-foreground opacity-50">Next →</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Date helpers
// ---------------------------------------------------------------------------
