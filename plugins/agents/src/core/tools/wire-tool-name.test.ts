import { describe, expect, it } from 'vitest';
import type { ToolPack } from '../../contracts/index.js';
import { ToolManager } from './tool-manager.js';
import { RunToolLoading } from '../core/run-tool-loading.js';
import { createWireToolRegistry, MAX_WIRE_TOOL_NAME_LENGTH, sanitizeWireToolName } from './wire-tool-name.js';

function makeMcpPack(serverId: string, toolName: string): ToolPack {
  return {
    id: `mcp:${serverId}`,
    source: 'mcp',
    mcpServerId: serverId,
    namespace: `mcp.${serverId}`,
    version: '1.0.0',
    priority: 30,
    conflictPolicy: 'namespace-prefix',
    tools: [
      {
        mcpOperation: 'direct',
        readOnly: true,
        definition: {
          type: 'function',
          function: {
            name: toolName,
            description: `${serverId} ${toolName}`,
            parameters: { type: 'object', properties: {} },
          },
        },
        execute: async () => ({ success: true, output: serverId }),
      },
    ],
  };
}

describe('wire-tool-name registry', () => {
  it('keeps valid names verbatim, removes dots, compacts >64-char names, and round-trips losslessly', () => {
    const longA = 'mcp.kb-server-one.kb_labs_super_long_enterprise_plugin__command_alpha_variant';
    const longB = 'mcp.kb-server-one.kb_labs_super_long_enterprise_plugin__command_alpha_variant_2';
    const dotted = 'mcp.kb-labs.workflow__workflow_run';
    const simple = 'fs_read';

    const registry = createWireToolRegistry([
      { qualifiedName: simple },
      { qualifiedName: dotted },
      { qualifiedName: longA },
      { qualifiedName: longB },
    ]);

    expect(registry.toWire(simple)).toBe('fs_read');
    for (const internal of [simple, dotted, longA, longB]) {
      const wire = registry.toWire(internal);
      expect(wire).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(wire.length).toBeLessThanOrEqual(MAX_WIRE_TOOL_NAME_LENGTH);
      expect(wire).not.toContain('.');
      expect(registry.fromWire(wire)).toBe(internal);
    }

    expect(registry.toWire(longA)).not.toBe(registry.toWire(longB));
    expect(sanitizeWireToolName('a.b:c/d')).toBe('a_b_c_d');
  });

  it('resolves colliding MCP packs through RunToolLoading with valid <=64-char wire names', () => {
    const manager = new ToolManager();
    const sharedLongTool = 'kb_labs_steward__steward_commitment_reminder_update_ext';
    manager.register(makeMcpPack('server-alpha', sharedLongTool));
    manager.register(makeMcpPack('server-beta', sharedLongTool));

    const toolLoading = new RunToolLoading(manager, []);
    const wireTools = toolLoading.getTools();
    const names = wireTools.map((t) => t.name);

    expect(new Set(names).size).toBe(names.length);
    for (const name of names) {
      expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    }

    const internalMatches = manager.getTools().map((t) => t.qualifiedName);
    for (const internal of internalMatches) {
      const wire = toolLoading.toWire(internal);
      expect(wire).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(toolLoading.fromWire(wire)).toBe(internal);
    }
  });
});
