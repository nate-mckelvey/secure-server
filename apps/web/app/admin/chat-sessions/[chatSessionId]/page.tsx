/**
 * /admin/chat-sessions/[chatSessionId] — S84 admin detail surface for a
 * single chat session.
 *
 * Server component, founder-only. Renders metadata + owner + client +
 * FK-linked agent_invocations sub-table (per Q2 pre-commit: NO message
 * history — chat_messages could be unbounded; admins drill into per-invocation
 * detail for LLM output context).
 *
 * Pure observability — NO mutations (chat_sessions managed by chat orchestrator
 * + user-facing flow).
 */

import { notFound } from 'next/navigation';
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

import { notFoundWhileAiOff } from '@/lib/ai-surfaces';
import { requireFounder } from '@/lib/auth-helpers';
import {
  loadChatSessionDetail,
  type ChatSessionDetail,
} from '@/lib/admin/load-chat-session-detail';
import type { ChatSessionStatus, AgentInvocation } from '@client/db';
import { formatDateTime } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ chatSessionId: string }>;
}

export default async function AdminChatSessionDetailPage({ params }: PageProps) {
  const { chatSessionId: idRaw } = await params;
  const chatSessionId = Number(idRaw);
  if (!Number.isFinite(chatSessionId) || chatSessionId <= 0) notFound();

  const founder = await requireFounder(`/admin/chat-sessions/${chatSessionId}`);
  notFoundWhileAiOff();

  const detail = await loadChatSessionDetail(chatSessionId);
  if (!detail) notFound();

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
          {' · '}
          <Link href="/admin/chat-sessions" className="underline hover:no-underline">
            Back to chat sessions
          </Link>
        </Text>
        <Heading className="text-2xl font-semibold">
          chat_session #{String(detail.session.id)}
        </Heading>
        <Text className="text-sm text-muted-foreground">
          S84 admin detail · <StatusBadge status={detail.session.status} />
        </Text>
      </Stack>

      <Stack className="gap-6">
        <IdentitySection detail={detail} />
        <AgentInvocationsSection
          invocations={detail.agentInvocations}
          chatSessionId={Number(detail.session.id)}
        />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function IdentitySection({ detail }: { detail: ChatSessionDetail }) {
  const s = detail.session;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Identity</CardTitle>
        <CardDescription>Row metadata + owner + client.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
          <Field label="chatSessionId" value={String(s.id)} mono />
          <Field label="Name" value={s.name} />
          <Field label="Status" value={s.status} mono />
          <OwnerField owner={detail.owner} fallbackUserId={s.ownerUserId} />
          <ClientField client={detail.client} fallbackClientId={s.clientId} />
          <Field label="Last message at" value={formatDateTime(s.lastMessageAt)} mono />
          <Field label="Created at" value={formatDateTime(s.createdAt)} mono />
          <Field label="Updated at" value={formatDateTime(s.updatedAt)} mono />
        </div>
      </CardContent>
    </Card>
  );
}

function OwnerField({
  owner,
  fallbackUserId,
}: {
  owner: ChatSessionDetail['owner'];
  fallbackUserId: number | null;
}) {
  return (
    <div>
      <div className="text-xs text-muted-foreground uppercase tracking-wide">Owner</div>
      <div className="mt-0.5 font-mono break-all">
        {owner ? (
          <Link
            href={`/admin/users/${String(owner.userId)}`}
            className="underline hover:no-underline"
          >
            user#{String(owner.userId)} ({owner.email})
          </Link>
        ) : fallbackUserId !== null ? (
          <span>user#{String(fallbackUserId)} (not found)</span>
        ) : (
          // S167 — chat_sessions.owner_user_id is now nullable; rows with
          // null owner are anonymous chats from the homepage ChatHero
          // (S167 Path CR).
          <span className="text-muted-foreground">(anonymous)</span>
        )}
      </div>
    </div>
  );
}

