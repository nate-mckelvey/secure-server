/**
 * apps/web/lib/agent-tools/bearer.ts
 *
 * S42 / Path AB (PR #2) — bearer-token verification for the /api/mcp/
 * route. DevJock's "MCP Credentials" UI sends `Authorization: Bearer <token>`
 * on every JSON-RPC call to our MCP server. We verify the token against
 * the CLIENT_MCP_BEARER_TOKEN env var via constant-time compare.
 *
 * Why bearer:
 *   - DevJock's MCP credential UI is bearer-only (Auth Type: API Key,
 *     Header Prefix: Bearer).
 *   - One bearer per DevJock-account → portal connection. If we ever need
 *     per-workspace separation, register multiple MCP credentials in
 *     DevJock with different tokens and add a token → workspace map here.
 *
 * Failure modes (returned as VerifyResult, never thrown):
 *   - 'no_secret_configured' — env var missing
 *   - 'no_authorization' — header missing
 *   - 'malformed_authorization' — header doesn't start with 'Bearer '
 *     (case-insensitive) or has empty token
 *   - 'token_mismatch' — provided token != expected (constant-time compare)
 */

import { timingSafeEqual } from 'node:crypto';

export const ENV_BEARER_NAME = 'CLIENT_MCP_BEARER_TOKEN';

export type BearerFailureReason =
  | 'no_secret_configured'
  | 'no_authorization'
  | 'malformed_authorization'
  | 'token_mismatch';

export type BearerVerifyResult =
  | { ok: true }
  | { ok: false; reason: BearerFailureReason; detail: string };

export type BearerVerifyDeps = {
  getSecret: () => string | undefined;
};

export const defaultBearerVerifyDeps: BearerVerifyDeps = {
  getSecret: () => process.env[ENV_BEARER_NAME],
};

/**
 * Constant-time compare two strings. Returns false for length mismatch.
 * Wrapping `timingSafeEqual` since it requires same-length buffers.
 */
function constantTimeStringEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * Verify a bearer-shape Authorization header against the configured secret.
 *
 * The header may use either 'Bearer <token>' or 'bearer <token>' (case-
 * insensitive prefix). The token portion is whatever follows the first
 * whitespace-separated space after 'Bearer'.
 */
export function verifyBearer(
  authorizationHeader: string | null | undefined,
  deps: Partial<BearerVerifyDeps> = defaultBearerVerifyDeps
): BearerVerifyResult {
  const merged: BearerVerifyDeps = { ...defaultBearerVerifyDeps, ...deps };

  const expected = merged.getSecret();
  if (!expected || expected.length === 0) {
    return {
      ok: false,
      reason: 'no_secret_configured',
      detail: `${ENV_BEARER_NAME} env var is not set on this server`,
    };
  }

  if (!authorizationHeader) {
    return { ok: false, reason: 'no_authorization', detail: 'missing Authorization header' };
  }

  // Tolerant prefix parse — RFC 6750 says 'Bearer' is case-insensitive,
  // and some clients add extra whitespace.
  const trimmed = authorizationHeader.trim();
  const match = /^bearer\s+(.+)$/i.exec(trimmed);
  if (!match || !match[1]) {
    return {
      ok: false,
      reason: 'malformed_authorization',
      detail: 'Authorization header must be of form "Bearer <token>"',
    };
  }
  const token = match[1].trim();
  if (token.length === 0) {
    return {
      ok: false,
      reason: 'malformed_authorization',
      detail: 'bearer token is empty',
    };
  }

  if (!constantTimeStringEqual(token, expected)) {
    return {
      ok: false,
      reason: 'token_mismatch',
      detail: 'bearer token did not match the configured secret',
    };
  }

  return { ok: true };
}
