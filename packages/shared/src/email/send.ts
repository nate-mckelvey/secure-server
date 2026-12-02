/**
 * packages/shared/src/email/send.ts
 *
 * Provider-agnostic outbound email helper. P2-78b / S61; moved here from
 * apps/web/lib/email/send.ts at P2-79 / S63 so the worker + scheduler can
 * call the same singleton (the LinkedIn campaign delivery pattern runs in
 * the worker and dispatches a team-task email to Robert).
 *
 * The transport is chosen at call time from `EMAIL_PROVIDER`:
 *   - `EMAIL_PROVIDER=gmail`  → nodemailer + Gmail App Password (Phase 1 path,
 *                               kept for rollback / local dev)
 *   - `EMAIL_PROVIDER=resend` → @resend/node SDK (Phase 2 path, prod)
 *
 * Every call site uses the same `sendEmail({ to, subject, ... })` shape — no
 * provider knowledge leaks past this module. Adding a third provider later
 * (Postmark, SES, etc.) is a one-new-case-statement change.
 *
 * Reliability contract: `sendEmail` resolves with a discriminated result
 * rather than throwing, so callers can decide whether a delivery failure
 * matters (e.g. security-alerts treats failures as Sentry-only; the
 * P2-79 team-task dispatch treats them as breadcrumb-only because the
 * /admin/team-tasks UI is the canonical reply path and email is convenience
 * — see decisions-log #74). Misconfig (no API key / no transporter) is
 * `{ ok: false, kind: 'misconfigured' }`, distinct from
 * `{ ok: false, kind: 'send-failed', error }`.
 *
 * S170 — Resend send-failed paths additionally fire a uniform
 * `Sentry.captureException` with `tags: { area: 'resend.send_failed' }`
 * per docs/runbooks/resend-api-key-rotation.md §5 (cutover-monitoring
 * contract). Callers retain their own capture surfaces for caller-specific
 * tagging (e.g. mint-and-send-claim.ts adds its own captureMessage with
 * chat_claim context). Resend error bodies are scrubbed of any `re_*`
 * key-prefix material before reaching Sentry per the KEY-MATERIAL-LOGGING
 * footgun (runbook §7). Gmail send-failed paths intentionally do NOT
 * capture here — caller-side handling matches the pre-S170 contract.
 */

// Note: `import 'server-only'` was carried over from the apps/web location
// (S61). It's intentionally NOT applied here in packages/shared because the
// guard's purpose is to prevent Next.js client bundles from including this
// file — packages/shared is server-only by convention (it depends on
// @sentry/node, ioredis, nodemailer, resend), and no Next.js client bundle
// reaches into @client/shared. The guard breaks non-Next.js call sites
// (seed scripts, worker, scheduler) which all run on plain Node and have
// no server-component context. Defense at the apps/web caller side
// (security-alerts.ts has its own `import 'server-only'`) remains intact.
import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import * as Sentry from '@sentry/node';

export type EmailRecipient = string | { address: string; name?: string };

export type SendEmailOptions = {
  /** RFC 5322 recipient list. Strings or {address, name}. */
  to: EmailRecipient | EmailRecipient[];
  /** RFC 5322 reply-to (e.g. `support+task-${id}@mail.example.com`). Optional. */
  replyTo?: EmailRecipient;
  /** Subject line; UTF-8 OK, no length cap enforced here. */
  subject: string;
  /** Plain-text body. At least one of `text`/`html` is required. */
  text?: string;
  /** HTML body. */
  html?: string;
  /**
   * Override the FROM. Defaults to `RESEND_FROM_ADDRESS` for Resend or
   * `"<EMAIL_FROM_NAME>" <GMAIL_SMTP_USER>` for Gmail. Use a category-specific
   * FROM for opt-out / reputation isolation (alerts vs outreach vs testimonial).
   */
  from?: string;
  /**
   * Free-form structured tags forwarded to Resend (no-op for Gmail). Resend
   * exposes these on webhook events so we can attribute a delivered/opened
   * event back to a specific re-engagement campaign or service_order.
   */
  tags?: Record<string, string>;
  /**
   * S120 — Resend idempotency key (passed as the `Idempotency-Key` HTTP
   * header to Resend's `/emails` POST). Resend caches the response for 24h
   * keyed by the idempotency-key, so a retry with the same key returns the
   * prior send's response WITHOUT dispatching a duplicate email. No-op for
   * Gmail (nodemailer has no equivalent — Gmail callers MUST guard at the
   * call-site level instead).
   *
   * Callers SHOULD pass a deterministic-per-retry key derived from the
   * business object identifier (e.g. `team_task_dispatch:order:${orderId}`,
   * `platform_addon:order:${orderId}`, `custom_project:client:${orderId}`).
   * Two distinct sends from the same retry MUST use distinct keys.
   */
  idempotencyKey?: string;
};

