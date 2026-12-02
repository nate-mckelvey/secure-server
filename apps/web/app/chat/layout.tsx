/**
 * apps/web/app/chat/layout.tsx
 *
 * Chrome for /chat pages (list + per-session view): the slim signed-in
 * header (shared PortalHeader component, also used by /usage), so every
 * signed-in user can navigate without typing URLs. The **Admin** link
 * renders for founders only — the /admin hub itself (tile per feature,
 * driven by the admin-surfaces registry) is where new features get their
 * links.
 *
 * Role comes from a per-request DB lookup (the JWT deliberately does not
 * carry role — see lib/auth-helpers.ts); requireChatUser also enforces
 * the force-reauth contract and the per-role chat switch, matching the chat
 * pages' own gate.
 */

import type { ReactNode } from 'react';

import { canAccessAdminSection } from '@/lib/auth-helpers';
import { requireChatUser } from '@/lib/chat/require-chat-user';
import { PortalHeader } from '@/components/portal-header';

export default async function ChatLayout({ children }: { children: ReactNode }) {
  const user = await requireChatUser('/chat');

  return (
    <div className="min-h-screen bg-white">
      <PortalHeader canAccessAdmin={canAccessAdminSection(user)} canUseChat current="chat" />
      <main>{children}</main>
    </div>
  );
}
