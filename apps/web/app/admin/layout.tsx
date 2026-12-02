/**
 * apps/web/app/admin/layout.tsx
 *
 * Chrome for every /admin/* page. Renders the SHARED PortalHeader — the
 * same header /chat, /usage and /account render — so the navigation set is
 * identical across every signed-in surface. This layout used to carry its
 * own hardcoded nav that omitted the Usage link, which made links appear to
 * vanish when a user moved from the orchestrator into admin.
 *
 * This layout does NOT gate access: every /admin page and every /admin
 * server action calls its own gate (requireFounder / the client fork's
 * wider gate), because actions are separately addressable endpoints and a
 * layout cannot protect them. The role lookup here is only to decide
 * whether to render the Admin link — a user who reaches an /admin page has
 * already passed that page's gate.
 */

import type { ReactNode } from 'react';

import { canAccessAdminSection, requireSignedInUser } from '@/lib/auth-helpers';
import { PortalHeader } from '@/components/portal-header';
import { isChatEnabledForRole } from '@/lib/chat/chat-access';

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const user = await requireSignedInUser('/admin');

  return (
    <div className="min-h-screen bg-white">
      <PortalHeader
        canAccessAdmin={canAccessAdminSection(user)}
        canUseChat={isChatEnabledForRole(user.role)}
        current="admin"
      />
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">{children}</main>
    </div>
  );
}
