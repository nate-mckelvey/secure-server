/**
 * apps/web/lib/chat/require-chat-user.ts
 *
 * The gate for every /chat page, layout, and server action: a signed-in
 * user (same session / soft-delete / force-reauth handling as
 * requireSignedInUser) whose role has chat enabled in client.config.json.
 * Everyone else gets notFound(), the same 404 leak defense the admin gates
 * use.
 */

import 'server-only';

import { notFound } from 'next/navigation';

import { requireSignedInUser, type SignedInUser } from '@/lib/auth-helpers';

import { isChatEnabledForRole } from './chat-access';

export async function requireChatUser(callbackPath: string): Promise<SignedInUser> {
  const user = await requireSignedInUser(callbackPath);
  if (!isChatEnabledForRole(user.role)) notFound();
  return user;
}
