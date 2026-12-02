/**
 * /login — redirects to the canonical sign-in page, `/auth/signin`.
 *
 * Many people (and many older sites) expect `/login`, so it stays reachable
 * and bridges to `/auth/signin` via Next.js's `redirect()` (a 307).
 *
 * Public route — added to PUBLIC_PREFIXES in middleware.ts.
 */

import { redirect } from 'next/navigation';

// Force this to be a real route handler at the root edge so the middleware
// matcher (which excludes paths with dots) treats it consistently.
export const dynamic = 'force-dynamic';

export default function LegacyLoginRedirect(): never {
  redirect('/auth/signin');
}
