import { describe, expect, it, vi } from 'vitest';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { createPluginContextV3 } from '@kb-labs/plugin-runtime';
import { noopUI } from '@kb-labs/plugin-contracts';
import type {
  CliCommandDecl,
  IEntityRegistry,
  ManifestV3,
  PluginContextDescriptor,
  RegistrySnapshot,
  RegistrySnapshotManifestEntry,
} from '@kb-labs/plugin-contracts';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import {
  McpToolCollisionError,
  buildAllTools,
  buildServiceTools,
  filterTools,
} from '../mcp/tool-builder.js';
import {
  buildMcpIdentityCacheKey,
  executeToolCall,
  resolveVisibleTools,
} from '../mcp/request-handler.js';
import { buildMcpCallerDescriptor } from '../mcp/authz.js';
import { callTool } from '../mcp/tool-router.js';

function makeEntry(
  pluginId: string,
  commands: CliCommandDecl[],
): RegistrySnapshotManifestEntry {
  const manifest: ManifestV3 = {
    schema: 'kb.plugin/3',
    id: pluginId,
    version: '1.0.0',
    cli: { commands },
  };
  return {
    pluginId,
    manifest,
    pluginRoot: `/plugins/${pluginId}`,
    source: { kind: 'local', path: `/plugins/${pluginId}` },
    packageName: pluginId,
    scope: 'project',
    origin: 'workspace',
    manifestPath: `/plugins/${pluginId}/manifest.json`,
    manifestKind: 'static',
  };
}

function makeRegistry(entries: RegistrySnapshotManifestEntry[]): IEntityRegistry & { snapshot: ReturnType<typeof vi.fn> } {
  const snap = { manifests: entries } as unknown as RegistrySnapshot;
  const snapshot = vi.fn(() => snap);
  return { snapshot } as unknown as IEntityRegistry & { snapshot: ReturnType<typeof vi.fn> };
}