export type SendEmailResult =
  | { ok: true; provider: EmailProvider; providerMessageId: string | null }
  | { ok: false; provider: EmailProvider; kind: 'misconfigured'; reason: string }
  | { ok: false; provider: EmailProvider; kind: 'send-failed'; error: unknown };

export type EmailProvider = 'gmail' | 'resend';

const VALID_PROVIDERS: ReadonlySet<EmailProvider> = new Set(['gmail', 'resend']);

/**
 * Resolve which transport to use. Exported so tests can verify the env-var
 * parsing without invoking the SDK.
 *
 * LENIENT resolution — `EMAIL_PROVIDER` unset/invalid always degrades to the
 * Phase-1 `gmail` default. This is the right behavior for dev/local/test (no
 * Resend creds, no prod reputation at stake), but it is DANGEROUS in
 * production: an unset or typo'd `EMAIL_PROVIDER` would SILENTLY fall the
 * whole outbound fleet to Gmail, which ignores the Resend idempotency key
 * (double-send on a crash/retry), is rate-capped (~500/day), and is a
 * different sending reputation. `sendEmail` therefore routes through
 * `resolveEmailProviderStrict` (below), which FAILS LOUD in production rather
 * than falling back silently. This lenient function stays exported as the
 * pure "what provider would the default pick" parser (used by tests + as the
 * building block documenting the historical default).
 *
 * S275 — the strict prod fail-loud guard. See `resolveEmailProviderStrict`.
 */
export function resolveEmailProvider(
  env: Record<string, string | undefined> = process.env
): EmailProvider {
  const raw = (env.EMAIL_PROVIDER ?? 'gmail').toLowerCase().trim();
  if (VALID_PROVIDERS.has(raw as EmailProvider)) return raw as EmailProvider;
  // Unknown values fall back to gmail (least surprising — same as the Phase 1
  // default before EMAIL_PROVIDER existed). Misconfigured-but-reachable beats
  // surprise crash for an observability-only mailer.
  return 'gmail';
}

/**
 * Discriminated result of the production-aware provider resolution.
 * `ok:false` carries a human-readable `reason` that flows into
 * `sendEmail`'s `{ kind:'misconfigured', reason }` result (and into the
 * /admin/production-health Resend probe).
 */
export type EmailProviderResolution =
  | { ok: true; provider: EmailProvider }
  | { ok: false; reason: string };

/**
 * Is this a real production deployment? The fail-loud guard keys off this.
 *
 * `NODE_ENV === 'production'` is the chosen signal because ecosystem.config.js
 * hardcodes `NODE_ENV: 'production'` for ALL THREE prod PM2 processes
 * (client-web, client-worker, client-scheduler) and the literal wins on conflict
 * with the env file (verified live on-box S275 via /proc/<pid>/environ for
 * each running pid). That matters: the worker + scheduler are where the
 * prospect-outreach drafts and the operational email fleet actually send, so
 * a web-only signal would be a half-fix. Pure + env-injectable so tests can
 * drive both branches without touching the real process env.
 */
export function isProductionEmailEnv(
  env: Record<string, string | undefined> = process.env
): boolean {
  return (env.NODE_ENV ?? '').toLowerCase().trim() === 'production';
}

/**
 * Production-aware provider resolution — the fail-loud guard (S275).
 *
 *   - Valid `EMAIL_PROVIDER` (`gmail` | `resend`, case/whitespace-insensitive)
 *     → `{ ok:true, provider }` in EVERY environment. An explicit
 *     `EMAIL_PROVIDER=gmail` in prod is still honored — the deliberate
 *     emergency rollback path (see docs/runbooks/resend-emailing.md §Rollback)
 *     is intentional opt-in, distinct from a silent fallback.
 *   - Unset/invalid `EMAIL_PROVIDER` in a NON-production env → `{ ok:true,
 *     provider:'gmail' }` (the historical lenient default; dev/local/test
 *     unchanged).
 *   - Unset/invalid `EMAIL_PROVIDER` in PRODUCTION → `{ ok:false, reason }`.
 *     `sendEmail` translates this to a non-throwing `misconfigured` result
 *     rather than silently dispatching via Gmail.
 */
