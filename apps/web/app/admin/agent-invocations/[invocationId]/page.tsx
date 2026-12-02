/**
 * /admin/agent-invocations/[invocationId] — S81 admin detail surface for a
 * single agent invocation.
 *
 * Server component, founder-only. Renders the full invocation state +
 * sections for: KPI strip, identity, output_text (collapsed-by-default
 * <details> + 100KB truncation guardrail), error, metadata footer.
 *
 * Pure observability — NO mutations (agent_invocations is append-only-by-
 * worker; admin has no legitimate write semantics).
 *
 * Auth: requireDataStreamAccess('/admin/agent-invocations') redirects unauth → /auth/signin and notFound() for
 * non-founders or missing invocation.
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
import { requireDataStreamAccess } from '@/lib/auth-helpers';
import {
  loadAgentInvocationDetail,
  OUTPUT_TEXT_DISPLAY_MAX_CHARS,
  type AgentInvocationDetail,
} from '@/lib/admin/load-agent-invocation-detail';
import type { InvocationOutcome } from '@/lib/admin/load-agent-invocations-overview';
import { formatDateTime } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ invocationId: string }>;
}

export default async function AdminAgentInvocationDetailPage({ params }: PageProps) {
  const { invocationId: idRaw } = await params;
  const invocationId = Number(idRaw);
  if (!Number.isFinite(invocationId) || invocationId <= 0) notFound();

  const founder = await requireDataStreamAccess(`/admin/agent-invocations/${invocationId}`);
  notFoundWhileAiOff();

  const detail = await loadAgentInvocationDetail(invocationId);
  if (!detail) notFound();

  return (
    <Container className="py-8">
      <Stack className="gap-2 mb-6">
        <Text className="text-sm text-muted-foreground">
          Admin · signed in as <span className="font-medium">{founder.email}</span>
          {' · '}
          <Link href="/admin/agent-invocations" className="underline hover:no-underline">
            Back to invocations
          </Link>
        </Text>
        <Heading className="text-2xl font-semibold">
          agent_invocation #{detail.invocation.id}
        </Heading>
        <Text className="text-sm text-muted-foreground">
          S81 admin detail · agent= <code className="font-mono">{detail.invocation.agentId}</code> ·{' '}
          <OutcomeBadge outcome={detail.outcome} />
        </Text>
      </Stack>

      <Stack className="gap-6">
        <KpiStrip detail={detail} />
        <IdentitySection detail={detail} />
        <OutputTextSection detail={detail} />
        {detail.invocation.errorMessage && (
          <ErrorSection errorMessage={detail.invocation.errorMessage} />
        )}
        <MetadataFooterSection detail={detail} />
      </Stack>
    </Container>
  );
}

// ---------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------

function KpiStrip({ detail }: { detail: AgentInvocationDetail }) {
  const inv = detail.invocation;
  const cost = `$${Number.parseFloat(String(inv.costUsd ?? '0')).toFixed(6)}`;
  const duration = detail.durationMs === null ? '—' : `${detail.durationMs.toLocaleString()} ms`;
  return (
    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
      <KpiCell label="invocationId" value={`#${inv.id}`} mono />
      <KpiCell label="Agent id" value={inv.agentId} mono />
      <KpiCell label="Cost (USD)" value={cost} mono />
      <KpiCell
        label="Tokens (in/out)"
        value={`${inv.inputTokens.toLocaleString()} / ${inv.outputTokens.toLocaleString()}`}
        mono
      />
      <KpiCell label="Duration" value={duration} mono />
      <KpiCell label="Outcome" value={detail.outcome} mono />
    </div>
  );
}

function IdentitySection({ detail }: { detail: AgentInvocationDetail }) {
  const inv = detail.invocation;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Identity</CardTitle>
        <CardDescription>Row metadata + parent context + agent + model.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
          <Field label="invocationId" value={String(inv.id)} mono />
          <Field label="Agent id" value={inv.agentId} mono />
          <Field label="Agent name" value={inv.agentName} />
          <Field label="Model" value={inv.model} mono />
          <ParentField parent={detail.parent} />
          <Field label="Input tokens" value={inv.inputTokens.toLocaleString()} mono />
          <Field label="Output tokens" value={inv.outputTokens.toLocaleString()} mono />
          <Field
            label="Cost (USD)"
            value={`$${Number.parseFloat(String(inv.costUsd ?? '0')).toFixed(6)}`}
            mono
          />
          {/* Real ledger figures vs local estimate, + the DevJock chat this
              invocation ran in (reconcilable via the billing endpoint). */}
          <Field label="Usage source" value={inv.usageSource ?? 'estimate (pre-ledger)'} mono />
          <Field label="DevJock chat id" value={inv.devjockChatId ?? '—'} mono />
          <Field label="Started at" value={formatDateTime(inv.startedAt)} mono />
          <Field label="Completed at" value={formatDateTime(inv.completedAt)} mono />
          <Field
            label="Duration"
            value={detail.durationMs === null ? '—' : `${detail.durationMs.toLocaleString()} ms`}
            mono
          />
          <Field label="Outcome" value={detail.outcome} mono />
        </div>
      </CardContent>
    </Card>
  );
}

