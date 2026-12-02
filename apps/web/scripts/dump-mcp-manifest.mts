/**
 * apps/web/scripts/dump-mcp-manifest.mts
 *
 * Writes the portal's MCP tool manifest (the tools/list schemas) to
 * `apps/web/mcp-manifest.json`. Pure — imports only the schema source of truth
 * (`lib/mcp/manifest.ts`), no server-only deps. The DevJock tool-sync script
 * (`scripts/devjock/sync-mcp-tools.mjs`) reads this file to register/update the
 * matching DevJock tool records.
 *
 * Run: `pnpm --filter @client/web tsx scripts/dump-mcp-manifest.mts`
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { MCP_TOOL_SPECS } from '../lib/mcp/manifest';

const out = {
  server_name: 'ClientPortal',
  generated_from: 'apps/web/lib/mcp/manifest.ts',
  tools: MCP_TOOL_SPECS,
};

const target = fileURLToPath(new URL('../mcp-manifest.json', import.meta.url));
writeFileSync(target, JSON.stringify(out, null, 2) + '\n');
console.info(`[dump-mcp-manifest] wrote ${MCP_TOOL_SPECS.length} tools -> ${target}`);
