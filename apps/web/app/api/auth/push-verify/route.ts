/**
 * apps/web/app/api/auth/push-verify/route.ts
 *
 * S105 — Node-runtime route handler for the push 2FA sign-in verify path.
 * Called by the service worker at apps/web/public/sw-push.js after the user
 * taps a notification button.
 *
 * Request body shape (JSON):
 *   { tappedNumber: number, challengeToken: string }
 *
 * The HMAC-signed challenge cookie scoped to this path is auto-included by
 * the browser; verifyPushAtSignInPath reads it from cookies(). The cookie
 * carries {userId, matchNumber, challengeTokenHash, expiresAtMs} — the
 * caller-supplied tappedNumber must equal the stored matchNumber AND the
 * caller-supplied challengeToken must hash to challengeTokenHash for the
 * verify to succeed.
 *
 * Runtime: node (not edge) because:
 *   - @client/db can't bundle on edge (mysql2)
 *   - Auth.js unstable_update is node-only
 *   - The verify path mutates DB rows (touch_last_used_at)
 *
 * NOT covered by middleware (the matcher excludes /api/auth/*).
 */

import { NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';

import { verifyPushAtSignInPath } from '@/app/account/security/2fa/push/actions';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<NextResponse> {
  let parsed: { tappedNumber?: unknown; challengeToken?: unknown };
  try {
    parsed = (await request.json()) as typeof parsed;
  } catch (err) {
    Sentry.captureException(err, { tags: { area: 'push_verify_route.parse' } });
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

  const result = await verifyPushAtSignInPath({
    tappedNumber,
    challengeTokenPlaintext: parsed.challengeToken,
  });

  const status = result.ok ? 200 : 401;
  return NextResponse.json(result, { status });
}
