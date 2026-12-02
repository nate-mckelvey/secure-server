/**
 * packages/db/drizzle.config.ts
 *
 * drizzle-kit configuration. Used by `drizzle-kit generate` and the
 * migration runner.
 */

import 'dotenv/config';
import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/schema/index.ts',
  out: './drizzle',
  dialect: 'mysql',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '',
  },
  // Migration files are hand-tuned (idempotent SQL); generated files
  // serve as a starting point only.
  verbose: true,
  strict: true,
});
