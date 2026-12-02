/**
 * Admin index tile — S163 Path CN.
 *
 * Renders one entry from the ADMIN_SURFACES registry as a clickable card.
 */

import Link from 'next/link';

import { Card, CardContent, Text } from '@client/ui';

import type { AdminSurface } from '../_lib/admin-surfaces';

interface Props {
  surface: AdminSurface;
}

export function AdminTile({ surface }: Props) {
  return (
    <Link
      href={surface.href}
      className="block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-background rounded-lg"
    >
      <Card className="h-full transition-colors hover:border-primary hover:bg-muted/30">
        <CardContent className="space-y-2 p-5">
          <div className="flex items-baseline justify-between gap-2">
            <Text className="font-semibold">{surface.label}</Text>
            <Text className="text-xs text-muted-foreground font-mono">{surface.href}</Text>
          </div>
          <Text className="text-sm leading-relaxed text-muted-foreground">
            {surface.description}
          </Text>
        </CardContent>
      </Card>
    </Link>
  );
}
