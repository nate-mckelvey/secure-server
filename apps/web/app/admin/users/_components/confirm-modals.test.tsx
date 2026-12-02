/**
 * apps/web/app/admin/users/_components/confirm-modals.test.tsx
 *
 * Characterization of the five user-detail confirm modals: everything each
 * one renders before submit, after a successful submit and after a refused
 * one. The form hooks are stubbed so a chosen action result can be
 * rendered; that inputs enable the submit button is covered end to end in
 * e2e/user-actions.e2e.ts.
 */

import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const form = vi.hoisted(() => ({ state: null as unknown }));

vi.mock('react-dom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useFormState: () => [form.state, () => undefined],
  useFormStatus: () => ({ pending: false }),
}));

vi.mock('../actions', () => ({
  forceReauthAction: vi.fn(),
  gdprEraseUserWithCascadeAction: vi.fn(),
  softDeleteUserAction: vi.fn(),
  unsoftDeleteUserAction: vi.fn(),
  adminForceDisable2faAction: vi.fn(),
  adminSetUserPasswordAction: vi.fn(),
}));

import {
  ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES,
  ERASURE_REQUEST_SOURCES,
  REAUTH_REQUEST_SOURCES,
} from '../_lib/action-types';
import { ConfirmForceDisable2faModal } from './confirm-force-disable-2fa-modal';
import { ConfirmForceReauthModal } from './confirm-force-reauth-modal';
import { ConfirmGdprEraseModal } from './confirm-gdpr-erase-modal';
import { ConfirmSetPasswordModal } from './confirm-set-password-modal';
import { ConfirmSoftDeleteModal } from './confirm-soft-delete-modal';

const USER_ID = 7;
const EMAIL = 'subject@example.test';

function render(el: ReactElement): { html: string; text: string } {
  const html = renderToStaticMarkup(el);
  const text = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return { html, text };
}

function submitButton(html: string): string {
  const match = html.match(/<button type="submit"[^>]*>[^<]*<\/button>/);
  expect(match, 'submit button').not.toBeNull();
  return match![0];
}

function optionValues(html: string, selectId: string): string[] {
  const select = html.match(new RegExp(`<select id="${selectId}"[^>]*>(.*?)</select>`))?.[1] ?? '';
  return [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]!);
}

interface Spec {
  name: string;
  element: () => ReactElement;
  trigger: { label: string; tone: string };
  title: string;
  bodySnippet: string;
  facts: string[];
  select?: { label: string; first: string; options: readonly string[] };
  reference?: { label: string; placeholder: string };
  typeConfirm?: { label: string };
  passwords?: boolean;
  submit: { label: string; tone: string };
  success: { result: Record<string, unknown>; shows: string[] };
}

