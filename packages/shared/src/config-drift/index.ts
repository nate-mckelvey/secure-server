/**
 * packages/shared/src/config-drift — barrel.
 *
 * Config-drift tripwire (R6): pinned-expectation types + loader
 * (client.config.json `devjock.expectedAgents`), pure projections, the pure
 * differ, and the deps-injected runner. Consumed by the weekly
 * `config-drift-check` scheduler cron + scripts/devjock/pin-expected-config.mjs
 * (which writes the pins the loader reads).
 */

export * from './expected-config';
export * from './project';
export * from './diff';
export * from './runner';
