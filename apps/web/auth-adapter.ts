// Auth.js v5 — @auth/drizzle-adapter wiring (P0-11(a)).
//
// IMPORTANT: this file is node-runtime only. It pulls in mysql2 (via
// @client/db) and the @auth/drizzle-adapter package. It MUST NOT be imported
// from `auth.config.ts` (which is the Edge-safe subset that middleware
// loads) — doing so would re-introduce the mysql2 edge-bundle regression
// the S10 split was created to fix.
//
// Lazy construction: `DrizzleAdapter()` performs `is(db, MySqlDatabase)` at
// call time. That brand check fails against the @client/db Proxy (the
// Proxy binds methods, which breaks the drizzle-orm constructor walk).
// We resolve this by:
//   - calling `getRawDb()` to obtain the real `MySqlDatabase` instance, and
//   - deferring the entire `DrizzleAdapter()` call into a lazy wrapper, so
//     module-load-time evaluation (e.g. `next build` page-data collection)
//     never invokes the adapter or touches the DB pool.
//
// Auth.js never calls adapter methods at config-construction time — first
// access happens at sign-in (request time, node runtime). The Proxy below
// forwards method access to the real adapter, which is constructed on
// first use and cached.
//
// Type-cast on the schema arg: the adapter's TS signature requires the
// reference column types to match its internal default schema exactly
// (varchar id, MySqlTimestamp expires). Our tables use bigint id and
// MySqlDateTime — semantically equivalent at runtime (Drizzle round-trips
// values regardless), but the strict-shape generic rejects them at compile
// time. The runtime adapter source doesn't validate column types; it just
// passes data through to the table's INSERT/SELECT. The cast is the
// documented escape hatch when you bring your own schema.

import { DrizzleAdapter } from '@auth/drizzle-adapter';
import type { Adapter } from 'next-auth/adapters';

import { getRawDb, users, accounts, userSessions, verificationTokens } from '@client/db';

type AdapterRecord = Record<string, ((...args: unknown[]) => unknown) | undefined>;

let _adapter: AdapterRecord | null = null;

function getAdapter(): AdapterRecord {
  if (_adapter) return _adapter;
  _adapter = DrizzleAdapter(getRawDb(), {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: userSessions,
    verificationTokensTable: verificationTokens,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see header
  } as any) as AdapterRecord;
  return _adapter;
}

/**
 * Lazy-delegate to the underlying adapter at call time. Keeps env-touching
 * adapter init out of `next build` while ensuring every method actually
 * resolves to a function when destructured.
 *
 * The earlier Proxy-based wrapper (S13) returned `value.bind(adapter)` from
 * the `get` trap, which should have been equivalent — but at S19 we hit
 * `TypeError: a is not a function` when @auth/core destructured the Proxy
 * via `const { getUserByAccount: a } = adapter`. Replacing with explicit
 * method records avoids whatever Proxy/destructure interaction caused the
 * regression.
 */
function delegate<K extends keyof Adapter>(method: K): NonNullable<Adapter[K]> {
  return ((...args: unknown[]) => {
    const adapter = getAdapter();
    const fn = adapter[method as string];
    if (typeof fn !== 'function') {
      throw new Error(`auth-adapter: underlying adapter has no method "${String(method)}"`);
    }
    return fn.apply(adapter, args);
  }) as NonNullable<Adapter[K]>;
}

export const drizzleAdapter: Adapter = {
  createUser: delegate('createUser'),
  getUser: delegate('getUser'),
  getUserByEmail: delegate('getUserByEmail'),
  getUserByAccount: delegate('getUserByAccount'),
  updateUser: delegate('updateUser'),
  deleteUser: delegate('deleteUser'),
  linkAccount: delegate('linkAccount'),
  unlinkAccount: delegate('unlinkAccount'),
  createSession: delegate('createSession'),
  getSessionAndUser: delegate('getSessionAndUser'),
  updateSession: delegate('updateSession'),
  deleteSession: delegate('deleteSession'),
  createVerificationToken: delegate('createVerificationToken'),
  useVerificationToken: delegate('useVerificationToken'),
  getAccount: delegate('getAccount'),
  createAuthenticator: delegate('createAuthenticator'),
  getAuthenticator: delegate('getAuthenticator'),
  listAuthenticatorsByUserId: delegate('listAuthenticatorsByUserId'),
  updateAuthenticatorCounter: delegate('updateAuthenticatorCounter'),
};
