/**
 * apps/web/components/workflow-feedback-box.tsx
 *
 * Phase D4 — the feedback box on every workflow result: thumbs up / down,
 * a comment, and "suggest an improvement" (allowed on a good result too).
 * The workflow, version, run, page and the person's role and department are
 * attached server-side, so the person only says what they noticed.
 */

'use client';

import { useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import {
  submitWorkflowFeedbackAction,
  type FeedbackActionResult,
} from '@/app/admin/workflow-feedback/actions';

export function WorkflowFeedbackBox({
  surface,
  runRef,
  pagePath,
}: {
  surface: string;
  runRef?: string;
  pagePath: string;
}) {
  const [state, formAction] = useFormState<FeedbackActionResult | null, FormData>(
    submitWorkflowFeedbackAction,
    null
  );
  const [rating, setRating] = useState<'up' | 'down' | ''>('');

  if (state?.ok) {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-900">
        Thanks — your feedback is in the review queue for this workflow&rsquo;s owner.
      </div>
    );
  }

  return (
    <form action={formAction} className="rounded-lg border border-gray-200 bg-white p-4 text-sm">
      <input type="hidden" name="surface" value={surface} />
      <input type="hidden" name="pagePath" value={pagePath} />
      {runRef && <input type="hidden" name="runRef" value={runRef} />}
      <input type="hidden" name="rating" value={rating} />

      <div className="flex flex-wrap items-center gap-3">
        <span className="font-medium text-gray-900">Was this result right?</span>
        {(['up', 'down'] as const).map((r) => (
          <button
            key={r}
            type="button"
            aria-pressed={rating === r}
            onClick={() => setRating(rating === r ? '' : r)}
            className={`rounded border px-3 py-1 ${
              rating === r
                ? 'border-gray-900 bg-gray-900 text-white'
                : 'border-gray-300 hover:bg-gray-50'
            }`}
          >
            {r === 'up' ? '👍 Yes' : '👎 No'}
          </button>
        ))}
      </div>

      <textarea
        name="comment"
        rows={3}
        maxLength={2000}
        placeholder="What did it miss, or what would make it better?"
        className="mt-3 w-full rounded border border-gray-300 px-2 py-1.5"
      />

      <div className="mt-2 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-gray-700">
          <input type="checkbox" name="isSuggestion" />
          This is a suggestion for improving the workflow
        </label>
        <SubmitButton />
      </div>
      {state && !state.ok && <p className="mt-2 text-red-700">{state.message}</p>}
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded bg-gray-900 px-3 py-1.5 font-medium text-white hover:bg-gray-700 disabled:opacity-50"
    >
      {pending ? 'Sending…' : 'Send feedback'}
    </button>
  );
}
