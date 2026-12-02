/**
 * packages/db/seed/_client-config.ts
 *
 * Load `client.config.json` (repo root) for the seed modules. The config is
 * the single source of client identity — seeds must not hardcode client
 * names, users, or contact emails. Read via fs (not a JSON import) so it
 * works identically under tsx locally and on the deploy target, where the
 * file is rsynced alongside the app.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface ClientConfigUser {
  email: string;
  name: string;
  role: string;
}

export interface ClientConfig {
  client: {
    name: string;
    slug: string;
    npmScope: string;
    primaryContactEmail: string;
  };
  portal: {
    productName: string;
    domain: string;
  };
  users: ClientConfigUser[];
}

let cached: ClientConfig | null = null;

export function loadClientConfig(): ClientConfig {
  if (cached) return cached;
  const path = resolve(__dirname, '../../../client.config.json');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as ClientConfig;
  if (!parsed.client?.name) throw new Error('client.config.json: client.name missing');
  if (!Array.isArray(parsed.users) || parsed.users.length === 0) {
    throw new Error('client.config.json: users[] must list at least one initial user');
  }
  for (const u of parsed.users) {
    if (!u.email || !u.name || !u.role) {
      throw new Error('client.config.json: every users[] entry needs email, name, role');
    }
  }
  cached = parsed;
  return parsed;
}
