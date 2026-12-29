import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvePolicy, type Policy } from '@kb-labs/core-policy';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { canExecuteServiceTool, createPermits } from '../mcp/authz.js';
import { buildServiceTools } from '../mcp/tool-builder.js';
import { callServiceTool } from '../mcp/service-tool-router.js';
import { workflowServiceCommands } from '../../../../workflow/contracts/src/service-commands.js';

const reader: AuthContext = {
  type: 'user', source: 'api-token', tokenId: 'pat-reader', userId: 'reader',
  namespaceId: 'tenant', tier: 'free', permissions: ['projects:read', 'workflows:read'],
};

describe('S-470 scoped workflow inspection', () => {
  afterEach(() => vi.unstubAllEnvs());
  const authorize = (policy: Policy, name: string, method: 'GET' | 'POST', auth = reader) =>
    canExecuteServiceTool({
      policy, authCtx: auth, authMode: 'secured', callerPermissions: auth.permissions,
      serviceId: 'workflow', permits: createPermits(policy, auth),
      toolName: name, method,
    });

  // case: S-470.1
  it('allows only known workflow inspection tools for a scoped reader', async () => {
    const { policy } = await resolvePolicy({});
    for (const name of ['workflow__workflow_defs_list', 'workflow__workflow_defs_view',
      'workflow__workflow_runs_list', 'workflow__workflow_runs_view', 'workflow__workflow_runs_status',
      'workflow__workflow_runs_logs', 'workflow__workflow_health']) {
      expect(authorize(policy, name, 'GET'), name).toBe(true);
    }
  });

  // case: S-470.3
  it('rejects unknown tools, writes and missing permissions', async () => {
    const { policy } = await resolvePolicy({});
    expect(authorize(policy, 'workflow__workflow_run', 'POST')).toBe(false);
    expect(authorize(policy, 'workflow__workflow_runs_cancel', 'POST')).toBe(false);
    expect(authorize(policy, 'workflow__unknown', 'GET')).toBe(false);
    expect(authorize(policy, 'workflow__workflow_defs_list', 'POST')).toBe(false);
    expect(authorize(policy, 'workflow__workflow_defs_list', 'GET', { ...reader, permissions: ['projects:read'] })).toBe(false);
    expect(authorize(policy, 'workflow__workflow_defs_list', 'GET', { ...reader, permissions: [] })).toBe(false);
  });

  // case: S-470.2
  it('forwards authorized inspection requests with the original identity', async () => {
    const secret = 's470-test-identity-signature';
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', secret);
    const auth = { ...reader, projectId: 'project-a' };
    const transport = mockServiceTransport();
    const { policy } = await resolvePolicy({});
    const tools = buildServiceTools([{
      schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1.0.0',
      runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
      commands: Object.values(workflowServiceCommands.commands),
    }]);
    const allowed = tools.filter(tool => authorize(policy, tool.name, tool.route.method === 'GET' ? 'GET' : 'POST', auth));
    for (const tool of allowed) {
      const args = Object.fromEntries(tool.inputSchema.required.map(key => [key, 'example']));
      const result = await callServiceTool(tool, args, transport, new NoOpLogger(), auth);
      expect(result.isError).not.toBe(true);
      expect(transport.call).toHaveBeenLastCalledWith('workflow', expect.objectContaining({
        metadata: expect.objectContaining(forwardedIdentityHeaders(auth, secret)),
      }));
    }
    expect(transport.call).toHaveBeenCalledTimes(7);
  });

  // case: S-470.1
  it('filters the canonical workflow command catalog using the same predicate as calls', async () => {
    const { policy } = await resolvePolicy({});
    const tools = buildServiceTools([{
      schema: 'kb.service/1', id: 'workflow', name: 'Workflow', version: '1.0.0',
      runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
      commands: Object.values(workflowServiceCommands.commands),
    }]);
    const allowed = tools.filter(tool => authorize(policy, tool.name, tool.route.method === 'GET' ? 'GET' : 'POST'));
    expect(allowed.map(tool => tool.name).sort()).toEqual([
      'workflow__workflow_defs_list', 'workflow__workflow_defs_view',
      'workflow__workflow_runs_list', 'workflow__workflow_runs_view', 'workflow__workflow_runs_status',
      'workflow__workflow_runs_logs', 'workflow__workflow_health',
    ].sort());
    for (const tool of tools) {
      expect(authorize(policy, tool.name, tool.route.method === 'GET' ? 'GET' : 'POST'))
        .toBe(allowed.includes(tool));
    }
  });

  // case: S-470.4
  it('honors explicit denies for scoped and wildcard callers', async () => {
    const policy: Policy = { schemaVersion: '1.0', rules: [
      { action: '*', allow: ['*'] },
      { action: 'mcp.read', resource: 'workflow', deny: ['workflows:read'] },
    ] };
    expect(authorize(policy, 'workflow__workflow_defs_list', 'GET')).toBe(false);
    const wildcard = { ...reader, permissions: ['*', 'workflows:read'] };
    expect(authorize(policy, 'workflow__workflow_defs_list', 'GET', wildcard)).toBe(false);
  });
});
