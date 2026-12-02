/**
 * apps/web/app/api/health/route.ts
 *
 * Health check endpoint (P0-08).
 * Returns 200 with DB connection check, uptime, git SHA, environment.
 *
 * Used by:
 *   - Deploy workflows (smoke test in deploy-staging.yml + deploy-production.yml)
 *   - External uptime monitor
 *   - Cloudways health check
 *
 * Keep this endpoint cheap. Do NOT add expensive queries here.
 */

import { NextResponse } from 'next/server';

const startedAt = Date.now();

export const dynamic = 'force-dynamic'; // never cache
export const runtime = 'nodejs'; // not edge — needs mysql2

export async function GET() {
  const checks: Record<string, 'ok' | 'fail' | 'skipped'> = {};
  let overall: 'ok' | 'degraded' = 'ok';

  // DB ping (skip if DATABASE_URL not set — early Phase 0)
  if (process.env.DATABASE_URL) {
    try {
      const { db, sql } = await import('@client/db');
      await db.execute(sql`SELECT 1`);
      checks.db = 'ok';
    } catch {
      checks.db = 'fail';
      overall = 'degraded';
    }
  } else {
    checks.db = 'skipped';
  }

  return NextResponse.json(
    {
      status: overall,
      checks,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      gitSha: process.env.GIT_SHA ?? 'unknown',
      environment: process.env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'unknown',
      timestamp: new Date().toISOString(),
    },
    { status: overall === 'ok' ? 200 : 503 }
  );
}