function ClientField({
  client,
  fallbackClientId,
}: {
  client: ChatSessionDetail['client'];
  fallbackClientId: number | null;
}) {
  return (
    <div>
      <div className="text-xs text-muted-foreground uppercase tracking-wide">Client</div>
      <div className="mt-0.5 font-mono break-all">
        {client ? (
          <Link href="/admin/company-account" className="underline hover:no-underline">
            client#{String(client.clientId)}{' '}
            <span className="text-muted-foreground">({client.name})</span>
          </Link>
        ) : fallbackClientId !== null ? (
          <Link href="/admin/company-account" className="underline hover:no-underline">
            client#{String(fallbackClientId)} (not found)
          </Link>
        ) : (
          <span className="text-muted-foreground">— (pre-conversion / not bound)</span>
        )}
      </div>
    </div>
  );
}

function AgentInvocationsSection({
  invocations,
  chatSessionId,
}: {
  invocations: AgentInvocation[];
  chatSessionId: number;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Agent invocations</CardTitle>
        <CardDescription>
          {invocations.length === 0
            ? 'No agent_invocations linked via chat_session_id FK.'
            : `${invocations.length} invocations linked via chat_session_id FK (capped at 500).`}
          {invocations.length > 0 && (
            <>
              {' · '}
              <a
                href={`/api/admin/agent-invocations/export?parentType=chat_session&parentId=${chatSessionId}&format=csv`}
                className="underline hover:no-underline font-mono text-xs"
              >
                Export CSV
              </a>
            </>
          )}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {invocations.length === 0 ? (
          <Text className="text-sm text-muted-foreground">No invocations.</Text>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="text-left text-muted-foreground border-b border-border">
                  <th className="py-2 pr-3">Invocation</th>
                  <th className="py-2 pr-3">Agent</th>
                  <th className="py-2 pr-3">Model</th>
                  <th className="py-2 pr-3">Tokens (in / out)</th>
                  <th className="py-2 pr-3">Cost (USD)</th>
                  <th className="py-2 pr-3">Started → Completed</th>
                  <th className="py-2 pr-3">Error</th>
                </tr>
              </thead>
              <tbody>
                {invocations.map((inv) => {
                  const cost = `$${Number.parseFloat(String(inv.costUsd ?? '0')).toFixed(4)}`;
                  return (
                    <tr
                      key={String(inv.id)}
                      className="border-b border-border last:border-b-0 align-top"
                    >
                      <td className="py-2 pr-3 font-mono">
                        <Link
                          href={`/admin/agent-invocations/${String(inv.id)}`}
                          className="underline hover:no-underline"
                        >
                          invocation#{String(inv.id)}
                        </Link>
                      </td>
                      <td className="py-2 pr-3 font-mono">{inv.agentId}</td>
                      <td className="py-2 pr-3 font-mono text-[10px]">{inv.model}</td>
                      <td className="py-2 pr-3 font-mono">
                        {inv.inputTokens.toLocaleString()} / {inv.outputTokens.toLocaleString()}
                      </td>
                      <td className="py-2 pr-3 font-mono">{cost}</td>
                      <td className="py-2 pr-3 font-mono text-[10px] text-muted-foreground">
                        {formatDateTime(inv.startedAt)} → {formatDateTime(inv.completedAt)}
                      </td>
                      <td className="py-2 pr-3 text-red-700">
                        {inv.errorMessage ? inv.errorMessage : '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Small components / helpers
// ---------------------------------------------------------------------------

function Field({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const valueClass = mono ? 'font-mono' : '';
  return (
    <div>
      <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
      <div className={`mt-0.5 ${valueClass} break-all`}>{value}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: ChatSessionStatus }) {
  const color = status === 'active' ? 'bg-green-100 text-green-800' : 'bg-muted text-foreground';
  return (
    <span className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ml-1 ${color}`}>
      {status}
    </span>
  );
}
