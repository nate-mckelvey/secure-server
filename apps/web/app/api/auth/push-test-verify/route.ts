/**
 * apps/web/app/api/auth/push-test-verify/route.ts
 *
 * S107 — Node-runtime route handler for the push 2FA enrollment-test verify
 * path. Clones the /api/auth/push-verify shape from S105 but routes to
 * verifyPushTestAtEnrollmentAction instead of verifyPushAtSignInPath.
 *
 * Request body shape (JSON):
 *   { tappedNumber: number, challengeToken: string, subscriptionId: number }
 *
 * The HMAC-signed challenge cookie scoped to THIS path is auto-included by
 * the browser; verifyPushTestAtEnrollmentAction reads it from cookies(). The
 * cookie's path scope (/api/auth/push-test-verify) prevents cross-flow cookie
 * poisoning with the sign-in cookie at /api/auth/push-verify
 * (PUSH-CHALLENGE-COOKIE-PATH-SCOPE FOOTGUN).
 *
 * Runtime: node (not edge) — @client/db can't bundle on edge (mysql2).
 *
 * NOT covered by middleware (the matcher excludes /api/auth/*); the action
 * itself calls requireSignedInOrThrowNotSignedIn, so unauthenticated POSTs
 * return 401.
 */

import { NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';

import { verifyPushTestAtEnrollmentAction } from '@/app/account/security/2fa/push/actions';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<NextResponse> {
  let parsed: {
    tappedNumber?: unknown;
    challengeToken?: unknown;
    subscriptionId?: unknown;
  };
  try {
    parsed = (await request.json()) as typeof parsed;
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'push_test_verify_route.parse' } });
    return NextResponse.json(
      { ok: false, name: 'BadRequest', message: 'Invalid JSON' },
      { status: 400 }
    );
  }

  const tappedNumber = Number(parsed.tappedNumber);
  if (!Number.isFinite(tappedNumber) || !Number.isInteger(tappedNumber)) {
    return NextResponse.json(
      { ok: false, name: 'BadRequest', message: 'tappedNumber must be an integer' },
      { status: 400 }
    );
  }
  if (typeof parsed.challengeToken !== 'string' || parsed.challengeToken.length === 0) {
    return NextResponse.json(
      { ok: false, name: 'BadRequest', message: 'challengeToken must be a non-empty string' },
      { status: 400 }
    );
  }
  const subscriptionId = Number(parsed.subscriptionId);
  if (
    !Number.isFinite(subscriptionId) ||
    !Number.isInteger(subscriptionId) ||
    subscriptionId <= 0
  ) {
    return NextResponse.json(
      { ok: false, name: 'BadRequest', message: 'subscriptionId must be a positive integer' },
      { status: 400 }
    );
  }

  const result = await verifyPushTestAtEnrollmentAction({
    tappedNumber,
    challengeTokenPlaintext: parsed.challengeToken,
    subscriptionId,
  });

  const status = result.ok ? 200 : 401;
  return NextResponse.json(result, { status });
}
