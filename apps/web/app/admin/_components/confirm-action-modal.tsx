/**
 * apps/web/app/admin/_components/confirm-action-modal.tsx
 *
 * The one confirm modal behind every admin mutation button (user actions,
 * queue actions). A `<details>` trigger opens an overlay with the action's
 * copy and facts, then a form whose submit stays disabled until every field
 * it asks for is valid. The Server Action's result replaces the form on
 * success; a refusal is shown above the buttons and the form stays.
 *
 * Fields are a fixed, ordered set (source, reference, password pair, typed
 * confirmation) so the validity rules live in one place. The Server Action
 * re-validates everything; these checks are UX only.
 */

'use client';

import { useState, type ReactNode } from 'react';
import { useFormState, useFormStatus } from 'react-dom';

import { typedConfirmMatches } from '@/lib/typed-confirm';

export type ConfirmTone = 'red' | 'rose' | 'green' | 'amber' | 'blue' | 'slate';

const TONE: Record<ConfirmTone, string> = {
  red: 'bg-red-600 hover:bg-red-700',
  rose: 'bg-rose-700 hover:bg-rose-800',
  green: 'bg-green-600 hover:bg-green-700',
  amber: 'bg-amber-600 hover:bg-amber-700',
  blue: 'bg-blue-600 hover:bg-blue-700',
  slate: 'bg-slate-700 hover:bg-slate-800',
};

type ConfirmActionResult =
  | { ok: true; message: string }
  | { ok: false; name: string; message: string };

export interface ConfirmFields {
  /** `requestSource` select: the recorded basis for the action. */
  source?: { label: string; prompt: string; options: readonly string[] };
  /** `requestReference` free text, at least `minLength` characters after trimming. */
  reference?: { label: string; placeholder: string; minLength: number };
  /** `password` + `passwordConfirm`, which must match. */
  password?: { minLength: number; maxLength: number };
  /** Type `expected` to confirm (trimmed; `caseInsensitive` for loose identifiers). */
  typed?: {
    name: 'typeConfirm' | 'confirmationText';
    label: string;
    expected: string;
    caseInsensitive?: boolean;
    mismatchHint?: string;
  };
}

export interface ConfirmFact {
  label: string;
  value: ReactNode;
  breakAll?: boolean;
}

export interface ConfirmActionModalProps<R extends ConfirmActionResult> {
  trigger: { label: string; tone: ConfirmTone; compact?: boolean };
  title: string;
  body: ReactNode;
  /** Optional amber notice under the body. */
  notice?: ReactNode;
  facts: ConfirmFact[];
  action: (prev: R | null, formData: FormData) => Promise<R>;
  hidden: Record<string, string | number>;
  fields?: ConfirmFields;
  submit: { label: string; pending: string };
  /** Where Cancel and Close go. */
  returnHref: string;
  successDetails?: (result: Extract<R, { ok: true }>) => ReactNode;
  successTone?: (result: Extract<R, { ok: true }>) => 'green' | 'amber';
}

export function ConfirmActionModal<R extends ConfirmActionResult>(
  props: ConfirmActionModalProps<R>
) {
  const { trigger, title, body, notice, facts } = props;
  const triggerSize = trigger.compact ? 'px-2 py-1 text-xs' : 'px-3 py-1.5 text-sm';
  return (
    <details className="inline-block">
      <summary
        className={`list-none cursor-pointer ${triggerSize} rounded ${TONE[trigger.tone]} text-white font-medium`}
      >
        {trigger.label}
      </summary>
      <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
        <div className="bg-background border rounded-lg shadow-xl max-w-lg w-full p-6">
          <h2 className="text-lg font-semibold mb-2">{title}</h2>
          <p className="text-sm text-muted-foreground mb-4">{body}</p>
          {notice && (
            <div className="bg-amber-50 border border-amber-200 rounded p-3 text-sm text-amber-900 mb-4">
              {notice}
            </div>
          )}
          <div className="bg-muted rounded p-3 text-sm mb-4 space-y-1">
            {facts.map((fact) => (
              <div key={fact.label}>
                <span className="text-muted-foreground">{fact.label}:</span>{' '}
                <span className={fact.breakAll ? 'font-mono break-all' : 'font-mono'}>
                  {fact.value}
                </span>
              </div>
            ))}
          </div>
          <ConfirmForm {...props} />
        </div>
      </div>
    </details>
  );
}