export function resolveEmailProviderStrict(
  env: Record<string, string | undefined> = process.env
): EmailProviderResolution {
  const raw = (env.EMAIL_PROVIDER ?? '').toLowerCase().trim();
  if (VALID_PROVIDERS.has(raw as EmailProvider)) {
    return { ok: true, provider: raw as EmailProvider };
  }
  if (isProductionEmailEnv(env)) {
    return {
      ok: false,
      reason: 'EMAIL_PROVIDER unset/invalid in production (refusing silent Gmail fallback)',
    };
  }
  // Non-production: preserve the Phase-1 gmail default for dev/local/test.
  return { ok: true, provider: 'gmail' };
}

// --- Gmail (nodemailer) transport ------------------------------------------

let cachedGmailTransporter: nodemailer.Transporter | null = null;

function getGmailTransporter(
  env: Record<string, string | undefined>
): nodemailer.Transporter | null {
  if (cachedGmailTransporter) return cachedGmailTransporter;
  const user = env.GMAIL_SMTP_USER;
  const pass = env.GMAIL_SMTP_APP_PASSWORD;
  if (!user || !pass) return null;
  cachedGmailTransporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user, pass },
  });
  return cachedGmailTransporter;
}

function renderRecipientForNodemailer(r: EmailRecipient): string {
  return typeof r === 'string' ? r : r.name ? `"${r.name}" <${r.address}>` : r.address;
}

async function sendViaGmail(
  opts: SendEmailOptions,
  env: Record<string, string | undefined>
): Promise<SendEmailResult> {
  const transporter = getGmailTransporter(env);
  if (!transporter) {
    return {
      ok: false,
      provider: 'gmail',
      kind: 'misconfigured',
      reason: 'GMAIL_SMTP_USER / GMAIL_SMTP_APP_PASSWORD not set',
    };
  }
  const from = opts.from ?? `"Client Portal" <${env.GMAIL_SMTP_USER}>`;
  const to = (Array.isArray(opts.to) ? opts.to : [opts.to]).map(renderRecipientForNodemailer);
  try {
    const info = await transporter.sendMail({
      from,
      to,
      replyTo: opts.replyTo ? renderRecipientForNodemailer(opts.replyTo) : undefined,
      subject: opts.subject,
      text: opts.text,
      html: opts.html,
    });
    return {
      ok: true,
      provider: 'gmail',
      providerMessageId: typeof info.messageId === 'string' ? info.messageId : null,
    };
  } catch (error) {
    return { ok: false, provider: 'gmail', kind: 'send-failed', error };
  }
}

// --- Resend transport ------------------------------------------------------

let cachedResendClient: Resend | null = null;

/**
 * Per KEY-MATERIAL-LOGGING footgun (resend-api-key-rotation.md §7): Resend's
 * failure responses sometimes echo the key prefix in error bodies. Scrub any
 * `re_<base62>` substring before the value reaches Sentry / breadcrumbs.
 */
function scrubResendKeyMaterial(s: string): string {
  return s.replace(/re_[A-Za-z0-9_-]{20,}/g, 're_[REDACTED]');
}

function captureResendSendFailureToSentry(err: unknown): void {
  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof err === 'object' && err !== null
        ? JSON.stringify(err)
        : String(err);
  const scrubbed = scrubResendKeyMaterial(rawMessage);
  Sentry.captureException(new Error(`resend send failed: ${scrubbed}`), {
    tags: { area: 'resend.send_failed' },
  });
}

function getResendClient(env: Record<string, string | undefined>): Resend | null {
  if (cachedResendClient) return cachedResendClient;
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) return null;
  cachedResendClient = new Resend(apiKey);
  return cachedResendClient;
}

function renderRecipientForResend(r: EmailRecipient): string {
  // Resend accepts the same `"Name" <email@host>` shape as nodemailer.
  return typeof r === 'string' ? r : r.name ? `${r.name} <${r.address}>` : r.address;
}

