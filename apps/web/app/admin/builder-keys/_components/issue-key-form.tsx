/**
 * apps/web/app/admin/builder-keys/_components/issue-key-form.tsx
 *
 * Issue form + the show-once token block. The token only exists in this
 * component's state for the lifetime of the page — reloading loses it, by
 * design.
 */

'use client';

import { useFormState, useFormStatus } from 'react-dom';

import { issueBuilderKeyAction, type IssueBuilderKeyResult } from '../actions';

export interface EligibleBuilder {
  id: number;
  email: string;
  role: string;
}

export function IssueKeyForm({
  eligible,
  mcpUrl,
}: {
  eligible: EligibleBuilder[];
  mcpUrl: string;
}) {
  const [state, formAction] = useFormState<IssueBuilderKeyResult | null, FormData>(
    issueBuilderKeyAction,
    null
  );

  if (state?.ok) {
    return (
      <div className="rounded border border-green-300 bg-green-50 p-4 text-sm">
        <p className="font-medium text-green-900">
          Key #{state.keyId} issued to {state.ownerEmail}. Copy it now — it will not be shown again.
        </p>
        <pre className="mt-3 overflow-x-auto rounded bg-white p-3 font-mono text-xs">
          {state.token}
        </pre>
        <p className="mt-3 text-green-900">Connect from Claude Code:</p>
        <pre className="mt-1 overflow-x-auto rounded bg-white p-3 font-mono text-xs">
          {`claude mcp add --transport http portal-builder ${mcpUrl} --header "Authorization: Bearer ${state.token}"`}
        </pre>
        <p className="mt-2 text-xs text-green-900">Expires {state.expiresAt.slice(0, 10)}.</p>
      </div>
    );
  }

  if (eligible.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        No active founders or builders. Set someone&rsquo;s role to Builder at /admin/users first.
      </p>
    );
  }

  return (
    <form action={formAction} className="flex flex-wrap items-end gap-3">
      <label className="grid gap-1 text-sm">
        <span className="font-medium">Person</span>
        <select name="userId" required className="rounded border px-2 py-1.5">
          {eligible.map((u) => (
            <option key={u.id} value={u.id}>
              {u.email} ({u.role})
            </option>
          ))}
        </select>
      </label>
      <label className="grid gap-1 text-sm">
        <span className="font-medium">Label</span>
        <input
          name="label"
          required
          maxLength={100}
          placeholder="e.g. Alex — Claude Code laptop"
          className="rounded border px-2 py-1.5"
        />
      </label>
      <SubmitButton />
      {state && !state.ok && <p className="w-full text-sm text-red-700">{state.message}</p>}
    </form>
  );
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded bg-gray-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-gray-700 disabled:opacity-50"
    >
      {pending ? 'Issuing…' : 'Issue key'}
    </button>
  );
}
