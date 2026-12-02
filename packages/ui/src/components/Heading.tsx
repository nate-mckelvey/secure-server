import { forwardRef, type HTMLAttributes, type ElementType } from 'react';

import { cn } from '../lib/cn';

const SIZES = {
  1: 'text-3xl sm:text-4xl font-semibold tracking-tight',
  2: 'text-2xl sm:text-3xl font-semibold tracking-tight',
  3: 'text-xl sm:text-2xl font-semibold tracking-tight',
  4: 'text-lg font-semibold',
  5: 'text-base font-semibold',
  6: 'text-sm font-semibold uppercase tracking-wide text-muted-foreground',
} as const;

export interface HeadingProps extends HTMLAttributes<HTMLHeadingElement> {
  level?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Visual size override; defaults to `level` if absent. */
  size?: 1 | 2 | 3 | 4 | 5 | 6;
}

export const Heading = forwardRef<HTMLHeadingElement, HeadingProps>(function Heading(
  { level = 1, size, className, ...rest },
  ref
) {
  const Tag = `h${level}` as ElementType;
  const visual = size ?? level;
  return <Tag ref={ref} className={cn(SIZES[visual], className)} {...rest} />;
});
