import { forwardRef, type HTMLAttributes } from 'react';

import { cn } from '../lib/cn';

const VARIANTS = {
  body: 'text-sm text-foreground',
  large: 'text-base text-foreground',
  small: 'text-xs text-foreground',
  muted: 'text-sm text-muted-foreground',
  caption: 'text-xs text-muted-foreground',
} as const;

export interface TextProps extends HTMLAttributes<HTMLParagraphElement> {
  variant?: keyof typeof VARIANTS;
}

export const Text = forwardRef<HTMLParagraphElement, TextProps>(function Text(
  { variant = 'body', className, ...rest },
  ref
) {
  return <p ref={ref} className={cn(VARIANTS[variant], className)} {...rest} />;
});
