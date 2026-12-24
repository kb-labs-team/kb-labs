import { describe, it, expect } from 'vitest';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { CliCommandDecl, IEntityRegistry, ManifestV3, RegistrySnapshot } from '@kb-labs/plugin-contracts';
import type { Permits } from '../mcp/authz.js';
import { resolveVisibleTools } from '../mcp/request-handler.js';
import { checkToolPluginPermissions } from '../mcp/tool-builder.js';

const allowAllPermits: Permits = () => true;

function makeRegistry(commands: CliCommandDecl[]): IEntityRegistry {
  const manifest: ManifestV3 = {
    schema: 'kb.plugin/3',
    id: '@kb-labs/demo',
    version: '1.0.0',
    cli: { commands },
  };
  const snapshot = {
    manifests: [
      {
        pluginId: '@kb-labs/demo',
        manifest,
        pluginRoot: '/plugins/demo',
        source: { kind: 'local', path: '/plugins/demo' },
      },
    ],
  } as unknown as RegistrySnapshot;
  return { snapshot: () => snapshot } as unknown as IEntityRegistry;
}

describe('S-253.6 scoped PAT isolation for same user', () => {
  // case: S-253.6
  it('returns independent catalogs and enforces tool calls for two PATs owned by the same user', async () => {
    const cache = new InMemoryCache();
    const registry = makeRegistry([
      {
        path: 'demo read',
        describe: 'Read demo state',
        handler: 'dist/read.js',
        operationType: 'read',
        requiredPermissions: [PERMISSIONS.PROJECTS_READ],
      },
      {
        path: 'demo deploy',
        describe: 'Mutate demo state',
        handler: 'dist/deploy.js',
        operationType: 'execute',
        requiredPermissions: [PERMISSIONS.WORKFLOWS_WRITE],
      },
    ]);

    const readOnlyPerms = ['plugin:@kb-labs/demo:access', PERMISSIONS.PROJECTS_READ];
    const devPerms = ['plugin:@kb-labs/demo:access', PERMISSIONS.PROJECTS_READ, PERMISSIONS.WORKFLOWS_WRITE];

    const readOnlyTools = await resolveVisibleTools({
      permits: allowAllPermits,
      authHeader: undefined,
      identityCacheKey: JSON.stringify({ t: 'acme', u: 'alice', ty: 'user', s: 'api-token', tok: 'pat-ro', p: readOnlyPerms }),
      callerPermissions: readOnlyPerms,
      tenantId: 'acme',
      cacheScope: '/projects/alpha',
      registry,
      cache,
    });

    const devTools = await resolveVisibleTools({
      permits: allowAllPermits,
      authHeader: undefined,
      identityCacheKey: JSON.stringify({ t: 'acme', u: 'alice', ty: 'user', s: 'api-token', tok: 'pat-dev', p: devPerms }),
      callerPermissions: devPerms,
      tenantId: 'acme',
      cacheScope: '/projects/alpha',
      registry,
      cache,
    });

    expect(readOnlyTools.map((t) => t.name)).toEqual(['kb-labs-demo__demo_read']);
    expect(devTools.map((t) => t.name)).toEqual(['kb-labs-demo__demo_read', 'kb-labs-demo__demo_deploy']);

    // Direct call check: mutating tool from dev catalog is denied for read-only PAT
    const deployTool = devTools.find((t) => t.name === 'kb-labs-demo__demo_deploy')!;
    expect(checkToolPluginPermissions(deployTool, readOnlyPerms).allowed).toBe(false);
    expect(checkToolPluginPermissions(deployTool, devPerms).allowed).toBe(true);
  });
});
