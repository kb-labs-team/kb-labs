import { describe, expect, it, vi } from 'vitest';
import type { ToolPack } from '../../src/contracts/index.js';
import {
  AGENTS_PLUGIN_RBAC_PERMISSIONS,
  ToolManager,
  resolveRequiredToolRbacPermission,
} from '../../src/core/tools/tool-manager.js';

function createTestPack(): {
  pack: ToolPack;
  execSpy: ReturnType<typeof vi.fn>;
} {
  const execSpy = vi.fn(async () => ({ success: true, output: 'ok' }));
  const makeTool = (name: string, readOnly: boolean, capability: string) => ({
    definition: {
      type: 'function' as const,
      function: {
        name,
        description: `${name} tool`,
        parameters: { type: 'object' as const, properties: {} },
      },
    },
    readOnly,
    capability,
    execute: execSpy,
  });

  const pack: ToolPack = {
    id: 'core',
    namespace: 'core',
    version: '1.0.0',
    priority: 100,
    conflictPolicy: 'override',
    capabilities: ['filesystem', 'shell', 'mcp_settings'],
    tools: [
      makeTool('fs_read', true, 'filesystem'),
      makeTool('fs_write', false, 'filesystem'),
      makeTool('shell_exec', false, 'shell'),
      makeTool('mcp_add', false, 'mcp_settings'),
    ],
  };

  return { pack, execSpy };
}

describe('ToolManager Tier-2 RBAC enforcement', () => {
  // audit: F-PL-02
  it('maps privileged tools to declared ManifestV3.rbac canonical permissions', () => {
    expect(
      resolveRequiredToolRbacPermission({ shortName: 'shell_exec', capability: 'shell', readOnly: false }),
    ).toBe(AGENTS_PLUGIN_RBAC_PERMISSIONS.SHELL_EXEC);
    expect(
      resolveRequiredToolRbacPermission({ shortName: 'fs_write', capability: 'filesystem', readOnly: false }),
    ).toBe(AGENTS_PLUGIN_RBAC_PERMISSIONS.FS_WRITE);
    expect(
      resolveRequiredToolRbacPermission({ shortName: 'mcp_add', capability: 'mcp_settings', readOnly: false }),
    ).toBe(AGENTS_PLUGIN_RBAC_PERMISSIONS.MCP_MANAGE);
    expect(
      resolveRequiredToolRbacPermission({ shortName: 'fs_read', capability: 'filesystem', readOnly: true }),
    ).toBeUndefined();
  });

  // audit: F-PL-02
  it('denies privileged tools when RBAC context is active and lacks the declared permission', async () => {
    const { pack, execSpy } = createTestPack();
    const manager = new ToolManager({
      rbac: { permissions: new Set([AGENTS_PLUGIN_RBAC_PERMISSIONS.FS_WRITE]) },
    });
    manager.register(pack);

    // Read-only tool remains allowed
    expect(await manager.execute('fs_read', {})).toMatchObject({ success: true });
    // Granted Tier-2 permission succeeds
    expect(await manager.execute('fs_write', {})).toMatchObject({ success: true });
    // Missing Tier-2 permissions fail closed with RBAC_DENIED
    expect(await manager.execute('shell_exec', { command: 'ls' })).toMatchObject({
      success: false,
      errorDetails: { code: 'RBAC_DENIED' },
    });
    expect(await manager.execute('mcp_add', {})).toMatchObject({
      success: false,
      errorDetails: { code: 'RBAC_DENIED' },
    });
    expect(execSpy).toHaveBeenCalledTimes(2);
  });

  // audit: F-PL-02
  it('allows privileged tools with wildcard RBAC grant or when RBAC context is omitted', async () => {
    const wildcard = createTestPack();
    const wildcardManager = new ToolManager({ rbac: { permissions: ['*'] } });
    wildcardManager.register(wildcard.pack);
    expect(await wildcardManager.execute('shell_exec', { command: 'pwd' })).toMatchObject({ success: true });
    expect(await wildcardManager.execute('mcp_add', {})).toMatchObject({ success: true });

    const local = createTestPack();
    const localManager = new ToolManager();
    localManager.register(local.pack);
    expect(await localManager.execute('shell_exec', { command: 'pwd' })).toMatchObject({ success: true });
  });
});
