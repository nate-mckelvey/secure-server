/**
 * apps/web/app/admin/scheduler-crons/_components/trigger-cron-modal.tsx
 *
 * S135 Path BL — per-row "Trigger now" modal for the /admin/scheduler-crons
 * mutation surface. Clones the S132 confirm-queue-action-modal.tsx shape
 * (<details>-based modal + useFormState + useFormStatus) with one
 * adaptation: type-to-confirm input renders conditionally on
 * `blastRadius === 'high'` (per the S135 sub-class element 2).
 *
 * Per-blast-radius UX:
 *   - 'none' / 'low'  → plain confirm button. Trigger button is blue/amber.
 *   - 'high'          → type-to-confirm gated input. Trigger button is red.
 *
 * Successful trigger renders ONE of two success blocks:
 *   - 'trigger-now-ok'      → green; shows durationMs.
 *   - 'trigger-now-locked'  → amber; shows secondsRemaining (or unknown).
 *
 * @see apps/web/app/admin/scheduler-crons/actions.ts (consumer)
 * @see apps/web/app/admin/queues/_components/confirm-queue-action-modal.tsx (S132 canonical clone-from)
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import { triggerNowAction } from '../actions';
import type { SerializedActionResult } from '../_lib/action-types';
import type { CronTriggerNowBlastRadius } from '@client/shared';
import { typedConfirmMatches } from '@/lib/typed-confirm';

interface TriggerCronModalProps {
  cronName: string;
  blastRadius: CronTriggerNowBlastRadius;
  /** Human-friendly schedule string for the modal body (e.g. "0 6 * * * America/New_York"). */
  scheduleHint?: string;
}

interface VariantCopy {
  triggerLabel: string;
  triggerClass: string;
  submitClass: string;
  submitLabel: string;
  submitPending: string;
  modalTitle: string;
  modalBody: string;
}

function copyFor(blastRadius: CronTriggerNowBlastRadius, cronName: string): VariantCopy {
  switch (blastRadius) {
    case 'none':
      return {
        triggerLabel: 'Trigger now',
        triggerClass:
          'list-none cursor-pointer px-2 py-1 rounded bg-blue-600 text-white text-xs font-medium hover:bg-blue-700',
        submitClass:
          'px-3 py-1.5 rounded bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 disabled:opacity-50',
        submitLabel: 'Confirm trigger',
        submitPending: 'Triggering…',
        modalTitle: `Trigger '${cronName}' now`,
        modalBody: `Invokes the cron handler against production state immediately. Blast radius: 'none' (stub handler at S134; writes a stub-completion audit row only — no external side-effects). A Redis SETNX mutex prevents double-trigger with the natural tick.`,
      };
    case 'low':
      return {
        triggerLabel: 'Trigger now',
        triggerClass:
          'list-none cursor-pointer px-2 py-1 rounded bg-amber-600 text-white text-xs font-medium hover:bg-amber-700',
        submitClass:
          'px-3 py-1.5 rounded bg-amber-600 text-white text-sm font-medium hover:bg-amber-700 disabled:opacity-50',
        submitLabel: 'Confirm trigger',
        submitPending: 'Triggering…',
        modalTitle: `Trigger '${cronName}' now (low-blast)`,
        modalBody: `Invokes the cron handler against production state immediately. Blast radius: 'low' (DB-side effects only — BullMQ enqueues or DELETEs; no external customer-facing comms). A Redis SETNX mutex prevents double-trigger with the natural tick.`,
      };
    case 'high':
      return {
        triggerLabel: 'Trigger now',
        triggerClass:
          'list-none cursor-pointer px-2 py-1 rounded bg-red-600 text-white text-xs font-medium hover:bg-red-700',
        submitClass:
          'px-3 py-1.5 rounded bg-red-600 text-white text-sm font-medium hover:bg-red-700 disabled:opacity-50',
        submitLabel: 'Confirm trigger',
        submitPending: 'Triggering…',
        modalTitle: `Trigger '${cronName}' now (HIGH BLAST)`,
        modalBody: `Invokes the cron handler against production state immediately. Blast radius: 'high' — this cron sends REAL CUSTOMER EMAILS (CASL/CAN-SPAM frequency-cap exposure on double-trigger). Type the cron name below to confirm. A Redis SETNX mutex prevents double-trigger with the natural tick, but you SHOULD also verify the natural tick hasn't fired in the last few minutes via the audit-log history.`,
      };
  }
}

function requiresTypeConfirm(blastRadius: CronTriggerNowBlastRadius): boolean {
  return blastRadius === 'high';
}