async function sendViaResend(
  opts: SendEmailOptions,
  env: Record<string, string | undefined>
): Promise<SendEmailResult> {
  const client = getResendClient(env);
  if (!client) {
    return {
      ok: false,
      provider: 'resend',
      kind: 'misconfigured',
      reason: 'RESEND_API_KEY not set',
    };
  }
  const fromConfigured = opts.from ?? env.RESEND_FROM_ADDRESS;
  if (!fromConfigured) {
    return {
      ok: false,
      provider: 'resend',
      kind: 'misconfigured',
      reason: 'RESEND_FROM_ADDRESS not set and no per-call `from` supplied',
    };
  }
  // Resend requires at least one of `text` or `html`. Surface as misconfig
  // rather than letting the SDK throw an opaque 422 — the call site can fix.
  if (opts.text === undefined && opts.html === undefined) {
    return {
      ok: false,
      provider: 'resend',
      kind: 'misconfigured',
      reason: 'sendEmail called without text or html body',
    };
  }
  const to = (Array.isArray(opts.to) ? opts.to : [opts.to]).map(renderRecipientForResend);
  const tagsArray = opts.tags
    ? Object.entries(opts.tags).map(([name, value]) => ({ name, value }))
    : undefined;
  // The Resend SDK's `CreateEmailOptions` is a discriminated union (one
  // variant per body shape: text/html, react template, or string template).
  // Build the payload via Record<string, unknown> + a final cast so we don't
  // pollute the call site with conditional-spread gymnastics. We've already
  // proven above that at least one of text/html is defined, which is the
  // contract for the non-template variants.
  const payload: Record<string, unknown> = {
    from: fromConfigured,
    to,
    subject: opts.subject,
  };
  if (opts.text !== undefined) payload.text = opts.text;
  if (opts.html !== undefined) payload.html = opts.html;
  if (opts.replyTo !== undefined) payload.replyTo = renderRecipientForResend(opts.replyTo);
  if (tagsArray !== undefined) payload.tags = tagsArray;
  try {
    // The Resend SDK's `emails.send()` returns `{ data, error }` — error is
    // typed but non-throwing in the SDK; we treat both throw and `error`
    // result branches as `send-failed`.
    //
    // S120 — the second arg `RequestOptions` carries `idempotencyKey` which
    // Resend translates to the `Idempotency-Key` HTTP header. When set,
    // identical-key sends within 24h return the cached response rather than
    // dispatching a duplicate email. Defense-in-depth for BullMQ retries.
    const requestOptions = opts.idempotencyKey
      ? ({ idempotencyKey: opts.idempotencyKey } as Parameters<typeof client.emails.send>[1])
      : undefined;
    const result = await client.emails.send(
      payload as unknown as Parameters<typeof client.emails.send>[0],
      requestOptions
    );
    if (result.error) {
      captureResendSendFailureToSentry(result.error);
      return { ok: false, provider: 'resend', kind: 'send-failed', error: result.error };
    }
    return {
      ok: true,
      provider: 'resend',
      providerMessageId: result.data?.id ?? null,
    };
  } catch (error) {
    captureResendSendFailureToSentry(error);
    return { ok: false, provider: 'resend', kind: 'send-failed', error };
  }
}

// --- Public entry point ----------------------------------------------------

/**
 * Send an email via whichever transport is configured by `EMAIL_PROVIDER`.
 * Never throws — returns a discriminated result. See `SendEmailResult`.
 */
export async function sendEmail(
  opts: SendEmailOptions,
  env: Record<string, string | undefined> = process.env
): Promise<SendEmailResult> {
  // S275 — fail loud rather than silently falling the whole fleet to Gmail
  // when EMAIL_PROVIDER is unset/invalid in production. Keeps the never-throws
  // contract: misconfig is a discriminated result the ~50 call sites already
  // handle. The reported `provider` is 'resend' because that is the provider
  // prod is configured to use and is refusing to silently abandon.
  const resolution = resolveEmailProviderStrict(env);
  if (!resolution.ok) {
    return { ok: false, provider: 'resend', kind: 'misconfigured', reason: resolution.reason };
  }
  if (resolution.provider === 'resend') return sendViaResend(opts, env);
  return sendViaGmail(opts, env);
}

/**
 * Test helper: clear the cached transports so a subsequent call picks up
 * fresh env vars. Production never calls this.
 */
export function _resetEmailTransportsForTests(): void {
  cachedGmailTransporter = null;
  cachedResendClient = null;
}
