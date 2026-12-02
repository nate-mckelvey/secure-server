/**
 * apps/web/app/admin/connections/page.tsx
 *
 * /admin/connections observability + light-mutation surface (data-stream
 * roles). Shows connection status, provider/vault dormancy, and a
 * save-manual-credential form. Mutations (save credential / disconnect)
 * live in the sibling actions.ts. This is a single-company portal: the
 * company picker only appears if a second clients row ever exists.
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

import { asc, clients, db } from '@client/db';
import { adminScopedQuery } from '@client/shared';
import { requireDataStreamAccess } from '@/lib/auth-helpers';
import { loadClientConnectionsOverview } from '@/lib/admin/load-client-connections-overview';

import { saveManualConnectionAction, disconnectConnectionAction } from './actions';
import { formatDateTimeMinutes } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

export default async function AdminClientConnectionsPage() {
  await requireDataStreamAccess('/admin/connections');
  const overview = await loadClientConnectionsOverview();
  const clientRows = await adminScopedQuery('admin.client_connections.client_dropdown', async () =>
    db
      .select({ id: clients.id, name: clients.name })
      .from(clients)
      .orderBy(asc(clients.name))
      .limit(200)
  );

  const manualProviders = overview.providers.filter((p) => p.kind === 'manual' && p.active);

  return (
    <div className="bg-muted/30 py-8">
      <Container className="max-w-6xl">
        <Stack gap={8}>
          <header>
            <Heading level={1} size={1}>
              Connections
            </Heading>
            <Text variant="muted">
              The company's integration credentials (QuickBooks, Microsoft 365). Credentials are
              encrypted at rest in the connections vault; the orchestrator and workers decrypt at
              call time only.
            </Text>
          </header>

          {/* KPIs */}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Kpi label="Connections" value={String(overview.kpis.totalConnections)} />
            <Kpi label="Connected" value={String(overview.kpis.connected)} />
            <Kpi label="Errored" value={String(overview.kpis.errored)} />
            <Kpi
              label="Token vault"
              value={overview.kpis.vaultConfigured ? 'Configured' : 'Dormant'}
            />
          </div>

          {/* Provider registry + dormancy */}
          <Card>
            <CardHeader>
              <CardTitle>Providers</CardTitle>
            </CardHeader>
            <CardContent>
              <Stack gap={2}>
                {overview.providers.map((p) => (
                  <div key={p.id} className="flex items-start justify-between gap-4 text-sm">
                    <div>
                      <span className="font-medium">{p.label}</span>{' '}
                      <span className="text-muted-foreground">({p.kind})</span>
                      <div className="text-muted-foreground">{p.note}</div>
                    </div>
                    <span
                      className={
                        p.active ? 'shrink-0 text-green-600' : 'shrink-0 text-muted-foreground'
                      }
                    >
                      {p.active ? 'active' : 'dormant'}
                    </span>
                  </div>
                ))}
              </Stack>
            </CardContent>
          </Card>

          {/* Stored connections */}
          <Card>
            <CardHeader>
              <CardTitle>Stored connections</CardTitle>
            </CardHeader>
            <CardContent>
              {overview.rows.length === 0 ? (
                <Text variant="muted">No connections stored yet.</Text>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b text-left text-muted-foreground">
                        <th className="py-2 pr-4">Company account</th>
                        <th className="py-2 pr-4">Provider</th>
                        <th className="py-2 pr-4">Status</th>
                        <th className="py-2 pr-4">Account</th>
                        <th className="py-2 pr-4">Connected</th>
                        <th className="py-2 pr-4">Last synced</th>
                        <th className="py-2 pr-4">Error</th>
                        <th className="py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {overview.rows.map((row) => (
                        <tr key={row.id} className="border-b last:border-0">
                          <td className="py-2 pr-4">{row.clientName}</td>
                          <td className="py-2 pr-4">{row.providerLabel}</td>
                          <td className="py-2 pr-4">{row.status}</td>
                          <td className="py-2 pr-4">
                            {row.externalPropertyId ?? row.externalAccountId ?? '—'}
                          </td>
                          <td className="py-2 pr-4">{formatDateTimeMinutes(row.connectedAt)}</td>
                          <td className="py-2 pr-4">{formatDateTimeMinutes(row.lastSyncedAt)}</td>
                          <td className="py-2 pr-4 text-red-600">{row.errorMessage ?? '—'}</td>
                          <td className="py-2">
                            <form
                              action={async (formData: FormData) => {
                                'use server';
                                await disconnectConnectionAction(formData);
                              }}
                            >
                              <input type="hidden" name="client_id" value={row.clientId} />
                              <input type="hidden" name="provider" value={row.provider} />
                              <button
                                type="submit"
                                className="text-red-600 underline-offset-2 hover:underline"
                              >
                                Disconnect
                              </button>
                            </form>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Save a manual credential (hidden until an ACTIVE manual provider exists) */}
          {manualProviders.length > 0 && (
            <Card>
              <CardHeader>
                <CardTitle>Save a manual credential</CardTitle>
              </CardHeader>
              <CardContent>
                {!overview.kpis.vaultConfigured ? (
                  <Text variant="muted">
                    Vault dormant — set CLIENT_CONNECTIONS_ENCRYPTION_KEY to enable credential
                    storage.
                  </Text>
                ) : (
                  <form
                    action={async (formData: FormData) => {
                      'use server';
                      await saveManualConnectionAction(formData);
                    }}
                    className="grid max-w-xl gap-3"
                  >
                    {clientRows.length === 1 ? (
                      <input type="hidden" name="client_id" value={clientRows[0]!.id} />
                    ) : (
                      <label className="grid gap-1 text-sm">
                        <span className="font-medium">Company account</span>
                        <select name="client_id" required className="rounded border px-2 py-1.5">
                          {clientRows.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name} (#{c.id})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="grid gap-1 text-sm">
                      <span className="font-medium">Provider</span>
                      <select name="provider" required className="rounded border px-2 py-1.5">
                        {manualProviders.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="grid gap-1 text-sm">
                      <span className="font-medium">Credential (API key or credential JSON)</span>
                      <textarea
                        name="credential"
                        required
                        rows={4}
                        className="rounded border px-2 py-1.5 font-mono"
                        placeholder='{"username":"...","password":"...","apiKey":"..."}'
                      />
                    </label>
                    <label className="grid gap-1 text-sm">
                      <span className="font-medium">External account id (optional)</span>
                      <input
                        name="external_account_id"
                        type="text"
                        className="rounded border px-2 py-1.5"
                      />
                    </label>
                    <button
                      type="submit"
                      className="w-fit rounded bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-700"
                    >
                      Save credential
                    </button>
                  </form>
                )}
              </CardContent>
            </Card>
          )}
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