describe('MCP Canonical RBAC, PAT Cache Isolation, Expiry, Caller Context, and Collision Guard', () => {
  // case: S-403.8
  it('rejects colliding normalized MCP tool names deterministically instead of overwriting', () => {
    // "@acme/release-pro" + "plan" and "@acme-release/pro" + "plan" both normalize to "acme-release-pro__plan"
    const collidingPlugins = {
      manifests: [
        makeEntry('@acme/release-pro', [
          { path: 'plan', describe: 'Plan A', handler: './dist/plan.js', operationType: 'read' },
        ]),
        makeEntry('@acme-release/pro', [
          { path: 'plan', describe: 'Plan B', handler: './dist/plan.js', operationType: 'read' },
        ]),
      ],
    };

    expect(() => filterTools(collidingPlugins, () => true)).toThrow(McpToolCollisionError);
    expect(() => buildAllTools(collidingPlugins)).toThrow(/acme-release-pro__plan/);

    // Intra-plugin whitespace vs underscore collision ("release approve" vs "release_approve")
    const intraPluginCollision = {
      manifests: [
        makeEntry('@acme/release-pro', [
          { path: 'release approve', describe: 'A', handler: './dist/a.js', operationType: 'execute' },
          { path: 'release_approve', describe: 'B', handler: './dist/b.js', operationType: 'execute' },
        ]),
      ],
    };
    expect(() => filterTools(intraPluginCollision, () => true)).toThrow(McpToolCollisionError);

    // Service command collision
    expect(() =>
      buildServiceTools([
        {
          schema: 'kb.service/1',
          id: 'workflow',
          name: 'Workflow',
          version: '1.0.0',
          runtime: { entry: 'dist/index.js', port: 1, healthCheck: '/health' },
          commands: [
            {
              kind: 'service',
              name: 'cron run',
              description: 'A',
              scope: 'project',
              category: 'workflow',
              jsonTest: {},
              flags: {},
              route: { method: 'POST', path: '/crons/run', mount: 'project-api' },
            },
            {
              kind: 'service',
              name: 'cron_run',
              description: 'B',
              scope: 'project',
              category: 'workflow',
              jsonTest: {},
              flags: {},
              route: { method: 'POST', path: '/crons/run2', mount: 'project-api' },
            },
          ],
        },
      ]),
    ).toThrow(McpToolCollisionError);
  });

  // case: S-402.5
  // case: S-403.2
  it('attaches canonical requiredPermissions, filters tools/list, and rejects unauthorized tools/call with KB_AUTH_FORBIDDEN', async () => {
    const entries = [
      makeEntry('@kb-labs/demo-plain', [
        { path: 'hello', describe: 'Say hello', handler: 'dist/commands/hello.js', operationType: 'read' },
      ]),
      makeEntry('@acme/release-pro', [
        { path: 'plan', describe: 'Plan release', handler: 'dist/commands/plan.js', operationType: 'read' },
        {
          path: 'approve',
          describe: 'Approve prod release',
          handler: 'dist/commands/approve.js',
          operationType: 'execute',
          requiredPermissions: ['approve-prod'],
        },
      ]),
    ];
    const registry = makeRegistry(entries);
    const allTools = buildAllTools({ manifests: entries });

    const approveTool = allTools.find((t) => t.name === 'acme-release-pro__approve');
    expect(approveTool?.requiredPermissions).toEqual([
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
    ]);

    const cache = new InMemoryCache();
    const executeSpy = vi.fn(async () => ({ ok: true as const, data: { ran: true }, executionTimeMs: 1 }));
    const container = {
      logger: new NoOpLogger(),
      executionBackend: { execute: executeSpy },
    } as unknown as PlatformContainer;

    // dev-alice on project-beta: lacks demo-plain access, holds only Tier-1 access on @acme/release-pro
    const alicePerms = ['plugin:@acme/release-pro:access', 'workflows:write'];
    const aliceVisible = await resolveVisibleTools({
      permits: () => true,
      authHeader: undefined,
      identityCacheKey: buildMcpIdentityCacheKey({
        tenantId: 'acme',
        principalType: 'user',
        source: 'cli-session',
        userId: 'dev-alice',
        projectId: 'project-beta',
        policyRevision: 2,
        permissions: alicePerms,
      }),
      callerPermissions: alicePerms,
      enforcePluginRbac: true,
      tenantId: 'acme',
      cacheScope: '/projects/project-beta',
      registry,
      cache,
    });

    expect(aliceVisible.map((t) => t.name)).toEqual(['acme-release-pro__plan']);

    // Direct tools/call on hidden kb-labs-demo-plain__hello returns KB_AUTH_FORBIDDEN (not UNKNOWN_TOOL)
    const deniedDemoCall = await executeToolCall({
      name: 'kb-labs-demo-plain__hello',
      args: {},
      visibleTools: aliceVisible,
      allTools,
      permits: () => true,
      callerPermissions: alicePerms,
      enforcePluginRbac: true,
      tenantId: 'acme',
      projectId: 'project-beta',
      resolvePlatform: () => container,
      logger: new NoOpLogger(),
    });
    expect(deniedDemoCall.isError).toBe(true);
    expect(deniedDemoCall.structuredContent).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugin:@kb-labs/demo-plain:access' },
      },
    });
    expect(executeSpy).not.toHaveBeenCalled();

    // Direct tools/call on hidden acme-release-pro__approve returns KB_AUTH_FORBIDDEN
    const deniedApproveCall = await executeToolCall({
      name: 'acme-release-pro__approve',
      args: {},
      visibleTools: aliceVisible,
      allTools,
      permits: () => true,
      callerPermissions: alicePerms,
      enforcePluginRbac: true,
      tenantId: 'acme',
      projectId: 'project-beta',
      resolvePlatform: () => container,
      logger: new NoOpLogger(),
    });
    expect(deniedApproveCall.isError).toBe(true);
    expect(deniedApproveCall.structuredContent).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugin:@acme/release-pro:approve-prod' },
      },
    });
    expect(executeSpy).not.toHaveBeenCalled();

    // Non-existent tool still returns KB_RUNTIME_MCP_UNKNOWN_TOOL
    const trulyMissing = await executeToolCall({
      name: 'ghost-plugin__missing',
      args: {},
      visibleTools: aliceVisible,
      allTools,
      permits: () => true,
      callerPermissions: alicePerms,
      enforcePluginRbac: true,
      tenantId: 'acme',
      projectId: 'project-beta',
      resolvePlatform: () => container,
      logger: new NoOpLogger(),
    });
    expect(trulyMissing.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_MCP_UNKNOWN_TOOL' },
    });

    // lead-dana lists and executes both plan and approve
    const danaPerms = [
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
    ];
    const danaVisible = await resolveVisibleTools({
      permits: () => true,
      authHeader: undefined,
      identityCacheKey: buildMcpIdentityCacheKey({
        tenantId: 'acme',
        principalType: 'user',
        source: 'cli-session',
        userId: 'lead-dana',
        projectId: 'project-alpha',
        policyRevision: 2,
        permissions: danaPerms,
      }),
      callerPermissions: danaPerms,
      enforcePluginRbac: true,
      tenantId: 'acme',
      cacheScope: '/projects/project-alpha',
      registry,
      cache,
    });
    expect(danaVisible.map((t) => t.name)).toEqual([
      'acme-release-pro__plan',
      'acme-release-pro__approve',
    ]);

    const danaCall = await executeToolCall({
      name: 'acme-release-pro__approve',
      args: {},
      visibleTools: danaVisible,
      allTools,
      permits: () => true,
      callerPermissions: danaPerms,
      enforcePluginRbac: true,
      tenantId: 'acme',
      projectId: 'project-alpha',
      resolvePlatform: () => container,
      logger: new NoOpLogger(),
    });
    expect(danaCall.isError).toBe(false);
    expect(executeSpy).toHaveBeenCalledOnce();
  });

  // case: S-401.8
  // case: S-399.14
  it('isolates visible tools cache across two PATs of the same user, policyRevision updates, and authorityValidUntil expiry', async () => {
    const entries = [
      makeEntry('@acme/release-pro', [
        { path: 'plan', describe: 'Plan', handler: 'dist/plan.js', operationType: 'read' },
        {
          path: 'approve',
          describe: 'Approve',
          handler: 'dist/approve.js',
          operationType: 'execute',
          requiredPermissions: ['approve-prod'],
        },
      ]),
    ];
    const registry = makeRegistry(entries);
    const cache = new InMemoryCache();

    const patAPerms = [
      'plugin:@acme/release-pro:access',
      'plugin:@acme/release-pro:approve-prod',
    ];
    const patBPerms = ['plugin:@acme/release-pro:access'];

    const patAKey = buildMcpIdentityCacheKey({
      tenantId: 'acme',
      principalType: 'pat',
      source: 'api-token',
      userId: 'usr_dana',
      tokenId: 'pat_A',
      projectId: 'project-open-a',
      policyRevision: 5,
      permissions: patAPerms,
    });
    const patBKey = buildMcpIdentityCacheKey({
      tenantId: 'acme',
      principalType: 'pat',
      source: 'api-token',
      userId: 'usr_dana',
      tokenId: 'pat_B',
      projectId: 'project-open-a',
      policyRevision: 5,
      permissions: patBPerms,
    });
    expect(patAKey).not.toBe(patBKey);

    const t0 = 1_700_000_000_000;
    const validUntil = t0 + 10_000;

    const toolsPatA = await resolveVisibleTools({
      permits: () => true,
      authHeader: undefined,
      identityCacheKey: patAKey,
      callerPermissions: patAPerms,
      enforcePluginRbac: true,
      authorityValidUntil: validUntil,
      now: t0,
      tenantId: 'acme',
      cacheScope: '/projects/open-a',
      registry,
      cache,
    });
    const toolsPatB = await resolveVisibleTools({
      permits: () => true,
      authHeader: undefined,
      identityCacheKey: patBKey,
      callerPermissions: patBPerms,
      enforcePluginRbac: true,
      authorityValidUntil: validUntil,
      now: t0,
      tenantId: 'acme',
      cacheScope: '/projects/open-a',
      registry,
      cache,
    });

    expect(toolsPatA.map((t) => t.name)).toEqual([
      'acme-release-pro__plan',
      'acme-release-pro__approve',
    ]);
    expect(toolsPatB.map((t) => t.name)).toEqual(['acme-release-pro__plan']);

    // Warm cache hit while now < authorityValidUntil
    registry.snapshot.mockClear();
    const warmPatA = await resolveVisibleTools({
      permits: () => true,
      authHeader: undefined,
      identityCacheKey: patAKey,
      callerPermissions: patAPerms,
      enforcePluginRbac: true,
      authorityValidUntil: validUntil,
      now: t0 + 5_000,
      tenantId: 'acme',
      cacheScope: '/projects/open-a',
      registry,
      cache,
    });
    expect(warmPatA).toHaveLength(2);
    expect(registry.snapshot).not.toHaveBeenCalled();

    // Expired authorityValidUntil (now >= authorityValidUntil) fails closed immediately without returning stale tools
    const expiredPatA = await resolveVisibleTools({
      permits: () => true,
      authHeader: undefined,
      identityCacheKey: patAKey,
      callerPermissions: patAPerms,
      enforcePluginRbac: true,
      authorityValidUntil: validUntil,
      now: validUntil,
      tenantId: 'acme',
      cacheScope: '/projects/open-a',
      registry,
      cache,
    });
    expect(expiredPatA).toEqual([]);

    const expiredCall = await executeToolCall({
      name: 'acme-release-pro__plan',
      args: {},
      visibleTools: toolsPatA,
      permits: () => true,
      callerPermissions: patAPerms,
      enforcePluginRbac: true,
      authorityValidUntil: validUntil,
      now: validUntil,
      tenantId: 'acme',
      resolvePlatform: () => ({ logger: new NoOpLogger() } as unknown as PlatformContainer),
      logger: new NoOpLogger(),
    });
    expect(expiredCall.isError).toBe(true);
    expect(expiredCall.structuredContent).toMatchObject({
      ok: false,
      error: { code: 'KB_AUTH_FORBIDDEN' },
    });
  });

  // case: S-403.3
  // case: S-403.6
  it('propagates PluginCallerDescriptor through tool-router into executeCommandV3 so ctx.caller.requirePermission works inside MCP tools', async () => {
    const entries = [
      makeEntry('@acme/release-pro', [
        {
          path: 'publish',
          describe: 'Publish release',
          handler: 'dist/commands/publish.js',
          operationType: 'execute',
        },
      ]),
    ];
    const [publishTool] = buildAllTools({ manifests: entries });

    const runWithCallerPermissions = async (permissions: readonly string[], force: boolean) => {
      const caller = buildMcpCallerDescriptor({
        authCtx: {
          type: 'user',
          source: 'api-token',
          tokenId: 'pat_test',
          userId: 'usr_actor',
          namespaceId: 'acme',
          projectId: 'project-alpha',
          tier: 'pro',
          policyRevision: 9,
          permissions: [...permissions],
        },
        authMode: 'secured',
        projectId: 'project-alpha',
        callerPermissions: permissions,
      });

      let capturedDescriptor: PluginContextDescriptor | undefined;
      const container = {
        logger: new NoOpLogger(),
        executionBackend: {
          execute: vi.fn(async (req: { descriptor: PluginContextDescriptor; input: unknown }) => {
            capturedDescriptor = req.descriptor;
            const { context } = createPluginContextV3({
              descriptor: req.descriptor,
              platform: { logger: new NoOpLogger() } as unknown as Parameters<typeof createPluginContextV3>[0]['platform'],
              ui: noopUI,
              cwd: '/workspace',
            });
            const flags = (req.input as { flags?: { force?: boolean } }).flags;
            if (flags?.force) {
              context.caller.requirePermission('force-push');
            }
            return { ok: true as const, data: { published: true, force: Boolean(flags?.force) }, executionTimeMs: 1 };
          }),
        },
      } as unknown as PlatformContainer;

      const res = await callTool(
        publishTool!,
        { force, json: true },
        'acme',
        () => container,
        permissions,
        'project-alpha',
        'secured',
        'usr_actor',
        caller,
      );
      return { res, capturedDescriptor };
    };

    // dev-alice (only Tier-1 access): force=false succeeds, force=true throws KB_AUTH_FORBIDDEN via ctx.caller.requirePermission('force-push')
    const aliceNonForce = await runWithCallerPermissions(['plugin:@acme/release-pro:access'], false);
    expect(aliceNonForce.res.success).toBe(true);
    expect(aliceNonForce.capturedDescriptor?.caller).toMatchObject({
      principalId: 'pat_test',
      principalType: 'pat',
      userId: 'usr_actor',
      policyRevision: 9,
    });

    await expect(
      runWithCallerPermissions(['plugin:@acme/release-pro:access'], true),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_FORBIDDEN',
    });

    // lead-dana (holds force-push): force=true succeeds
    const danaForce = await runWithCallerPermissions(
      ['plugin:@acme/release-pro:access', 'plugin:@acme/release-pro:force-push'],
      true,
    );
    expect(danaForce.res.success).toBe(true);
  });
});
