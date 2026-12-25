import { platformContext, type PluginServices } from '@kb-labs/plugin-contracts';
import type { IMcpClient } from '@kb-labs/core-platform';
import { describe, expect, it } from 'vitest';
import { useMcp } from './use-mcp.js';

describe('useMcp', () => {
  // case: S-428.1
  it('returns the bound IMcpClient from execution ALS or undefined when absent', () => {
    const mcp: IMcpClient = {
      listServers: async () => [],
      searchTools: async () => ({ tools: [], total: 0 }),
      callTool: async () => ({ serverId: 's', toolName: 't', content: [] }),
      proposeChange: async () => ({
        proposalId: 'p1',
        status: 'pending',
        scope: 'project',
        serverId: 's',
        operation: 'add',
        createdAt: new Date().toISOString(),
      }),
    };
    expect(platformContext.run({ mcp } as PluginServices, () => useMcp())).toBe(mcp);
    expect(useMcp()).toBeUndefined();
  });
});
