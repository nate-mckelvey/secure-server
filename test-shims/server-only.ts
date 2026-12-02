/**
 * test-shims/server-only.ts
 *
 * Empty shim for the `server-only` package, aliased into vitest via
 * `resolve.alias` in vitest.config.ts (and mirrored in
 * vitest.integration.config.ts).
 *
 * The real `server-only` package is just a side-effect throw that fires
 * during webpack/Next.js client-bundle resolution — its sole purpose is
 * to fail the build if a server-only module leaks into a client component.
 * In vitest, all tests run in Node, so the guard adds no value at test
 * time but breaks module resolution because vitest can't pre-process the
 * package's poisoned-export trick.
 *
 * This file deliberately exports nothing — `import 'server-only'` is a
 * side-effect-only import in production, and a no-op here.
 */

export {};
