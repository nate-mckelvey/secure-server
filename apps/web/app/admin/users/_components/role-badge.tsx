/**
 * apps/web/app/admin/users/_components/role-badge.tsx
 *
 * The coloured users.role chip shown on the users list, the by-role counts
 * and the user detail page.
 */

import type { UserRole } from '@client/db';

export function roleBadgeClass(role: UserRole): string {
  switch (role) {
    case 'founder':
      return 'bg-purple-100 text-purple-800';
    case 'client_user':
      return 'bg-muted text-foreground';
    case 'operator':
      return 'bg-cyan-100 text-cyan-800';
    case 'admin':
      return 'bg-indigo-100 text-indigo-800';
    case 'builder':
      return 'bg-orange-100 text-orange-800';
  }
}

export function RoleBadge({ role, className = '' }: { role: UserRole; className?: string }) {
  return (
    <span
      className={`inline-block px-2 py-0.5 rounded font-mono text-[10px] ${roleBadgeClass(role)} ${className}`}
    >
      {role}
    </span>
  );
}
