/**
 * packages/shared/src/email/send.test.ts
 *
 * Unit tests for the provider-agnostic sendEmail helper (P2-78b / S61;
 * relocated to packages/shared at P2-79 / S63 — see send.ts header).
 *
 * Mocks `resend` + `nodemailer` so we can drive both transports without
 * making network calls. Verifies:
 *   - resolveEmailProvider env parsing (incl. fallback for unknown values)
 *   - S275 — isProductionEmailEnv + resolveEmailProviderStrict prod fail-loud
 *     guard (prod+unset/invalid → misconfigured; explicit gmail rollback still
 *     honored; dev/local/test keep the historical gmail default) + sendEmail
 *     refuses the silent Gmail fallback in production
 *   - Resend happy path (returns providerMessageId)
 *   - Resend misconfig (no api key / no from / no body) → kind='misconfigured'
 *   - Resend SDK `{ error }` return branch → kind='send-failed'
 *   - Resend SDK throw branch → kind='send-failed'
 *   - S170 — Resend send-failed paths fire Sentry.captureException with
 *     tags: { area: 'resend.send_failed' } (cutover-monitoring contract)
 *   - S170 — captured Sentry message scrubs re_<token> key material per
 *     the KEY-MATERIAL-LOGGING footgun (resend-api-key-rotation.md §7)
 *   - Gmail happy path (returns providerMessageId)
 *   - Gmail misconfig (no creds) → kind='misconfigured'
 *   - Gmail throw → kind='send-failed'
 *   - Resend forwards tags + reply_to + html as expected by the SDK
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';

// vi.mock factories are hoisted above all `const` declarations at file
// scope. To share mock functions between the factory and the test bodies
// we hoist their declaration too via vi.hoisted() — the canonical vitest
// pattern for this.
const {
  resendSendMock,
  ResendCtorMock,
  nodemailerSendMailMock,
  nodemailerCreateTransportMock,
  sentryCaptureExceptionMock,
} = vi.hoisted(() => {
  const resendSendMock = vi.fn();
  const ResendCtorMock = vi.fn(() => ({ emails: { send: resendSendMock } }));
  const nodemailerSendMailMock = vi.fn();
  const nodemailerCreateTransportMock = vi.fn(() => ({ sendMail: nodemailerSendMailMock }));
  const sentryCaptureExceptionMock = vi.fn();
  return {
    resendSendMock,
    ResendCtorMock,
    nodemailerSendMailMock,
    nodemailerCreateTransportMock,
    sentryCaptureExceptionMock,
  };
});

vi.mock('resend', () => ({ Resend: ResendCtorMock }));
vi.mock('nodemailer', () => ({ default: { createTransport: nodemailerCreateTransportMock } }));
vi.mock('@sentry/node', () => ({ captureException: sentryCaptureExceptionMock }));

import {
  _resetEmailTransportsForTests,
  isProductionEmailEnv,
  resolveEmailProvider,
  resolveEmailProviderStrict,
  sendEmail,
} from './send';

beforeEach(() => {
  resendSendMock.mockReset();
  (ResendCtorMock as unknown as Mock).mockClear();
  nodemailerSendMailMock.mockReset();
  nodemailerCreateTransportMock.mockClear();
  sentryCaptureExceptionMock.mockReset();
  _resetEmailTransportsForTests();
});

describe('resolveEmailProvider', () => {
  it('returns the value when it is "gmail"', () => {
    expect(resolveEmailProvider({ EMAIL_PROVIDER: 'gmail' })).toBe('gmail');
  });

  it('returns the value when it is "resend"', () => {
    expect(resolveEmailProvider({ EMAIL_PROVIDER: 'resend' })).toBe('resend');
  });

  it('is case-insensitive and tolerates surrounding whitespace', () => {
    expect(resolveEmailProvider({ EMAIL_PROVIDER: '  RESEND ' })).toBe('resend');
  });

  it('falls back to gmail when EMAIL_PROVIDER is unset', () => {
    expect(resolveEmailProvider({})).toBe('gmail');
  });

  it('falls back to gmail for unknown values rather than throwing', () => {
    expect(resolveEmailProvider({ EMAIL_PROVIDER: 'mailgun' })).toBe('gmail');
  });
});

describe('isProductionEmailEnv (S275)', () => {
  it('is true when NODE_ENV is exactly "production"', () => {
    expect(isProductionEmailEnv({ NODE_ENV: 'production' })).toBe(true);
  });

  it('is case-insensitive and tolerates surrounding whitespace', () => {
    expect(isProductionEmailEnv({ NODE_ENV: '  Production ' })).toBe(true);
  });

  it('is false for non-production / unset NODE_ENV', () => {
    expect(isProductionEmailEnv({ NODE_ENV: 'development' })).toBe(false);
    expect(isProductionEmailEnv({ NODE_ENV: 'test' })).toBe(false);
    expect(isProductionEmailEnv({})).toBe(false);
  });
});

describe('resolveEmailProviderStrict (S275 fail-loud prod guard)', () => {
  it('PROD + unset EMAIL_PROVIDER → not ok (refuses silent gmail fallback)', () => {
    const r = resolveEmailProviderStrict({ NODE_ENV: 'production' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('refusing silent Gmail fallback');
  });

  it('PROD + invalid EMAIL_PROVIDER → not ok', () => {
    const r = resolveEmailProviderStrict({ NODE_ENV: 'production', EMAIL_PROVIDER: 'mailgun' });
    expect(r.ok).toBe(false);
  });

  it('PROD + resend → ok with provider=resend', () => {
    expect(
      resolveEmailProviderStrict({ NODE_ENV: 'production', EMAIL_PROVIDER: 'resend' })
    ).toEqual({ ok: true, provider: 'resend' });
  });

  it('PROD + explicit gmail → ok with provider=gmail (deliberate rollback opt-in honored)', () => {
    expect(resolveEmailProviderStrict({ NODE_ENV: 'production', EMAIL_PROVIDER: 'gmail' })).toEqual(
      {
        ok: true,
        provider: 'gmail',
      }
    );
  });

  it('PROD + case/whitespace resend → ok with provider=resend', () => {
    expect(
      resolveEmailProviderStrict({ NODE_ENV: 'production', EMAIL_PROVIDER: '  RESEND ' })
    ).toEqual({ ok: true, provider: 'resend' });
  });

  it('NON-PROD + unset → ok with the historical gmail default (dev/local/test unchanged)', () => {
    expect(resolveEmailProviderStrict({ NODE_ENV: 'development' })).toEqual({
      ok: true,
      provider: 'gmail',
    });
    expect(resolveEmailProviderStrict({})).toEqual({ ok: true, provider: 'gmail' });
  });

  it('NON-PROD + invalid → ok with gmail default (no fail-loud outside prod)', () => {
    expect(resolveEmailProviderStrict({ EMAIL_PROVIDER: 'mailgun' })).toEqual({
      ok: true,
      provider: 'gmail',
    });
  });
});

describe('sendEmail — S275 production fail-loud guard', () => {
  it('PROD + unset EMAIL_PROVIDER → misconfigured, NEVER dispatches via gmail', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        NODE_ENV: 'production',
        // EMAIL_PROVIDER intentionally unset; gmail creds present to prove the
        // guard fires BEFORE the silent gmail fallback could engage.
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'misconfigured' });
    if (!result.ok && result.kind === 'misconfigured') {
      expect(result.reason).toContain('refusing silent Gmail fallback');
    }
    expect(nodemailerSendMailMock).not.toHaveBeenCalled();
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it('PROD + invalid EMAIL_PROVIDER → misconfigured, no transport called', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        NODE_ENV: 'production',
        EMAIL_PROVIDER: 'mailgun',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'misconfigured' });
    expect(nodemailerSendMailMock).not.toHaveBeenCalled();
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it('PROD + resend → dispatches via Resend', async () => {
    resendSendMock.mockResolvedValueOnce({ data: { id: 're_ok' }, error: null });
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        NODE_ENV: 'production',
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(result).toEqual({ ok: true, provider: 'resend', providerMessageId: 're_ok' });
    expect(resendSendMock).toHaveBeenCalledTimes(1);
  });

  it('PROD + explicit gmail → dispatches via Gmail (deliberate rollback opt-in honored)', async () => {
    nodemailerSendMailMock.mockResolvedValueOnce({ messageId: '<rollback@gmail>' });
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        NODE_ENV: 'production',
        EMAIL_PROVIDER: 'gmail',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(result).toEqual({ ok: true, provider: 'gmail', providerMessageId: '<rollback@gmail>' });
    expect(nodemailerSendMailMock).toHaveBeenCalledTimes(1);
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it('NON-PROD + unset → still defaults to Gmail (dev/local behavior unchanged)', async () => {
    nodemailerSendMailMock.mockResolvedValueOnce({ messageId: '<dev@gmail>' });
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        NODE_ENV: 'development',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(result).toEqual({ ok: true, provider: 'gmail', providerMessageId: '<dev@gmail>' });
    expect(nodemailerSendMailMock).toHaveBeenCalledTimes(1);
  });
});

describe('sendEmail — Resend transport', () => {
  it('returns ok=true and the SDK message id on success', async () => {
    resendSendMock.mockResolvedValueOnce({ data: { id: 're_abc123' }, error: null });
    const result = await sendEmail(
      {
        to: 'alex@example.com',
        subject: 'hi',
        text: 'body',
        tags: { category: 'security-alert', severity: 'high' },
      },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'noreply@mail.portal.example.com',
      }
    );
    expect(result).toEqual({ ok: true, provider: 'resend', providerMessageId: 're_abc123' });
    expect(resendSendMock).toHaveBeenCalledTimes(1);
    const callArg = resendSendMock.mock.calls[0]![0];
    expect(callArg.from).toBe('noreply@mail.portal.example.com');
    expect(callArg.to).toEqual(['alex@example.com']);
    expect(callArg.subject).toBe('hi');
    expect(callArg.text).toBe('body');
    expect(callArg.tags).toEqual([
      { name: 'category', value: 'security-alert' },
      { name: 'severity', value: 'high' },
    ]);
  });

  it('returns misconfigured when RESEND_API_KEY is not set', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      { EMAIL_PROVIDER: 'resend', RESEND_FROM_ADDRESS: 'a@b' }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'misconfigured' });
  });

  it('returns misconfigured when no RESEND_FROM_ADDRESS and no per-call from', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_key' }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'misconfigured' });
  });

  it('uses the per-call from override when supplied (no env FROM needed)', async () => {
    resendSendMock.mockResolvedValueOnce({ data: { id: 're_x' }, error: null });
    const result = await sendEmail(
      {
        to: 'alex@example.com',
        subject: 'hi',
        text: 'body',
        from: '"Alerts" <alerts@mail.portal.example.com>',
      },
      { EMAIL_PROVIDER: 'resend', RESEND_API_KEY: 're_key' }
    );
    expect(result.ok).toBe(true);
    expect(resendSendMock.mock.calls[0]![0].from).toBe('"Alerts" <alerts@mail.portal.example.com>');
  });

  it('returns misconfigured when neither text nor html supplied', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'misconfigured' });
    expect(resendSendMock).not.toHaveBeenCalled();
  });

  it('returns send-failed when the SDK returns { error: ... }', async () => {
    resendSendMock.mockResolvedValueOnce({
      data: null,
      error: { name: 'validation_error', message: 'invalid recipient' },
    });
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'send-failed' });
  });

  it('returns send-failed when the SDK throws', async () => {
    resendSendMock.mockRejectedValueOnce(new Error('connect ECONNRESET'));
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(result).toMatchObject({ ok: false, provider: 'resend', kind: 'send-failed' });
  });

  it('fires Sentry.captureException with area=resend.send_failed on SDK { error } branch (S170)', async () => {
    resendSendMock.mockResolvedValueOnce({
      data: null,
      error: { name: 'validation_error', message: 'invalid recipient' },
    });
    await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(sentryCaptureExceptionMock).toHaveBeenCalledTimes(1);
    const [errArg, ctxArg] = sentryCaptureExceptionMock.mock.calls[0]!;
    expect(errArg).toBeInstanceOf(Error);
    expect((errArg as Error).message).toContain('resend send failed');
    expect(ctxArg).toMatchObject({ tags: { area: 'resend.send_failed' } });
  });

  it('fires Sentry.captureException with area=resend.send_failed on SDK throw branch (S170)', async () => {
    resendSendMock.mockRejectedValueOnce(new Error('connect ECONNRESET'));
    await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(sentryCaptureExceptionMock).toHaveBeenCalledTimes(1);
    const ctxArg = sentryCaptureExceptionMock.mock.calls[0]![1];
    expect(ctxArg).toMatchObject({ tags: { area: 'resend.send_failed' } });
  });

  it('scrubs re_<token> key material from the Sentry-captured message per KEY-MATERIAL-LOGGING footgun (S170)', async () => {
    resendSendMock.mockRejectedValueOnce(
      new Error('upstream rejected key re_AAAAAAAAAAAAAAAAAAAAAAAA: invalid')
    );
    await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(sentryCaptureExceptionMock).toHaveBeenCalledTimes(1);
    const errArg = sentryCaptureExceptionMock.mock.calls[0]![0];
    expect((errArg as Error).message).toContain('re_[REDACTED]');
    expect((errArg as Error).message).not.toContain('re_AAAAAAAAAAAAAAAAAAAAAAAA');
  });

  it('does NOT fire Sentry.captureException on Resend happy path (S170)', async () => {
    resendSendMock.mockResolvedValueOnce({ data: { id: 're_abc' }, error: null });
    await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    expect(sentryCaptureExceptionMock).not.toHaveBeenCalled();
  });

  it('does NOT fire Sentry.captureException on Resend misconfigured path (S170)', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      { EMAIL_PROVIDER: 'resend', RESEND_FROM_ADDRESS: 'a@b' }
    );
    expect(result.ok).toBe(false);
    expect(sentryCaptureExceptionMock).not.toHaveBeenCalled();
  });

  it('forwards reply_to and html when supplied', async () => {
    resendSendMock.mockResolvedValueOnce({ data: { id: 're_y' }, error: null });
    await sendEmail(
      {
        to: { address: 'alex@example.com', name: 'Alex' },
        replyTo: 'client+task-99@mail.portal.example.com',
        subject: 'hi',
        text: 'plain',
        html: '<b>html</b>',
      },
      {
        EMAIL_PROVIDER: 'resend',
        RESEND_API_KEY: 're_key',
        RESEND_FROM_ADDRESS: 'a@b',
      }
    );
    const call = resendSendMock.mock.calls[0]![0];
    expect(call.to).toEqual(['Alex <alex@example.com>']);
    expect(call.replyTo).toBe('client+task-99@mail.portal.example.com');
    expect(call.html).toBe('<b>html</b>');
  });
});

describe('sendEmail — Gmail transport', () => {
  it('returns ok=true and the messageId on success', async () => {
    nodemailerSendMailMock.mockResolvedValueOnce({ messageId: '<abc@gmail>' });
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'gmail',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(result).toEqual({ ok: true, provider: 'gmail', providerMessageId: '<abc@gmail>' });
    expect(nodemailerCreateTransportMock).toHaveBeenCalledTimes(1);
  });

  it('returns misconfigured when SMTP creds are missing', async () => {
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      { EMAIL_PROVIDER: 'gmail' }
    );
    expect(result).toMatchObject({ ok: false, provider: 'gmail', kind: 'misconfigured' });
    expect(nodemailerSendMailMock).not.toHaveBeenCalled();
  });

  it('returns send-failed when nodemailer throws', async () => {
    nodemailerSendMailMock.mockRejectedValueOnce(new Error('smtp 535'));
    const result = await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'gmail',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(result).toMatchObject({ ok: false, provider: 'gmail', kind: 'send-failed' });
  });

  it('does NOT fire Sentry.captureException on Gmail send-failed (caller-controlled per pre-S170 contract)', async () => {
    nodemailerSendMailMock.mockRejectedValueOnce(new Error('smtp 535'));
    await sendEmail(
      { to: 'alex@example.com', subject: 'hi', text: 'body' },
      {
        EMAIL_PROVIDER: 'gmail',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(sentryCaptureExceptionMock).not.toHaveBeenCalled();
  });

  it('renders {address, name} recipients in the nodemailer "Name <addr>" form', async () => {
    nodemailerSendMailMock.mockResolvedValueOnce({ messageId: '<xyz@gmail>' });
    await sendEmail(
      {
        to: { address: 'alex@example.com', name: 'Alex' },
        subject: 'hi',
        text: 'body',
      },
      {
        EMAIL_PROVIDER: 'gmail',
        GMAIL_SMTP_USER: 'mailer@example.com',
        GMAIL_SMTP_APP_PASSWORD: 'xxxx',
      }
    );
    expect(nodemailerSendMailMock.mock.calls[0]![0].to).toEqual(['"Alex" <alex@example.com>']);
  });
});
