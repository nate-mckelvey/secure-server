/**
 * apps/web/app/api/turnstile/verify/route.ts
 *
 * Cloudflare Turnstile token verification (P0-13).
 *
 * Phase 0 contract:
 *   POST { token, action? }
 *     → calls https://challenges.cloudflare.com/turnstile/v0/siteverify
 *     → returns { success: true, challenge_ts, hostname, action } on pass
 *     → returns { success: false, errorCodes } on fail (HTTP 400)
 *
 * Future consumers:
 *   - /auth/signin Google OAuth gate (P0-13 follow-up; not wired this session)
 *   - Marketing landing lead-capture forms (P2-109)
 *
 * Excluded from the Auth.js wrapper at the middleware matcher level
 * (apps/web/middleware.ts) — must be reachable pre-authentication.
 */

import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

interface SiteverifyResponse {
  success: boolean;
  'error-codes'?: string[];
  challenge_ts?: string;
  hostname?: string;
  action?: string;
  cdata?: string;
}

export async function POST(req: NextRequest) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) {
    Sentry.captureMessage('TURNSTILE_SECRET_KEY is not set', 'error');
    return NextResponse.json({ success: false, error: 'Server misconfigured' }, { status: 500 });
  }

  let body: { token?: string; action?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  const token = body.token;
  if (!token || typeof token !== 'string') {
    return NextResponse.json({ success: false, error: 'Missing token' }, { status: 400 });
  }

  const remoteip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();

  const params = new URLSearchParams();
  params.set('secret', secret);
  params.set('response', token);
  if (remoteip) params.set('remoteip', remoteip);

  let cf: SiteverifyResponse;
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    cf = (await res.json()) as SiteverifyResponse;
  } catch (err) {
    Sentry.captureException(err, { tags: { component: 'turnstile-verify' } });
    return NextResponse.json(
      { success: false, error: 'Verification request failed' },
      { status: 502 }
    );
  }

  if (!cf.success) {
    Sentry.addBreadcrumb({
      category: 'turnstile-verify',
      level: 'warning',
      message: 'verification failed',
      data: { errorCodes: cf['error-codes'] ?? [] },
    });
    return NextResponse.json(
      { success: false, errorCodes: cf['error-codes'] ?? [] },
      { status: 400 }
    );
  }

  if (body.action && cf.action !== body.action) {
    return NextResponse.json({ success: false, error: 'action mismatch' }, { status: 400 });
  }

  return NextResponse.json({
    success: true,
    challenge_ts: cf.challenge_ts,
    hostname: cf.hostname,
    action: cf.action,
  });
}
