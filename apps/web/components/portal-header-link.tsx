/**
 * apps/web/components/portal-header-link.tsx
 *
 * One nav item in PortalHeader. Client-side only because it needs the
 * pathname: the header is rendered once per section layout, and a layout
 * does not know which page inside the section is showing.
 *
 * An item is plain text only on its own landing page (pathname === href).
 * Anywhere deeper in the section it stays a link, otherwise a user on
 * /admin/builder-keys has no way back to /admin from the header.
 */

'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function PortalHeaderLink({
  href,
  label,
  inSection,
  emphasize,
}: {
  href: string;
  label: string;
  inSection: boolean;
  emphasize?: boolean;
}) {
  const pathname = usePathname();
  if (inSection && pathname === href) {
    return (
      <span aria-current="page" className="font-medium text-gray-900">
        {label}
      </span>
    );
  }
  return (
    <Link
      href={href}
      className={
        inSection || emphasize ? 'font-medium text-gray-900 hover:underline' : 'hover:text-gray-900'
      }
    >
      {label}
    </Link>
  );
}
