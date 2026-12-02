/**
 * apps/web/app/usage/layout.tsx
 *
 * R1 — chrome for the customer-facing /usage receipts page: the same slim
 * signed-in header /chat uses (shared PortalHeader component). Role comes
 * from a per-request DB lookup via requireSignedInUser, matching the chat
 * layout's gate.
 */

import type { ReactNode } from 'react';

import { canAccessAdminSection, requireSignedInUser } from '@/lib/auth-helpers';
import { PortalHeader } from '@/components/portal-header';
import { isChatEnabledForRole } from '@/lib/chat/chat-access';

export default async function UsageLayout({ children }: { children: ReactNode }) {
  const user = await requireSignedInUser('/usage');

  return (
    <div className="min-h-screen bg-white">
      <PortalHeader
        canAccessAdmin={canAccessAdminSection(user)}
        canUseChat={isChatEnabledForRole(user.role)}
        current="usage"
      />
      <main>{children}</main>
    </div>
  );
}
