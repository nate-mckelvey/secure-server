/**
 * /admin/workflow-feedback — the one review queue for workflow feedback
 * (Phase D4).
 *
 * Founders, admins (IT) and builders see every workflow's feedback; a
 * workflow's initiative owner sees theirs. Founders, admins and the
 * initiative owner record what each submission becomes (rule, memory, SOP,
 * test case, code fix, or nothing). Per-workflow counts come first —
 * patterns matter more than any single comment.
 */

import { notFound } from 'next/navigation';

import { listWorkflowFeedback, summarizeWorkflowFeedback } from '@client/db';
import { Container, Heading, Stack, Text } from '@client/ui';

import { requireSignedInUser } from '@/lib/auth-helpers';
import {
  FEEDBACK_OUTCOMES,
  FEEDBACK_OUTCOME_LABELS,
  canTriageFeedback,
  feedbackKeysVisibleTo,
  type FeedbackOutcome,
} from '@/lib/workflows/feedback';

import { triageWorkflowFeedbackAction } from './actions';
import { formatDateTimeMinutes } from '@/lib/format/date';

export const dynamic = 'force-dynamic';

export default async function WorkflowFeedbackPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string }>;
}) {
  const user = await requireSignedInUser('/admin/workflow-feedback');
  const keys = feedbackKeysVisibleTo(user);
  if (keys.length === 0) notFound();

  const { status: rawStatus } = await searchParams;
  const status = rawStatus === 'triaged' ? 'triaged' : rawStatus === 'all' ? undefined : 'new';
  const [summary, rows] = await Promise.all([
    summarizeWorkflowFeedback(keys),
    listWorkflowFeedback({ workflowKeys: keys, status, limit: 200 }),
  ]);

  return (
    <Container className="py-8">
      <Stack gap={2} className="mb-6">
        <Heading className="text-2xl font-semibold">Workflow feedback</Heading>
        <Text className="text-sm text-muted-foreground">
          Every rating, comment and suggestion from the workflow pages. Nothing here changes a
          workflow on its own — the initiative owner decides what each one becomes, and the change
          goes through git.
        </Text>
      </Stack>

      <section className="mb-8 overflow-x-auto rounded-lg border bg-white">
        <table className="min-w-full text-sm">
          <thead>
            <tr className="text-left text-xs uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-2">Workflow</th>
              <th className="px-4 py-2">👍</th>
              <th className="px-4 py-2">👎</th>
              <th className="px-4 py-2">Suggestions</th>
              <th className="px-4 py-2">Untriaged</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((key) => {
              const s = summary.find((x) => x.workflowKey === key);
              return (
                <tr key={key} className="border-t">
                  <td className="px-4 py-2 font-mono">{key}</td>
                  <td className="px-4 py-2">{s?.up ?? 0}</td>
                  <td className="px-4 py-2">{s?.down ?? 0}</td>
                  <td className="px-4 py-2">{s?.suggestions ?? 0}</td>
                  <td className="px-4 py-2">{s?.untriaged ?? 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>

      <nav className="mb-4 flex gap-3 text-sm">
        {[
          ['new', 'Untriaged'],
          ['triaged', 'Triaged'],
          ['all', 'All'],
        ].map(([value, label]) => (
          <a
            key={value}
            href={`/admin/workflow-feedback?status=${value}`}
            className={
              (status ?? 'all') === value
                ? 'font-semibold text-gray-900'
                : 'text-gray-600 hover:underline'
            }
          >
            {label}
          </a>
        ))}
      </nav>

      {rows.length === 0 ? (
        <Text className="text-sm text-muted-foreground">Nothing here.</Text>
      ) : (
        <Stack gap={3}>
          {rows.map((f) => (
            <div key={f.id} className="rounded-lg border bg-white p-4 text-sm">
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-500">
                <span className="font-mono text-gray-900">#{f.id}</span>
                <span className="font-mono">{f.workflowKey}</span>
                {f.workflowVersion && <span>v{f.workflowVersion}</span>}
                {f.runRef && <span>{f.runRef}</span>}
                <span>
                  {f.userRole}
                  {f.userDepartment ? ` · ${f.userDepartment}` : ''}
                </span>
                <span>{formatDateTimeMinutes(f.createdAt)}</span>
                {f.rating && <span className="text-base">{f.rating === 'up' ? '👍' : '👎'}</span>}
                {f.isSuggestion && (
                  <span className="rounded bg-blue-50 px-1.5 py-0.5 text-blue-700">suggestion</span>
                )}
              </div>
              {f.comment && <p className="mt-2 whitespace-pre-wrap text-gray-900">{f.comment}</p>}

              {f.status === 'triaged' ? (
                <p className="mt-2 text-xs text-gray-600">
                  Triaged as{' '}
                  <span className="font-medium">
                    {FEEDBACK_OUTCOME_LABELS[f.triageOutcome as FeedbackOutcome] ?? f.triageOutcome}
                  </span>{' '}
                  on {formatDateTimeMinutes(f.triagedAt)}
                  {f.triageNote ? ` — ${f.triageNote}` : ''}
                </p>
              ) : canTriageFeedback(user, f.workflowKey) ? (
                <form
                  action={triageWorkflowFeedbackAction}
                  className="mt-3 flex flex-wrap items-end gap-2"
                >
                  <input type="hidden" name="feedbackId" value={f.id} />
                  <select
                    name="outcome"
                    required
                    className="rounded border px-2 py-1"
                    defaultValue=""
                  >
                    <option value="" disabled>
                      This becomes…
                    </option>
                    {FEEDBACK_OUTCOMES.map((o) => (
                      <option key={o} value={o}>
                        {FEEDBACK_OUTCOME_LABELS[o]}
                      </option>
                    ))}
                  </select>
                  <input
                    name="note"
                    maxLength={1000}
                    placeholder="Note (optional)"
                    className="min-w-[16rem] flex-1 rounded border px-2 py-1"
                  />
                  <button
                    type="submit"
                    className="rounded bg-gray-900 px-3 py-1 font-medium text-white hover:bg-gray-700"
                  >
                    Record
                  </button>
                </form>
              ) : (
                <p className="mt-2 text-xs text-gray-500">Awaiting the initiative owner.</p>
              )}
            </div>
          ))}
        </Stack>
      )}
    </Container>
  );
}
