import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IMcpClient } from '@kb-labs/core-platform';
import { PermissionError } from '@kb-labs/plugin-contracts';
import {
  getMcpClientFactory,
  isAutomationMcpCaller,
  isEligibleForPersonalMcp,
  setMcpClientFactory,
  wrapMcpClient,
} from '../platform/mcp-governance.js';
import { applyPluginGovernance } from '../platform/pipeline.js';
import { computeAllowedIpcAdapters, createHostGovernedIpcPlatform } from '../platform/host-ipc-governance.js';
import { platformContext, type PluginContextDescriptor } from '@kb-labs/plugin-contracts';

afterEach(() => {
  setMcpClientFactory(undefined);
});

function makeFakeMcp(): IMcpClient {
  return {
    listServers: vi.fn(async () => [
      { id: 'linear', name: 'Linear', source: 'platform' as const, enabled: true, allowedToolCount: 2 },
      { id: 'github', name: 'GitHub', source: 'project' as const, enabled: true, allowedToolCount: 1 },
    ]),
    searchTools: vi.fn(async () => ({
      tools: [
        { serverId: 'linear', name: 'tool_a', description: 'A', inputSchema: {} },
        { serverId: 'linear', name: 'tool_b', description: 'B', inputSchema: {} },
        { serverId: 'github', name: 'list_prs', description: 'PRs', inputSchema: {} },
      ],
      total: 3,
    })),
    callTool: vi.fn(async (input) => ({
      serverId: input.serverId,
      toolName: input.toolName,
      content: [{ type: 'text', text: 'ok' }],
    })),
    proposeChange: vi.fn(async (input) => ({
      proposalId: 'prop-1',
      status: 'pending' as const,
      scope: input.scope ?? 'project',
      serverId: input.serverId,
      operation: input.operation,
      createdAt: '2026-12-25T00:00:00.000Z',
    })),
    acquireRunnerLease: vi.fn(async () => ({
      leaseId: 'lease-1',
      token: ['kbl_pat', 'test', 'fixture'].join('_'),
      envVarName: 'KB_MCP_TOKEN',
      isolatedEnvVarName: 'KB_MCP_TOKEN_01234567',
      expiresAt: Date.now() + 60_000,
    })),
    revokeRunnerLease: vi.fn(async () => undefined),
  };
}