function ParentField({ parent }: { parent: AgentInvocationDetail['parent'] }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground uppercase tracking-wide">Parent</div>
      <div className="mt-0.5 font-mono break-all">
        {parent.drilldownUrl ? (
          <Link href={parent.drilldownUrl} className="underline hover:no-underline">
            {parent.display}
          </Link>
        ) : (
          parent.display
        )}
      </div>
    </div>
  );
}

function OutputTextSection({ detail }: { detail: AgentInvocationDetail }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Output text</CardTitle>
        <CardDescription>
          Raw agent response from <code className="font-mono">agent_invocations.output_text</code>{' '}
          (LONGTEXT; defensively capped at ~1 MB at write time). Collapsed by default; display
          truncated at {OUTPUT_TEXT_DISPLAY_MAX_CHARS.toLocaleString()} chars (defense against
          pathological rows).
        </CardDescription>
      </CardHeader>
      <CardContent>
        {detail.outputTextDisplay === null ? (
          <Text className="text-sm text-muted-foreground">
            No output text (null on error / dormant paths).
          </Text>
        ) : (
          <details>
            <summary className="cursor-pointer text-sm font-medium hover:underline">
              Expand output text ({detail.outputTextOriginalLength.toLocaleString()} chars
              {detail.outputTextTruncated ? ' — truncated for display' : ''})
            </summary>
            <pre className="mt-3 text-xs whitespace-pre-wrap break-words font-mono bg-muted rounded p-3 overflow-x-auto">
              {detail.outputTextDisplay}
            </pre>
            {detail.outputTextTruncated && (
              <Text className="text-xs text-amber-700 mt-2">
                ...truncated; SELECT output_text FROM agent_invocations WHERE id ={' '}
                {String(detail.invocation.id)} for full text.
              </Text>
            )}
          </details>
        )}
      </CardContent>
    </Card>
  );
}

function ErrorSection({ errorMessage }: { errorMessage: string }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-red-900">Error</CardTitle>
        <CardDescription>
          <code className="font-mono">errorMessage</code> populated by the worker; row outcome
          derives from this column being non-null (R2 codification).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <pre className="text-xs whitespace-pre-wrap break-words font-mono bg-red-50 border border-red-200 rounded p-3 text-red-900 overflow-x-auto">
          {errorMessage}
        </pre>
      </CardContent>
    </Card>
  );
}

function MetadataFooterSection({ detail }: { detail: AgentInvocationDetail }) {
  const inv = detail.invocation;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Metadata</CardTitle>
        <CardDescription>
          Created timestamp + raw FK columns (for direct DB lookup).
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
          <Field label="Created at" value={formatDateTime(inv.createdAt)} mono />
          <Field
            label="chat_session_id"
            value={inv.chatSessionId === null ? 'NULL' : String(inv.chatSessionId)}
            mono
          />
          <Field label="user_id" value={inv.userId === null ? 'NULL' : String(inv.userId)} mono />
        </div>
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Small components / helpers
// ---------------------------------------------------------------------------

function KpiCell({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const valueClass = mono ? 'font-mono' : '';
  return (
    <Card>
      <CardContent className="pt-4 pb-3">
        <div className="text-[10px] text-muted-foreground uppercase tracking-wide">{label}</div>
        <div className={`mt-0.5 text-sm font-semibold ${valueClass} break-all`}>{value}</div>
      </CardContent>
    </Card>
  );
}

function Field({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  const valueClass = mono ? 'font-mono' : '';
  return (
    <div>
      <div className="text-xs text-muted-foreground uppercase tracking-wide">{label}</div>
      <div className={`mt-0.5 ${valueClass} break-all`}>{value}</div>
    </div>
  );
}

function OutcomeBadge({ outcome }: { outcome: InvocationOutcome }) {
  const cls = outcome === 'error' ? 'bg-red-100 text-red-800' : 'bg-green-100 text-green-800';
  return (
    <span className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ml-1 ${cls}`}>
      {outcome}
    </span>
  );
}