const SPECS: Spec[] = [
  {
    name: 'force re-authentication',
    element: () => <ConfirmForceReauthModal userId={USER_ID} userEmail={EMAIL} />,
    trigger: { label: 'Force re-authentication', tone: 'bg-slate-700' },
    title: 'Force re-authentication (OAuth substrate)',
    bodySnippet: "Invalidates the user's outstanding JWTs",
    facts: [`User: #${USER_ID} · ${EMAIL}`, 'Action kind: force_reauth'],
    select: {
      label: 'Reauth-request source (required):',
      first: '— select a source —',
      options: REAUTH_REQUEST_SOURCES,
    },
    reference: {
      label: 'Reauth-request reference (>=4 chars):',
      placeholder: 'e.g. user reported phone stolen 2026-05-15 via support@example.com',
    },
    submit: { label: 'Force re-authentication', tone: 'bg-slate-700' },
    success: {
      result: {
        ok: true,
        kind: 'force_reauth',
        userId: USER_ID,
        userEmail: EMAIL,
        previousBumpedAt: null,
        newBumpedAt: '2026-10-29T00:00:00.000Z',
        requestSource: 'ops_request',
        message: 'Sessions revoked.',
      },
      shows: [
        'Sessions revoked.',
        'previousBumpedAt: never',
        'newBumpedAt: 2026-10-29T00:00:00.000Z',
        'requestSource: ops_request',
      ],
    },
  },
  {
    name: 'GDPR erasure',
    element: () => <ConfirmGdprEraseModal userId={USER_ID} userEmail={EMAIL} />,
    trigger: { label: 'GDPR full erasure (cascade)', tone: 'bg-rose-700' },
    title: 'GDPR Article 17 / CCPA §1798.105 full erasure',
    bodySnippet: 'Enqueues a BullMQ cascade for the regulated-data effects.',
    facts: [`User: #${USER_ID} · ${EMAIL}`, 'Cascade kind: gdpr_erase_with_cascade'],
    select: {
      label: 'Erasure-request source (required):',
      first: '— select a source —',
      options: ERASURE_REQUEST_SOURCES,
    },
    reference: {
      label: 'Erasure-request reference (>=4 chars):',
      placeholder:
        'e.g. user emailed support@example.com 2026-05-15 requesting GDPR Art 17 erasure',
    },
    submit: { label: 'GDPR full erasure (with cascade)', tone: 'bg-rose-700' },
    success: {
      result: {
        ok: true,
        kind: 'gdpr_erase_with_cascade',
        userId: USER_ID,
        confirmedSubjectEmail: EMAIL,
        requestSource: 'gdpr_erasure',
        idempotencyKey: 'idem-1',
        cascadeEnqueued: true,
        cascadeJobId: 'job-9',
        message: 'Cascade enqueued.',
      },
      shows: [
        'Cascade enqueued.',
        'idempotencyKey: idem-1',
        'cascadeJobId: job-9',
        'requestSource: gdpr_erasure',
      ],
    },
  },
  {
    name: 'soft delete',
    element: () => (
      <ConfirmSoftDeleteModal userId={USER_ID} userEmail={EMAIL} transitionKind="soft_delete" />
    ),
    trigger: { label: 'Soft-delete user', tone: 'bg-red-600' },
    title: 'Record user soft-delete (GDPR Art. 17 / CCPA §1798.105 forensic trail)',
    bodySnippet: 'Records an account-state soft-delete for this user',
    facts: [`User: #${USER_ID} · ${EMAIL}`, 'Transition: soft_delete'],
    select: {
      label: 'Erasure-request source (required):',
      first: '— select a source —',
      options: ERASURE_REQUEST_SOURCES,
    },
    reference: {
      label: 'Erasure-request reference (>=4 chars):',
      placeholder: 'e.g. user emailed support@example.com 2026-05-15 requesting GDPR erasure',
    },
    submit: { label: 'Record soft-delete', tone: 'bg-red-600' },
    success: {
      result: {
        ok: true,
        kind: 'soft_delete_transition',
        transitionKind: 'soft_delete',
        userId: USER_ID,
        fromDeletedAt: null,
        toDeletedAt: '2026-10-29T00:00:00.000Z',
        requestSource: 'user_request',
        message: 'User soft-deleted.',
      },
      shows: ['User soft-deleted.'],
    },
  },
  {
    name: 'un-soft-delete',
    element: () => (
      <ConfirmSoftDeleteModal userId={USER_ID} userEmail={EMAIL} transitionKind="un_soft_delete" />
    ),
    trigger: { label: 'Un-soft-delete user', tone: 'bg-green-600' },
    title: 'Record user un-soft-delete (restore sign-in access)',
    bodySnippet: 'Restores account-state for this user',
    facts: [`User: #${USER_ID} · ${EMAIL}`, 'Transition: un_soft_delete'],
    select: {
      label: 'Erasure-request source (required):',
      first: '— select a source —',
      options: ERASURE_REQUEST_SOURCES,
    },
    reference: {
      label: 'Restore reference (>=4 chars):',
      placeholder: 'e.g. user emailed support@example.com 2026-05-15 requesting account restore',
    },
    submit: { label: 'Record restore', tone: 'bg-green-600' },
    success: {
      result: {
        ok: true,
        kind: 'soft_delete_transition',
        transitionKind: 'un_soft_delete',
        userId: USER_ID,
        fromDeletedAt: '2026-10-29T00:00:00.000Z',
        toDeletedAt: null,
        requestSource: 'user_request',
        message: 'User restored.',
      },
      shows: ['User restored.'],
    },
  },
  {
    name: 'force-disable 2FA',
    element: () => <ConfirmForceDisable2faModal userId={USER_ID} userEmail={EMAIL} />,
    trigger: { label: 'Force-disable 2FA', tone: 'bg-red-600' },
    title: 'Force-disable 2FA (support escape hatch)',
    bodySnippet: 'Drops the user from 2-factor to 1-factor',
    facts: [`User: #${USER_ID} · ${EMAIL}`, 'Action kind: admin_force_disable_2fa'],
    select: {
      label: 'Force-disable 2FA basis (required):',
      first: '— select a basis —',
      options: ADMIN_FORCE_DISABLE_2FA_REQUEST_SOURCES,
    },
    reference: {
      label: 'Reference (>=4 chars):',
      placeholder: 'e.g. user emailed support 2026-05-17 — phone stolen, codes lost',
    },
    typeConfirm: { label: 'Type the subject email to confirm (case-sensitive exact match):' },
    submit: { label: 'Force-disable 2FA', tone: 'bg-red-600' },
    success: {
      result: {
        ok: true,
        kind: 'admin_force_disable_2fa',
        userId: USER_ID,
        userEmail: EMAIL,
        previousTwoFactorEnabledAt: '2026-01-01T00:00:00.000Z',
        deletedRecoveryCodes: 8,
        requestSource: 'support_ticket',
        message: '2FA disabled.',
      },
      shows: [
        '2FA disabled.',
        'previousTwoFactorEnabledAt: 2026-01-01T00:00:00.000Z',
        'deletedRecoveryCodes: 8',
        'requestSource: support_ticket',
      ],
    },
  },
  {
    name: 'set password',
    element: () => (
      <ConfirmSetPasswordModal userId={USER_ID} userEmail={EMAIL} credentialsLoginEnabled />
    ),
    trigger: { label: 'Set / change password', tone: 'bg-slate-700' },
    title: 'Set / change password',
    bodySnippet: 'Stages a bcrypt password in user_credentials',
    facts: [`User: #${USER_ID} · ${EMAIL}`, 'Action kind: admin_set_password'],
    typeConfirm: { label: 'Type the subject email to confirm (case-sensitive exact match):' },
    passwords: true,
    submit: { label: 'Set password', tone: 'bg-slate-700' },
    success: {
      result: {
        ok: true,
        kind: 'admin_set_password',
        userId: USER_ID,
        userEmail: EMAIL,
        credentialCreated: true,
        outstandingResetTokensExpired: 0,
        credentialsLoginEnabled: true,
        message: 'Password set.',
      },
      shows: [
        'Password set.',
        'credentialCreated: true',
        'outstandingResetTokensExpired: 0',
        'credentialsLoginEnabled: true',
      ],
    },
  },
];