function ConfirmForm<R extends ConfirmActionResult>({
  action,
  hidden,
  fields = {},
  submit,
  trigger,
  returnHref,
  successDetails,
  successTone,
}: ConfirmActionModalProps<R>) {
  const [source, setSource] = useState('');
  const [reference, setReference] = useState('');
  const [password, setPassword] = useState('');
  const [passwordConfirm, setPasswordConfirm] = useState('');
  const [typed, setTyped] = useState('');
  const [state, formAction] = useFormState(
    (prev: R | null, fd: FormData) => action(prev, fd),
    null
  );

  if (state && state.ok) {
    const ok = state as Extract<R, { ok: true }>;
    const tone = successTone?.(ok) ?? 'green';
    const details = successDetails?.(ok);
    return (
      <div className="space-y-3">
        <div
          className={`rounded p-3 text-sm ${tone === 'green' ? 'bg-green-50 border border-green-200 text-green-900' : 'bg-amber-50 border border-amber-200 text-amber-900'}`}
        >
          {ok.message}
        </div>
        {details && <div className="bg-muted rounded p-2 text-xs font-mono">{details}</div>}
        <div className="flex justify-end">
          <a href={returnHref} className="px-3 py-1.5 rounded border text-sm hover:bg-muted">
            Close
          </a>
        </div>
      </div>
    );
  }

  const { source: sourceField, reference: referenceField, password: passwordField } = fields;
  const typedField = fields.typed;
  const passwordLongEnough = !passwordField || password.length >= passwordField.minLength;
  const passwordsMatch = password.length > 0 && password === passwordConfirm;
  const typedValid =
    !typedField ||
    typedConfirmMatches(typed, typedField.expected, {
      caseInsensitive: typedField.caseInsensitive,
    });
  const valid =
    (!sourceField || source !== '') &&
    (!referenceField || reference.trim().length >= referenceField.minLength) &&
    (!passwordField ||
      (passwordLongEnough && password.length <= passwordField.maxLength && passwordsMatch)) &&
    typedValid;

  return (
    <form action={formAction} className="space-y-3">
      {Object.entries(hidden).map(([name, value]) => (
        <input key={name} type="hidden" name={name} value={value} />
      ))}
      {sourceField && (
        <Field id="requestSource" label={sourceField.label}>
          <select
            id="requestSource"
            name="requestSource"
            value={source}
            onChange={(e) => setSource(e.target.value)}
            className="w-full px-2 py-1.5 rounded border text-sm bg-background"
          >
            <option value="">{sourceField.prompt}</option>
            {sourceField.options.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </Field>
      )}
      {referenceField && (
        <Field id="requestReference" label={referenceField.label}>
          <input
            id="requestReference"
            name="requestReference"
            type="text"
            value={reference}
            onChange={(e) => setReference(e.target.value)}
            placeholder={referenceField.placeholder}
            autoComplete="off"
            className="w-full px-2 py-1.5 rounded border text-sm font-mono"
          />
        </Field>
      )}
      {passwordField && (
        <>
          <Field
            id="password"
            label={`New password (≥ ${passwordField.minLength} characters):`}
            hint={
              password.length > 0 && !passwordLongEnough
                ? `must be at least ${passwordField.minLength} characters`
                : null
            }
          >
            <input
              id="password"
              name="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="new-password"
              className="w-full px-2 py-1.5 rounded border text-sm font-mono"
            />
          </Field>
          <Field
            id="passwordConfirm"
            label="Confirm password:"
            hint={passwordConfirm.length > 0 && !passwordsMatch ? 'passwords do not match' : null}
          >
            <input
              id="passwordConfirm"
              name="passwordConfirm"
              type="password"
              value={passwordConfirm}
              onChange={(e) => setPasswordConfirm(e.target.value)}
              autoComplete="new-password"
              className="w-full px-2 py-1.5 rounded border text-sm font-mono"
            />
          </Field>
        </>
      )}
      {typedField && (
        <Field
          id={typedField.name}
          label={typedField.label}
          hint={typed.length > 0 && !typedValid ? (typedField.mismatchHint ?? null) : null}
        >
          <input
            id={typedField.name}
            name={typedField.name}
            type="text"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder={typedField.expected}
            autoComplete="off"
            className="w-full px-2 py-1.5 rounded border text-sm font-mono"
          />
        </Field>
      )}
      {state && !state.ok && (
        <div className="bg-red-50 border border-red-200 rounded p-2 text-xs text-red-900">
          <span className="font-mono">{state.name}:</span> {state.message}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <a href={returnHref} className="px-3 py-1.5 rounded border text-sm hover:bg-muted">
          Cancel
        </a>
        <SubmitButton tone={trigger.tone} submit={submit} disabled={!valid} />
      </div>
    </form>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string | null;
  children: ReactNode;
}) {
  return (
    <div className="space-y-1">
      <label className="block text-xs text-muted-foreground" htmlFor={id}>
        {label}
      </label>
      {children}
      {hint && <div className="text-xs text-red-700">{hint}</div>}
    </div>
  );
}

function SubmitButton({
  tone,
  submit,
  disabled,
}: {
  tone: ConfirmTone;
  submit: { label: string; pending: string };
  disabled: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending || disabled}
      className={`px-3 py-1.5 rounded ${TONE[tone]} text-white text-sm font-medium disabled:opacity-50`}
    >
      {pending ? submit.pending : submit.label}
    </button>
  );
}
