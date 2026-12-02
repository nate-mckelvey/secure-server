// Auth.js v5 route handlers (P0-11).
// Re-exports GET/POST from the central auth instance at apps/web/auth.ts.
// All sign-in / sign-out / callback / session routes live under /api/auth/*.

import { handlers } from '@/auth';

export const { GET, POST } = handlers;
export const runtime = 'nodejs';