export function TriggerCronModal({ cronName, blastRadius, scheduleHint }: TriggerCronModalProps) {
  const copy = copyFor(blastRadius, cronName);
  return (
    <details className="inline-block">
      <summary className={copy.triggerClass}>{copy.triggerLabel}</summary>
      <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
        <div className="bg-background border rounded-lg shadow-xl max-w-lg w-full p-6">
          <h2 className="text-lg font-semibold mb-2">{copy.modalTitle}</h2>
          <p className="text-sm text-muted-foreground mb-4">{copy.modalBody}</p>
          <div className="bg-muted rounded p-3 text-sm mb-4 space-y-1">
            <div>
              <span className="text-muted-foreground">Cron:</span>{' '}
              <span className="font-mono">{cronName}</span>
            </div>
            <div>
              <span className="text-muted-foreground">Blast radius:</span>{' '}
              <span className="font-mono">{blastRadius}</span>
            </div>
            {scheduleHint && (
              <div>
                <span className="text-muted-foreground">Natural schedule:</span>{' '}
                <span className="font-mono">{scheduleHint}</span>
              </div>
            )}
          </div>
          <ActionForm cronName={cronName} blastRadius={blastRadius} copy={copy} />
        </div>
      </div>
    </details>
  );
}

function ActionForm({
  cronName,
  blastRadius,
  copy,
}: {
  cronName: string;
  blastRadius: CronTriggerNowBlastRadius;
  copy: VariantCopy;
}) {
  const [confirmInput, setConfirmInput] = useState('');
  const [state, formAction] = useFormState(
    (_prev: SerializedActionResult | null, fd: FormData) => triggerNowAction(_prev, fd),
    null
  );

  if (state && state.ok && state.kind === 'trigger-now-ok') {
    return (
      <div className="space-y-3">
        <div className="bg-green-50 border border-green-200 rounded p-3 text-sm text-green-900">
          {state.message}
        </div>
        <div className="bg-muted rounded p-2 text-xs font-mono">
          cronName: {state.cronName} · blastRadius: {state.blastRadius} · durationMs:{' '}
          {state.durationMs}
        </div>
        <div className="flex justify-end">
          <a
            href="/admin/scheduler-crons"
            className="px-3 py-1.5 rounded border text-sm hover:bg-muted"
          >
            Close
          </a>
        </div>
      </div>
    );
  }

  if (state && state.ok && state.kind === 'trigger-now-locked') {
    return (
      <div className="space-y-3">
        <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900">
          {state.message}
        </div>
        <div className="bg-muted rounded p-2 text-xs font-mono">
          cronName: {state.cronName} · secondsRemaining:{' '}
          {state.secondsRemaining !== null ? String(state.secondsRemaining) : 'unknown'}
        </div>
        <div className="flex justify-end">
          <a
            href="/admin/scheduler-crons"
            className="px-3 py-1.5 rounded border text-sm hover:bg-muted"
          >
            Close
          </a>
        </div>
      </div>
    );
  }

  const needsConfirm = requiresTypeConfirm(blastRadius);
  const confirmMatches =
    !needsConfirm || typedConfirmMatches(confirmInput, cronName, { caseInsensitive: true });

  return (
    <form action={formAction} className="space-y-3">
      <input type="hidden" name="cronName" value={cronName} />
      {needsConfirm && (
        <div className="space-y-1">
          <label className="block text-xs text-muted-foreground" htmlFor="typeToConfirm">
            Type the cron name to confirm (case-insensitive):
          </label>
          <input
            id="typeToConfirm"
            name="typeToConfirm"
            type="text"
            value={confirmInput}
            onChange={(e) => setConfirmInput(e.target.value)}
            placeholder={cronName}
            autoComplete="off"
            className="w-full px-2 py-1.5 rounded border text-sm font-mono"
          />
        </div>
      )}
      {state && !state.ok && (
        <div className="bg-red-50 border border-red-200 rounded p-2 text-xs text-red-900">
          <span className="font-mono">{state.name}:</span> {state.message}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <a
          href="/admin/scheduler-crons"
          className="px-3 py-1.5 rounded border text-sm hover:bg-muted"
        >
          Cancel
        </a>
        <ActionSubmit copy={copy} disabled={!confirmMatches} />
      </div>
    </form>
  );
}

function ActionSubmit({ copy, disabled }: { copy: VariantCopy; disabled: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending || disabled} className={copy.submitClass}>
      {pending ? copy.submitPending : copy.submitLabel}
    </button>
  );
}
