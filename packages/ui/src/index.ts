/**
 * @client/ui — design-system primitives.
 *
 * Used by apps/web (and any future Next.js app). Tailwind utility classes
 * are the styling layer; this package owns the variant API + the design
 * tokens (referenced via Tailwind v4 CSS variables in apps/web/app/globals.css).
 *
 * The package is consumed as raw TS — apps/web's next.config.js lists it in
 * `transpilePackages`, and apps/web/app/globals.css `@source`s
 * `../../../packages/ui/src/**` so Tailwind v4 picks up the class names used
 * by these components.
 */

export * from './lib/cn';
export * from './components/Button';
export * from './components/Card';
export * from './components/Input';
export * from './components/Textarea';
export * from './components/Stack';
export * from './components/Container';
export * from './components/Heading';
export * from './components/Text';