// React 18's server renderer cannot serialise a function `action`; Next's own
// React build can. The warning is expected here.
const consoleError = console.error;
vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
  if (String(args[0]).includes('Invalid value for prop') && args[1] === '`action`') return;
  consoleError(...args);
});

beforeEach(() => {
  form.state = null;
});

describe.each(SPECS)('$name modal', (spec) => {
  it('renders the trigger, title, body and facts', () => {
    const { html, text } = render(spec.element());
    const summary = html.match(/<summary class="([^"]*)">([^<]*)<\/summary>/);
    expect(summary?.[2]).toBe(spec.trigger.label);
    expect(summary?.[1]).toContain(spec.trigger.tone);
    expect(html).toMatch(/^<details class="inline-block">/);
    expect(html).toContain('fixed inset-0 z-50 bg-black/60');
    expect(text).toContain(spec.title);
    expect(html).toMatch(new RegExp(`<h2[^>]*>${spec.title.replace(/[()/§.]/g, '.')}</h2>`));
    expect(text).toContain(spec.bodySnippet);
    for (const fact of spec.facts) expect(text).toContain(fact);
  });

  it('renders the form fields with the submit button disabled', () => {
    const { html, text } = render(spec.element());
    expect(html).toContain(`<input type="hidden" name="userId" value="${USER_ID}"/>`);

    if (spec.select) {
      expect(text).toContain(spec.select.label);
      expect(html).toContain('name="requestSource"');
      expect(optionValues(html, 'requestSource')).toEqual(['', ...spec.select.options]);
      expect(text).toContain(spec.select.first);
    } else {
      expect(html).not.toContain('name="requestSource"');
    }

    if (spec.reference) {
      expect(text).toContain(spec.reference.label);
      expect(html).toMatch(/<input id="requestReference" name="requestReference" type="text"/);
      expect(html).toContain(`placeholder="${spec.reference.placeholder}"`);
    } else {
      expect(html).not.toContain('name="requestReference"');
    }

    if (spec.typeConfirm) {
      expect(text).toContain(spec.typeConfirm.label);
      expect(html).toMatch(/<input id="typeConfirm" name="typeConfirm" type="text"/);
      expect(html).toContain(`placeholder="${EMAIL}"`);
    } else {
      expect(html).not.toContain('name="typeConfirm"');
    }

    if (spec.passwords) {
      expect(html).toMatch(/<input id="password" name="password" type="password"/);
      expect(html).toMatch(/<input id="passwordConfirm" name="passwordConfirm" type="password"/);
      expect(text).toContain('New password (≥ 8 characters):');
      expect(text).toContain('Confirm password:');
    }

    expect(html).toContain(`<a href="/admin/users/${USER_ID}"`);
    expect(text).toContain('Cancel');
    const button = submitButton(html);
    expect(button).toContain('disabled=""');
    expect(button).toContain(spec.submit.tone);
    expect(button).toContain(`>${spec.submit.label}</button>`);
  });

  it('shows the result and a Close link after a successful submit', () => {
    form.state = spec.success.result;
    const { html, text } = render(spec.element());
    for (const line of spec.success.shows) expect(text).toContain(line);
    expect(html).toContain('bg-green-50');
    expect(html).toMatch(new RegExp(`<a href="/admin/users/${USER_ID}"[^>]*>Close</a>`));
    expect(html).not.toContain('<form');
  });

  it('keeps the form and shows the error after a refused submit', () => {
    form.state = { ok: false, name: 'UserNotFoundError', message: 'No such user.' };
    const { html, text } = render(spec.element());
    expect(html).toContain('<form');
    expect(text).toContain('UserNotFoundError: No such user.');
    expect(html).toContain('bg-red-50 border border-red-200');
  });
});

describe('modal-specific rendering', () => {
  it('GDPR erasure shows an amber result when the cascade was not enqueued', () => {
    form.state = {
      ...SPECS[1]!.success.result,
      cascadeEnqueued: false,
      cascadeJobId: null,
      message: 'Queue unavailable.',
    };
    const { html, text } = render(SPECS[1]!.element());
    expect(html).toContain('bg-amber-50');
    expect(html).not.toContain('bg-green-50');
    expect(text).not.toContain('cascadeJobId');
  });

  it('set password warns when credentials sign-in is off', () => {
    const off = render(
      <ConfirmSetPasswordModal userId={USER_ID} userEmail={EMAIL} credentialsLoginEnabled={false} />
    );
    expect(off.text).toContain('Credentials login is currently OFF');
    const on = render(SPECS[5]!.element());
    expect(on.text).not.toContain('Credentials login is currently OFF');
  });
});
