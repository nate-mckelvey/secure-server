/**
 * /chat renameChatSessionAction — integration test (S290).
 *
 * Exercises the owner-scoped, sanitize-routed, never-throw per-session rename
 * against a throwaway DB. CI-only (no local MySQL here).
 *
 * Coverage:
 *   1. owner renames own session → sanitized name persisted (whitespace collapsed)
 *   2. sanitize is the boundary → markup/angle-brackets stripped; the write never
 *      carries '<' / '>'
 *   3. an input that sanitizes to nothing is rejected (current name unchanged)
 *   4. a NON-owned session cannot be renamed (derived from the authed identity,
 *      not the client sessionId) → "not found", row unchanged
 *   5. a manual rename PINS the title against auto-retitle (the seam's
 *      default-name guard returns null for the new name)
 *   6. a role without chat enabled is refused by requireChatUser (404)
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { setupIntegrationTestDb, insertSyntheticUser } from '@/test-utils/server-action-harness';
import type { IntegrationTestDb } from '@/test-utils/server-action-harness';
import { resolveSessionTitleIfDefault, SESSION_TITLE_PLACEHOLDER } from '@client/shared';

/** Zero-width space, built from its code point so the source stays pure ASCII. */
const ZWSP = String.fromCharCode(0x200b);

// Mutable acting-user id so each test can choose who is signed in.
const authState = vi.hoisted(() => ({ userId: 0 }));

vi.mock('@/auth', () => ({
  auth: async () => (authState.userId > 0 ? { user: { id: String(authState.userId) } } : null),
}));

// Chat exists only while AI is on (lib/chat/chat-access.ts); this suite is
// about rename, so it pins "AI on, chat for founders".
vi.mock('@/lib/chat/chat-access', () => ({
  isChatEnabledForRole: (role: string) => role === 'founder',
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  addBreadcrumb: vi.fn(),
}));

let harness: IntegrationTestDb;

beforeAll(async () => {
  harness = await setupIntegrationTestDb('chat-rename-session');
});

afterAll(async () => {
  await harness.cleanup();
});

beforeEach(async () => {
  await harness.conn.execute('DELETE FROM chat_messages');
  await harness.conn.execute('DELETE FROM chat_sessions');
  authState.userId = 0;
});

/** A user whose role has chat enabled (see the chat-access mock above). */
function insertChatUser() {
  return insertSyntheticUser(harness.conn, { role: 'founder' });
}

async function insertSession(name: string, ownerUserId: number): Promise<number> {
  const [res] = (await harness.conn.execute(
    `INSERT INTO chat_sessions (name, owner_user_id, session_type, status, last_message_at, created_at, updated_at)
     VALUES (?, ?, 'signed_in', 'active', NOW(3), NOW(3), NOW(3))`,
    [name, ownerUserId]
  )) as unknown as [{ insertId: number }, unknown];
  return res.insertId;
}

async function sessionName(id: number): Promise<string> {
  const [rows] = (await harness.conn.execute(`SELECT name FROM chat_sessions WHERE id = ?`, [
    id,
  ])) as unknown as [Array<{ name: string }>, unknown];
  return rows[0]?.name ?? '';
}

function fd(fields: Record<string, string>): FormData {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

describe('renameChatSessionAction — integration', () => {
  it('owner renames own session; whitespace is collapsed and persisted', async () => {
    const user = await insertChatUser();
    const id = await insertSession('New chat', user.id);
    authState.userId = user.id;

    const { renameChatSessionAction } = await import('./actions');
    const res = await renameChatSessionAction(
      null,
      fd({ sessionId: String(id), name: '  Launch plan Q3  ' })
    );

    expect(res.ok).toBe(true);
    expect(res.name).toBe('Launch plan Q3');
    expect(await sessionName(id)).toBe('Launch plan Q3');
  });

  it('routes through sanitize — angle brackets / markup never reach the column', async () => {
    const user = await insertChatUser();
    const id = await insertSession('New chat', user.id);
    authState.userId = user.id;

    const { renameChatSessionAction } = await import('./actions');
    const res = await renameChatSessionAction(
      null,
      fd({ sessionId: String(id), name: 'My <script>alert(1)</script> plan' })
    );

    expect(res.ok).toBe(true);
    const persisted = await sessionName(id);
    expect(persisted).not.toContain('<');
    expect(persisted).not.toContain('>');
  });

  it('rejects an input that sanitizes to nothing (whitespace / zero-width only)', async () => {
    const user = await insertChatUser();
    const id = await insertSession('New chat', user.id);
    authState.userId = user.id;

    const { renameChatSessionAction } = await import('./actions');
    const res = await renameChatSessionAction(
      null,
      fd({ sessionId: String(id), name: `  ${ZWSP}${ZWSP}  ` })
    );

    expect(res.ok).toBe(false);
    expect(await sessionName(id)).toBe('New chat'); // unchanged
  });

  it('cannot rename a session owned by another user (owner-scoped, derived from authed identity)', async () => {
    const owner = await insertChatUser();
    const attacker = await insertChatUser();
    const id = await insertSession('Owner private chat', owner.id);
    authState.userId = attacker.id; // signed in as the attacker

    const { renameChatSessionAction } = await import('./actions');
    const res = await renameChatSessionAction(null, fd({ sessionId: String(id), name: 'pwned' }));

    expect(res.ok).toBe(false);
    expect(res.error).toBe('Chat session not found.');
    expect(await sessionName(id)).toBe('Owner private chat'); // untouched
  });

  it('a role without chat cannot rename even its own session (404, row unchanged)', async () => {
    const user = await insertSyntheticUser(harness.conn, { role: 'client_user' });
    const id = await insertSession('My chat', user.id);
    authState.userId = user.id;

    const { renameChatSessionAction } = await import('./actions');
    await expect(
      renameChatSessionAction(null, fd({ sessionId: String(id), name: 'renamed' }))
    ).rejects.toThrow();
    expect(await sessionName(id)).toBe('My chat');
  });

  it('a manual rename pins the title against auto-retitle (seam guard returns null)', async () => {
    const user = await insertChatUser();
    const id = await insertSession(SESSION_TITLE_PLACEHOLDER, user.id);
    authState.userId = user.id;

    const { renameChatSessionAction } = await import('./actions');
    const res = await renameChatSessionAction(
      null,
      fd({ sessionId: String(id), name: 'My deliberate title' })
    );
    expect(res.ok).toBe(true);

    // The seam only titles while name === the creation default; after a manual
    // rename it has diverged, so a later first turn never overwrites it.
    const wouldRetitle = await resolveSessionTitleIfDefault(
      await sessionName(id),
      SESSION_TITLE_PLACEHOLDER,
      'some later first message'
    );
    expect(wouldRetitle).toBeNull();
  });
});
