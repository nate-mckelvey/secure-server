/**
 * apps/web/app/admin/queues/_components/confirm-queue-action-modal.tsx
 *
 * Confirm modal for the four BullMQ admin actions:
 *
 *   - retry_failed_job     plain confirm (the admin already chose this job)
 *   - clear_failed_jobs    type the queue name (case-insensitive); destructive
 *   - pause_queue          plain confirm
 *   - resume_queue         plain confirm
 *
 * Only clear_failed_jobs asks for a typed confirmation: retry re-queues one
 * job and pause/resume flip a reversible Redis flag.
 */

'use client';

import {
  ConfirmActionModal,
  type ConfirmFact,
  type ConfirmTone,
} from '../../_components/confirm-action-modal';
import {
  retryFailedJobAction,
  clearFailedJobsAction,
  pauseQueueAction,
  resumeQueueAction,
} from '../actions';
import type { BullmqMutationKind } from '../_lib/action-types';

interface ConfirmQueueActionModalProps {
  kind: BullmqMutationKind;
  queueName: string;
  /** Required for retry_failed_job; ignored otherwise. */
  jobId?: string;
  /** Optional pre-context (e.g. failed count) shown in the modal body. */
  failedCount?: number;
}

function variant(kind: BullmqMutationKind, queueName: string, jobId?: string) {
  const v: Record<
    BullmqMutationKind,
    {
      action: typeof retryFailedJobAction;
      tone: ConfirmTone;
      trigger: string;
      submit: string;
      pending: string;
      title: string;
      body: string;
    }
  > = {
    retry_failed_job: {
      action: retryFailedJobAction,
      tone: 'blue',
      trigger: 'Retry',
      submit: 'Confirm retry',
      pending: 'Retrying…',
      title: 'Retry failed job',
      body: `Moves job ${jobId ?? '<unknown>'} from the failed state back to the waiting list. The worker will re-attempt it on its normal pickup schedule. Idempotent effects (the orchestrator handlers' per-effect WHERE filters) are safe under retry.`,
    },
    clear_failed_jobs: {
      action: clearFailedJobsAction,
      tone: 'red',
      trigger: 'Clear failed',
      submit: 'Confirm clear failed jobs',
      pending: 'Clearing…',
      title: 'Clear failed jobs (high blast, destructive)',
      body: `Removes ALL failed jobs from queue '${queueName}' on the Redis side. The S121 dead-letter-handler factory has already written audit_log dead_letter rows for these jobs — the forensic trail SURVIVES on the Dead letters tab. Use this when ops has triaged + acknowledged the failures and wants to clear them from the dashboard.`,
    },
    pause_queue: {
      action: pauseQueueAction,
      tone: 'amber',
      trigger: 'Pause',
      submit: 'Confirm pause',
      pending: 'Pausing…',
      title: 'Pause queue',
      body: `Sets the BullMQ meta:paused flag on queue '${queueName}'. Workers stop picking new jobs from the waiting list; in-flight jobs complete normally. Reversible via Resume.`,
    },
    resume_queue: {
      action: resumeQueueAction,
      tone: 'green',
      trigger: 'Resume',
      submit: 'Confirm resume',
      pending: 'Resuming…',
      title: 'Resume queue',
      body: `Clears the BullMQ meta:paused flag on queue '${queueName}'. Workers resume normal pickup from the waiting list.`,
    },
  };
  return v[kind];
}

export function ConfirmQueueActionModal({
  kind,
  queueName,
  jobId,
  failedCount,
}: ConfirmQueueActionModalProps) {
  const v = variant(kind, queueName, jobId);
  const facts: ConfirmFact[] = [{ label: 'Queue', value: queueName }];
  if (jobId !== undefined) facts.push({ label: 'Job ID', value: jobId, breakAll: true });
  if (kind === 'clear_failed_jobs' && failedCount !== undefined) {
    facts.push({ label: 'Failed jobs to clear', value: String(failedCount) });
  }
  return (
    <ConfirmActionModal
      trigger={{ label: v.trigger, tone: v.tone, compact: true }}
      title={v.title}
      body={v.body}
      facts={facts}
      action={v.action}
      hidden={jobId !== undefined ? { queueName, jobId } : { queueName }}
      fields={
        kind === 'clear_failed_jobs'
          ? {
              typed: {
                name: 'confirmationText',
                label: 'Type the queue name to confirm (case-insensitive):',
                expected: queueName,
                caseInsensitive: true,
              },
            }
          : undefined
      }
      submit={{ label: v.submit, pending: v.pending }}
      returnHref="/admin/queues"
      successDetails={(r) =>
        r.kind === 'clear_failed_jobs' &&
        `failedCountBefore: ${r.failedCountBefore} · jobsCleared: ${r.jobsCleared} · durationMs: ${r.durationMs}`
      }
    />
  );
}
