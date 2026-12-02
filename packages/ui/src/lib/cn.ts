import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Merge Tailwind class strings with conflict resolution.
 *
 * `clsx` flattens conditional inputs; `twMerge` resolves "last one wins"
 * for conflicting Tailwind utilities (e.g. `px-2` overrides earlier `px-4`).
 * Using both is the standard shadcn/ui pattern.
 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
