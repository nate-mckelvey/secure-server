/**
 * apps/web/lib/mcp/registry.test.ts
 *
 * Guards the manifest ↔ dispatch lockstep: every advertised tool has a handler
 * and every handler is advertised. A drift here means the orchestrator would
 * see a tool it can't call (or a callable tool it can't discover).
 */

import { describe, it, expect } from 'vitest';

import { MCP_TOOL_SPECS, MCP_TOOL_NAMES } from './manifest';
import { TOOL_DISPATCH } from './dispatch';

describe('MCP registry parity', () => {
  it('every manifest tool has a dispatch handler', () => {
    for (const spec of MCP_TOOL_SPECS) {
      expect(TOOL_DISPATCH[spec.name], `handler for ${spec.name}`).toBeTypeOf('function');
    }
  });

  it('every dispatch handler is advertised in the manifest', () => {
    for (const name of Object.keys(TOOL_DISPATCH)) {
      expect(MCP_TOOL_NAMES, `manifest spec for ${name}`).toContain(name);
    }
  });

  it('tool names are unique', () => {
    expect(new Set(MCP_TOOL_NAMES).size).toBe(MCP_TOOL_NAMES.length);
  });

  it('every spec is a valid MCP tool descriptor', () => {
    for (const spec of MCP_TOOL_SPECS) {
      expect(spec.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(spec.description.length).toBeGreaterThan(40);
      expect(spec.inputSchema.type).toBe('object');
      expect(Array.isArray(spec.inputSchema.required)).toBe(true);
      for (const req of spec.inputSchema.required) {
        expect(spec.inputSchema.properties, `${spec.name} declares required ${req}`).toHaveProperty(
          req
        );
      }
    }
  });
});
