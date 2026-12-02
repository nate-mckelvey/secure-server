import { forwardRef, type HTMLAttributes } from 'react';

import { cn } from '../lib/cn';

const WIDTHS = {
  sm: 'max-w-screen-sm',
  md: 'max-w-screen-md',
  lg: 'max-w-screen-lg',
  xl: 'max-w-screen-xl',
  '2xl': 'max-w-screen-2xl',
  prose: 'max-w-prose',
  full: 'max-w-full',
} as const;

export interface ContainerProps extends HTMLAttributes<HTMLDivElement> {
  width?: keyof typeof WIDTHS;
}

export const Container = forwardRef<HTMLDivElement, ContainerProps>(function Container(
  { width = 'lg', className, ...rest },
  ref
) {
  return (
    <div
      ref={ref}
      className={cn('mx-auto w-full px-4 sm:px-6', WIDTHS[width], className)}
      {...rest}
    />
  );
});