describe('wrapMcpClient & IPC governance (ADR-0068 / S-428)', () => {
  // case: S-428.2
  it('fails closed when plugin lacks permissions.platform.mcp and excludes mcp from IPC allowlist', async () => {
    const raw = makeFakeMcp();
    const wrapped = wrapMcpClient(raw, {}, 'untrusted-plugin');
    expect(computeAllowedIpcAdapters({})).not.toContain('mcp');

    await expect(wrapped.listServers()).rejects.toBeInstanceOf(PermissionError);
    await expect(wrapped.searchTools()).rejects.toBeInstanceOf(PermissionError);
    await expect(
      wrapped.callTool({ serverId: 'linear', toolName: 'tool_a', arguments: {} }),
    ).rejects.toBeInstanceOf(PermissionError);
    await expect(
      wrapped.proposeChange({ operation: 'add', serverId: 'x' }),
    ).rejects.toBeInstanceOf(PermissionError);
    await expect(
      wrapped.acquireRunnerLease!({ runId: 'r-1', backendId: 'agy', executionScope: 'all' }),
    ).rejects.toBeInstanceOf(PermissionError);
    await expect(wrapped.revokeRunnerLease!('lease-1')).rejects.toBeInstanceOf(PermissionError);
  });

  // case: S-508.6
  it('allows acquireRunnerLease and revokeRunnerLease only when platform.mcp discover or call is granted', async () => {
    const raw = makeFakeMcp();
    const proposeOnly = wrapMcpClient(raw, { platform: { mcp: { propose: true } } }, 'propose-only');
    await expect(
      proposeOnly.acquireRunnerLease!({ runId: 'r-1', backendId: 'agy', executionScope: 'all' }),
    ).rejects.toBeInstanceOf(PermissionError);
    await expect(proposeOnly.revokeRunnerLease!('lease-1')).rejects.toBeInstanceOf(PermissionError);

    const discoverGranted = wrapMcpClient(raw, { platform: { mcp: { discover: true } } }, '@kb-labs/agents');
    const receipt = await discoverGranted.acquireRunnerLease!({
      runId: 'r-1',
      backendId: 'agy',
      executionScope: 'all',
    });
    expect(receipt?.leaseId).toBe('lease-1');
    await discoverGranted.revokeRunnerLease!('lease-1', { runId: 'r-1' });
    expect(raw.revokeRunnerLease).toHaveBeenCalledWith('lease-1', { runId: 'r-1' });
  });

  // case: S-428.2
  it('includes mcp in IPC allowlist only when permissions.platform.mcp is declared', () => {
    expect(
      computeAllowedIpcAdapters({
        platform: { mcp: { discover: true } },
      }),
    ).toContain('mcp');
  });

  // case: S-428.3
  it('enforces server and tool grant intersection on list, search, call, and propose', async () => {
    const raw = makeFakeMcp();
    const wrapped = wrapMcpClient(
      raw,
      {
        platform: {
          mcp: {
            call: [{ serverId: 'linear', tools: ['tool_a'] }],
            propose: false,
          },
        },
      },
      '@kb-labs/review',
    );

    const servers = await wrapped.listServers();
    expect(servers.map((s) => s.id)).toEqual(['linear']);

    const tools = await wrapped.searchTools();
    expect(tools.tools.map((t) => `${t.serverId}.${t.name}`)).toEqual(['linear.tool_a']);

    const ok = await wrapped.callTool({ serverId: 'linear', toolName: 'tool_a', arguments: {} });
    expect(ok.content).toEqual([{ type: 'text', text: 'ok' }]);

    await expect(
      wrapped.callTool({ serverId: 'linear', toolName: 'tool_b', arguments: {} }),
    ).rejects.toBeInstanceOf(PermissionError);

    await expect(
      wrapped.callTool({ serverId: 'github', toolName: 'list_prs', arguments: {} }),
    ).rejects.toBeInstanceOf(PermissionError);

    await expect(
      wrapped.proposeChange({ operation: 'remove', serverId: 'linear' }),
    ).rejects.toBeInstanceOf(PermissionError);
  });

  // P1 #6: production IMcpClient factory
  // case: S-428.1
  it('registers and clears the host-owned production IMcpClient factory', () => {
    const fake = makeFakeMcp();
    expect(getMcpClientFactory()).toBeUndefined();
    setMcpClientFactory(() => fake);
    expect(getMcpClientFactory()?.({ pluginId: 'test', projectId: 'prj_1' })).toBe(fake);
    setMcpClientFactory(undefined);
    expect(getMcpClientFactory()).toBeUndefined();
  });

  // case: S-428.1
  it('resolves factory-backed mcp adapter in applyPluginGovernance even when platform.mcp is initially undefined', async () => {
    const fake = makeFakeMcp();
    const factory = vi.fn(() => fake);
    setMcpClientFactory(factory);
    const governed = applyPluginGovernance(
      {} as never,
      { platform: { mcp: { discover: true } } },
      '@kb-labs/demo',
      [],
      undefined,
      undefined,
      {
        tenantId: 't1',
        projectId: 'p1',
        userId: 'u1',
        actorType: 'plugin',
        principalId: '@kb-labs/demo',
        mode: 'secured',
      },
      false,
      { allowPersonalMcp: true, mcpAuthHeaders: { authorization: 'Bearer tok' } },
    );
    expect(governed.mcp).toBeDefined();
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 't1',
        projectId: 'p1',
        userId: 'u1',
        allowPersonalServers: true,
        authHeaders: { authorization: 'Bearer tok' },
      }),
    );
    const servers = await governed.mcp!.listServers();
    expect(servers.map((s) => s.id)).toEqual(['linear', 'github']);

    await platformContext.run(governed, async () => {
      expect(platformContext.getStore()?.mcp).toBe(governed.mcp);
    });
  });

  // case: S-430.3
  it('restricts personal MCP eligibility to verified non-delegated human callers', () => {
    const baseDescriptor = {
      hostType: 'rest',
      hostContext: { host: 'rest', method: 'POST', url: '/run', headers: {} },
      permissions: {},
      pluginId: '@kb-labs/agents',
      pluginVersion: '1.0.0',
      requestId: 'req-1',
      tenantId: 't1',
      projectId: 'p1',
      userId: 'u1',
    } as unknown as PluginContextDescriptor;

    expect(
      isEligibleForPersonalMcp(
        baseDescriptor,
        { authenticated: true, principalType: 'user', source: 'browser-session', assurance: 'browser-operator', userId: 'u1' },
        'secured',
      ),
    ).toBe(true);

    expect(
      isEligibleForPersonalMcp(
        baseDescriptor,
        { authenticated: true, principalType: 'pat', source: 'api-token', assurance: 'none', userId: 'u1' },
        'secured',
      ),
    ).toBe(false);

    expect(
      isEligibleForPersonalMcp(
        { ...baseDescriptor, hostType: 'cron' },
        { authenticated: true, principalType: 'user', source: 'browser-session', assurance: 'browser-operator', userId: 'u1' },
        'secured',
      ),
    ).toBe(false);

    expect(
      isEligibleForPersonalMcp(
        { ...baseDescriptor, hostType: 'webhook' },
        { authenticated: true, principalType: 'user', source: 'browser-session', assurance: 'browser-operator', userId: 'u1' },
        'secured',
      ),
    ).toBe(false);

    expect(
      isEligibleForPersonalMcp(
        baseDescriptor,
        { authenticated: true, principalType: 'automation', source: 'automation', assurance: 'none', userId: 'u1' },
        'secured',
      ),
    ).toBe(false);

    // Local workflows and unauthenticated/missing callers never inherit personal MCP servers.
    expect(
      isEligibleForPersonalMcp(
        { ...baseDescriptor, hostType: 'workflow' },
        { authenticated: true, principalType: 'local', userId: 'local-admin' },
        'local',
      ),
    ).toBe(false);
    expect(isEligibleForPersonalMcp(baseDescriptor, undefined, 'local')).toBe(false);
    expect(
      isEligibleForPersonalMcp(
        baseDescriptor,
        { authenticated: true, principalType: 'local', userId: 'local-admin' },
        'local',
      ),
    ).toBe(true);
  });

  // case: S-442.3
  it('forwards isAutomation and automationContext through applyPluginGovernance and host IPC governance', () => {
    const fake = makeFakeMcp();
    const factory = vi.fn(() => fake);
    setMcpClientFactory(factory);

    const automationContext = {
      projectId: 'p1',
      assignedNodeId: 'node_1',
      leaseEpoch: 3,
      grantId: 'grant_1',
      grantAllowedTools: ['linear:tool_a'],
    };

    applyPluginGovernance(
      {} as never,
      { platform: { mcp: { call: [{ serverId: 'linear', tools: ['tool_a'] }] } } },
      '@kb-labs/demo',
      [],
      undefined,
      undefined,
      {
        tenantId: 't1',
        projectId: 'p1',
        userId: 'u1',
        actorType: 'plugin',
        principalId: '@kb-labs/demo',
        mode: 'secured',
      },
      false,
      { allowPersonalMcp: false, isAutomation: true, automationContext },
    );

    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        isAutomation: true,
        automationContext,
        allowPersonalServers: false,
      }),
    );

    factory.mockClear();

    const workflowDescriptor = {
      hostType: 'workflow',
      hostContext: { host: 'workflow', workflowId: 'wf-1', runId: 'run-1', stepId: 'step-1' },
      permissions: { platform: { mcp: { call: [{ serverId: 'linear', tools: ['tool_a'] }] } } },
      pluginId: '@kb-labs/demo',
      pluginVersion: '1.0.0',
      requestId: 'req-wf',
      tenantId: 't1',
      projectId: 'p1',
      caller: {
        authenticated: true,
        principalId: 'auto-1',
        principalType: 'automation',
        source: 'automation',
        tenantId: 't1',
        projectId: 'p1',
        permissions: [],
      },
    } as unknown as PluginContextDescriptor;

    expect(isAutomationMcpCaller(workflowDescriptor, workflowDescriptor.caller)).toBe(true);
    createHostGovernedIpcPlatform({} as never, workflowDescriptor);
    expect(factory).toHaveBeenCalledWith(
      expect.objectContaining({
        isAutomation: true,
        allowPersonalServers: false,
      }),
    );
  });
});
