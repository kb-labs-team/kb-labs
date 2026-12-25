import { describe, it, expect } from 'vitest';
import {
  EXTERNAL_MCP_CLIENTS,
  flattenRbacCatalogPermissions,
  renderExternalMcpSetup,
} from '../../src/studio/external-mcp-config';

describe('S-411.1 / S-411.2 Studio External MCP Connect renderer', () => {
  const url = 'https://hub.example.com/api/v1/projects/proj-alpha/mcp';

  // case: S-411.2
  it('matches CLI formats across all supported vendors in local and secured modes', () => {
    expect(EXTERNAL_MCP_CLIENTS).toEqual(['gemini', 'claude', 'codex', 'agy', 'cursor']);

    const localGemini = renderExternalMcpSetup('gemini', url, false);
    expect(localGemini.auth).toBe('none');
    expect(localGemini.config).not.toContain('Authorization');
    expect(localGemini.command).toBe(`gemini mcp add --transport http kb-labs '${url}'`);

    const securedClaude = renderExternalMcpSetup('claude', url, true);
    expect(securedClaude.auth).toBe('Bearer ${KB_MCP_TOKEN}');
    expect(JSON.parse(securedClaude.config).mcpServers['kb-labs'].headers).toEqual({
      Authorization: 'Bearer ${KB_MCP_TOKEN}',
    });
    expect(securedClaude.command).toContain("'Authorization: Bearer ${KB_MCP_TOKEN}'");

    const securedAgy = renderExternalMcpSetup('agy', url, true);
    expect(JSON.parse(securedAgy.config).mcpServers['kb-labs'].serverUrl).toBe(url);
    expect(securedAgy.command).toContain("'Authorization: Bearer ${KB_MCP_TOKEN}'");

    const securedCodex = renderExternalMcpSetup('codex', url, true);
    expect(securedCodex.config).toContain('bearer_token_env_var = "KB_MCP_TOKEN"');
    expect(securedCodex.command).toContain('--bearer-token-env-var KB_MCP_TOKEN');

    const cursor = renderExternalMcpSetup('cursor', url, true);
    expect(cursor.command).toBeUndefined();
    expect(JSON.parse(cursor.config).mcpServers['kb-labs'].url).toBe(url);
  });

  it('flattens platform permissions, Tier-1 plugin access, and Tier-2 plugin capabilities from RBAC catalog payload', () => {
    const flattened = flattenRbacCatalogPermissions({
      data: {
        platformPermissions: [
          { id: '*', title: 'All' },
          { id: 'projects:read', title: 'Read projects' },
          { permissionId: 'workflows:read', title: 'Read workflows' },
          { id: 'projects:read', title: 'Duplicate' },
        ],
        plugins: [
          {
            pluginId: '@kb-labs/release',
            accessPermissionId: 'plugin:@kb-labs/release:access',
            capabilities: [
              { id: 'plugin:@kb-labs/release:approve-prod', title: 'Approve prod' },
              { permissionId: 'plugin:@kb-labs/release:publish', title: 'Publish' },
            ],
          },
          {
            pluginId: '@acme/legacy',
            accessPermission: { permissionId: 'plugin:@acme/legacy:access' },
            permissions: [
              { id: 'plugin:@acme/legacy:run', title: 'Run legacy' },
            ],
          },
        ],
      },
    });

    expect(flattened).toEqual([
      { value: 'projects:read', label: 'Read projects (projects:read)' },
      { value: 'workflows:read', label: 'Read workflows (workflows:read)' },
      {
        value: 'plugin:@kb-labs/release:access',
        label: '@kb-labs/release access (plugin:@kb-labs/release:access)',
      },
      {
        value: 'plugin:@kb-labs/release:approve-prod',
        label: '@kb-labs/release: Approve prod (plugin:@kb-labs/release:approve-prod)',
      },
      {
        value: 'plugin:@kb-labs/release:publish',
        label: '@kb-labs/release: Publish (plugin:@kb-labs/release:publish)',
      },
      {
        value: 'plugin:@acme/legacy:access',
        label: '@acme/legacy access (plugin:@acme/legacy:access)',
      },
      {
        value: 'plugin:@acme/legacy:run',
        label: '@acme/legacy: Run legacy (plugin:@acme/legacy:run)',
      },
    ]);
  });
});
