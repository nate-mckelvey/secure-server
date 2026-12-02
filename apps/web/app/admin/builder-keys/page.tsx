/**
 * /admin/builder-keys — personal builder MCP keys (founder-only).
 *
 * Builders reach the server through /api/mcp/builder from Claude Code or
 * Claude Desktop. Each key belongs to one person; every call made with it is
 * audited under that person, and it stops working the moment its owner is
 * demoted from builder or deleted.
 */

import { adminScopedQuery } from '@client/shared';
import { and, db, inArray, isNull, users } from '@client/db';
import { Container, Heading, Stack, Text } from '@client/ui';

import { requireFounder } from '@/lib/auth-helpers';
import { listBuilderKeys } from '@/lib/builder-mcp/keys';

import { revokeBuilderKeyAction } from './actions';
import { IssueKeyForm, type EligibleBuilder } from './_components/issue-key-form';
import { formatDateTimeMinutes } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

function status(k: { revokedAt: Date | null; expiresAt: Date }, now: Date): string {
  if (k.revokedAt) return 'revoked';
  if (k.expiresAt.getTime() <= now.getTime()) return 'expired';
  return 'active';
}

export default async function BuilderKeysPage() {
  await requireFounder('/admin/builder-keys');
  const now = new Date();

  const [keys, eligibleRows] = await Promise.all([
    listBuilderKeys(),
    adminScopedQuery('admin.builder_keys.eligible_users', async () =>
      db
        .select({ id: users.id, email: users.email, role: users.role })
        .from(users)
        .where(and(inArray(users.role, ['founder', 'builder']), isNull(users.deletedAt)))
    ),
  ]);
  const eligible: EligibleBuilder[] = eligibleRows.map((u) => ({ ...u, id: Number(u.id) }));
  const mcpUrl = `${process.env.AUTH_URL ?? 'https://portal.example.com'}/api/mcp/builder`;

  return (
    <Container className="py-8">
      <Stack gap={2} className="mb-6">
        <Heading className="text-2xl font-semibold">Builder MCP keys</Heading>
        <Text className="text-sm text-muted-foreground">
          Personal keys for the builder MCP endpoint ({mcpUrl}). Each call is audited under the
          key&rsquo;s owner. A key stops working when it is revoked, expires (90 days), or its owner
          is no longer an active founder or builder.
        </Text>
      </Stack>

      <section className="mb-8 rounded border p-4">
        <Heading level={2} size={4} className="mb-3">
          Issue a key
        </Heading>
        <IssueKeyForm eligible={eligible} mcpUrl={mcpUrl} />
      </section>

      <section>
        <Heading level={2} size={4} className="mb-3">
          Issued keys
        </Heading>
        {keys.length === 0 ? (
          <Text className="text-sm text-muted-foreground">No keys issued yet.</Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <th className="py-2 pr-4">#</th>
                  <th className="py-2 pr-4">Owner</th>
                  <th className="py-2 pr-4">Label</th>
                  <th className="py-2 pr-4">Status</th>
                  <th className="py-2 pr-4">Last used</th>
                  <th className="py-2 pr-4">Expires</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => {
                  const s = status(k, now);
                  return (
                    <tr key={k.id} className="border-t">
                      <td className="py-2 pr-4 font-mono">{k.id}</td>
                      <td className="py-2 pr-4">
                        {k.userEmail} <span className="text-muted-foreground">({k.userRole})</span>
                      </td>
                      <td className="py-2 pr-4">{k.label}</td>
                      <td className="py-2 pr-4">{s}</td>
                      <td className="py-2 pr-4">{formatDateTimeMinutes(k.lastUsedAt)}</td>
                      <td className="py-2 pr-4">{formatDateTimeMinutes(k.expiresAt)}</td>
                      <td className="py-2">
                        {s === 'active' && (
                          <form action={revokeBuilderKeyAction}>
                            <input type="hidden" name="keyId" value={k.id} />
                            <button
                              type="submit"
                              className="rounded bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800 hover:bg-red-200"
                            >
                              Revoke
                            </button>
                          </form>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Container>
  );
}
