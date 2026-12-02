/**
 * apps/web/app/admin/queues/_components/confirm-queue-action-modal.test.tsx
 *
 * Characterization of the four queue-action confirm modals (retry, clear
 * failed, pause, resume): what each renders before submit, after success and
 * after a refusal. The form hooks are stubbed so a chosen action result can
 * be rendered.
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const form = vi.hoisted(() => ({ state: null as unknown }));

vi.mock('react-dom', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useFormState: () => [form.state, () => undefined],
  useFormStatus: () => ({ pending: false }),
}));

vi.mock('../actions', () => ({
  retryFailedJobAction: vi.fn(),
  clearFailedJobsAction: vi.fn(),
  pauseQueueAction: vi.fn(),
  resumeQueueAction: vi.fn(),
}));

import type { BullmqMutationKind } from '../_lib/action-types';
import { ConfirmQueueActionModal } from './confirm-queue-action-modal';

// React 18's server renderer cannot serialise a function `action`; Next's own
// React build can. The warning is expected here.
const consoleError = console.error;
vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
  if (String(args[0]).includes('Invalid value for prop') && args[1] === '`action`') return;
  consoleError(...args);
});

const QUEUE = 'cleanup-tokens';

function render(kind: BullmqMutationKind, extra: { jobId?: string; failedCount?: number } = {}) {
  const html = renderToStaticMarkup(
    <ConfirmQueueActionModal kind={kind} queueName={QUEUE} {...extra} />
  );
  const text = html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  return { html, text };
}

const SPECS: Array<{
  kind: BullmqMutationKind;
  extra?: { jobId?: string; failedCount?: number };
  trigger: string;
  tone: string;
  title: string;
  body: string;
  submit: string;
}> = [
  {
    kind: 'retry_failed_job',
    extra: { jobId: 'job-42' },
    trigger: 'Retry',
    tone: 'bg-blue-600',
    title: 'Retry failed job',
    body: 'Moves job job-42 from the failed state back to the waiting list.',
    submit: 'Confirm retry',
  },
  {
    kind: 'clear_failed_jobs',
    extra: { failedCount: 3 },
    trigger: 'Clear failed',
    tone: 'bg-red-600',
    title: 'Clear failed jobs (high blast, destructive)',
    body: `Removes ALL failed jobs from queue '${QUEUE}' on the Redis side.`,
    submit: 'Confirm clear failed jobs',
  },
  {
    kind: 'pause_queue',
    trigger: 'Pause',
    tone: 'bg-amber-600',
    title: 'Pause queue',
    body: `Sets the BullMQ meta:paused flag on queue '${QUEUE}'.`,
    submit: 'Confirm pause',
  },
  {
    kind: 'resume_queue',
    trigger: 'Resume',
    tone: 'bg-green-600',
    title: 'Resume queue',
    body: `Clears the BullMQ meta:paused flag on queue '${QUEUE}'.`,
    submit: 'Confirm resume',
  },
];

beforeEach(() => {
  form.state = null;
});

describe.each(SPECS)('$kind modal', (spec) => {
  it('renders the trigger, copy, facts and form', () => {
    const { html, text } = render(spec.kind, spec.extra);
    const summary = html.match(/<summary class="([^"]*)">([^<]*)<\/summary>/);
    expect(summary?.[2]).toBe(spec.trigger);
    expect(summary?.[1]).toContain(spec.tone);
    expect(summary?.[1]).toContain('text-xs');
    expect(html).toContain(`<h2 class="text-lg font-semibold mb-2">${spec.title}</h2>`);
    expect(text).toContain(spec.body);
    expect(text).toContain(`Queue: ${QUEUE}`);
    expect(html).toContain(`<input type="hidden" name="queueName" value="${QUEUE}"/>`);
    expect(html).toMatch(/<a href="\/admin\/queues"[^>]*>Cancel<\/a>/);
    const button = html.match(/<button type="submit"[^>]*>[^<]*<\/button>/)?.[0] ?? '';
    expect(button).toContain(`>${spec.submit}</button>`);
    expect(button).toContain(spec.tone);
  });

  it('shows the message and a Close link after success', () => {
    form.state = { ok: true, kind: spec.kind, queueName: QUEUE, message: 'Done.' };
    const { html, text } = render(spec.kind, spec.extra);
    expect(text).toContain('Done.');
    expect(html).toMatch(/<a href="\/admin\/queues"[^>]*>Close<\/a>/);
    expect(html).not.toContain('<form');
  });

  it('keeps the form and shows the error after a refusal', () => {
    form.state = { ok: false, name: 'QueueNotFoundError', message: 'No such queue.' };
    const { html, text } = render(spec.kind, spec.extra);
    expect(html).toContain('<form');
    expect(text).toContain('QueueNotFoundError: No such queue.');
  });
});

describe('kind-specific rendering', () => {
  it('retry carries the job id as a fact and a hidden field', () => {
    const { html, text } = render('retry_failed_job', { jobId: 'job-42' });
    expect(text).toContain('Job ID: job-42');
    expect(html).toContain('<input type="hidden" name="jobId" value="job-42"/>');
  });

  it('only clear-failed asks for the queue name, and starts disabled', () => {
    const clear = render('clear_failed_jobs', { failedCount: 3 });
    expect(clear.text).toContain('Failed jobs to clear: 3');
    expect(clear.text).toContain('Type the queue name to confirm (case-insensitive):');
    expect(clear.html).toMatch(/<input id="confirmationText" name="confirmationText" type="text"/);
    expect(clear.html).toContain(`placeholder="${QUEUE}"`);
    expect(clear.html).toMatch(/<button type="submit" disabled=""/);

    for (const kind of ['retry_failed_job', 'pause_queue', 'resume_queue'] as const) {
      const other = render(kind, { jobId: 'job-42', failedCount: 3 });
      expect(other.html, kind).not.toContain('confirmationText');
      expect(other.text, kind).not.toContain('Failed jobs to clear');
      expect(other.html, kind).not.toMatch(/<button type="submit" disabled=""/);
    }
  });

  it('clear-failed shows the counts after success', () => {
    form.state = {
      ok: true,
      kind: 'clear_failed_jobs',
      queueName: QUEUE,
      failedCountBefore: 3,
      jobsCleared: 3,
      durationMs: 12,
      message: 'Cleared.',
    };
    const { text } = render('clear_failed_jobs', { failedCount: 3 });
    expect(text).toContain('failedCountBefore: 3 · jobsCleared: 3 · durationMs: 12');
  });
});
