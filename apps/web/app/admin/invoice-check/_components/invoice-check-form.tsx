'use client';

import { useFormState, useFormStatus } from 'react-dom';

import { checkInvoiceAction, type InvoiceCheckActionResult } from '../actions';

function formatCents(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="rounded bg-gray-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
    >
      {pending ? 'Checking…' : 'Check invoice'}
    </button>
  );
}

export function InvoiceCheckForm() {
  const [state, formAction] = useFormState<InvoiceCheckActionResult | null, FormData>(
    checkInvoiceAction,
    null
  );

  return (
    <div className="space-y-4">
      <form action={formAction} className="space-y-3 text-sm">
        <label className="block">
          <span className="font-medium text-gray-900">Line items</span>
          <textarea
            name="lines"
            required
            rows={6}
            placeholder={'Widget, 3, 12.50\nShipping, 1, 8.99'}
            className="mt-1 block w-full rounded border border-gray-300 p-2 font-mono"
          />
        </label>
        <label className="block">
          <span className="font-medium text-gray-900">Total printed on the invoice</span>
          <input
            name="statedTotal"
            required
            inputMode="decimal"
            placeholder="46.49"
            className="mt-1 block w-48 rounded border border-gray-300 p-2"
          />
        </label>
        <SubmitButton />
      </form>

      {state && !state.ok && (
        <p role="alert" className="text-sm text-red-700">
          {state.message}
        </p>
      )}

      {state?.ok && (
        <div
          role="status"
          className={`rounded-lg border p-4 text-sm ${
            state.result.matches
              ? 'border-green-200 bg-green-50 text-green-900'
              : 'border-amber-200 bg-amber-50 text-amber-900'
          }`}
        >
          <p className="font-medium">
            {state.result.matches
              ? 'The total matches the line items.'
              : `The printed total is off by ${formatCents(state.result.differenceCents)}.`}
          </p>
          <p>
            {state.result.lineCount} line(s) add up to{' '}
            {formatCents(state.result.computedTotalCents)}; the invoice says{' '}
            {formatCents(state.result.statedTotalCents)}.
          </p>
        </div>
      )}
    </div>
  );
}
