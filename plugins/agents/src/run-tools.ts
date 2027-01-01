import { realpath } from 'node:fs/promises';
import { useCache, useMcp } from '@kb-labs/sdk';
import type { AgentConfig, ToolPack } from './contracts/index.js';
import { createCoreToolPack, createSessionMemoryBridge } from './core/index.js';
import { projectToolApprovals } from './core/tools/project-tool-approvals.js';
import { sessionToolApprovals } from './core/tools/session-tool-approvals.js';
import { createToolConfirmation } from './core/tools/tool-policy-runtime.js';
import { ProjectMcpService } from './mcp/project-service.js';
import { isDelegatedPrincipal, isSecuredMode, resolveCallerUserId } from './rest/handlers/operator-gate.js';
import { createDefaultResponseRequirementsSelector } from './runtime/index.js';
import { AgentSDK } from './sdk/index.js';
import { createToolRegistry } from './tools/index.js';
import type { ToolContext } from './tools/types.js';
import { isToolPermittedByAccessProfile, type ThreadAccessProfileId } from './core/tools/access-profile.js';

export const DEFAULT_RUN_SETTINGS = {
  maxIterations: 50,
  temperature: 0.1,
  toolPolicy: 'auto',
} as const;

interface RunScope {
  workingDir: string;
  sessionStorageDir?: string;
  sessionId: string;
  task: string;
  runId: string;
  threads?: ToolContext['threads'];
  verbose?: boolean;
  accessProfile?: ThreadAccessProfileId;
}

export async function openRunTools(ctx: Parameters<typeof projectToolApprovals>[0] & Pick<import('@kb-labs/sdk').PluginContextV3, 'caller'>, scope: RunScope) {
  const root = await realpath(ctx.cwd || process.cwd());
  const { workingDir, task, sessionId, runId } = scope;
  const mcp = await realpath(workingDir) === root ? new ProjectMcpService(root) : undefined;
  const selector = createDefaultResponseRequirementsSelector();
  const securedMode = isSecuredMode(ctx);
  const profile = scope.accessProfile ?? 'all';
  const rawHeaders = ctx.hostContext && 'headers' in ctx.hostContext ? ctx.hostContext.headers : undefined;
  const headers: Record<string, string> = {};
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [key, value] of Object.entries(rawHeaders)) {
      const lower = key.toLowerCase();
      if (['authorization', 'cookie', 'x-csrf-token'].includes(lower) && typeof value === 'string' && value.trim()) {
        headers[lower] = value;
      }
    }
  }
  const registry = createToolRegistry({
    workingDir, sessionRootDir: root, securedMode,
    tenantId: ctx.tenantId, projectId: ctx.projectId, documentDatabase: ctx.platform?.documentDatabase,
    ...(mcp ? { pluginEnableEndpoint: {
      projectId: ctx.projectId,
      ...(process.env.KB_GATEWAY_URL ? { gatewayUrl: process.env.KB_GATEWAY_URL } : {}),
      ...(Object.keys(headers).length ? { headers } : {}),
    } } : {}),
    currentTask: task, sessionId, mcp, threads: scope.threads,
    verbose: scope.verbose ?? false, cache: useCache(),
    filesRead: new Set<string>(), filesReadHash: new Map<string, string>(),
    sessionMemory: createSessionMemoryBridge(scope.sessionStorageDir ?? workingDir, sessionId),
    responseRequirementsResolver: async ({ task: current, kernel }) =>
      selector.select({ state: kernel, messages: [], task: current ?? task }),
  });
  const approvals = projectToolApprovals(ctx);
  const sessionApprovals = sessionToolApprovals(ctx, { sessionId, workingDir, accessProfile: profile });
  const nonHumanPrincipal = isDelegatedPrincipal(ctx);
  const expectedActorId = resolveCallerUserId(ctx);
  const packs = mcp ? await mcp.activePacks({
    client: useMcp(),
    securedMode,
    allowedToolFilter: (_serverId, name) => isToolPermittedByAccessProfile(profile, {
      name, readOnly: false, capability: 'mcp', isMcp: true,
    }).allowed,
  }) : [];
  // The host owns the connections until the run ends. Neither a tier retry
  // nor an isolated vendor turn owns the transport or its credentials.
  function toolPacks(): ToolPack[] {
    return [createCoreToolPack(registry), ...packs.map(pack => ({
      id: pack.id, namespace: pack.namespace, version: pack.version,
      priority: pack.priority, conflictPolicy: pack.conflictPolicy,
      source: pack.source, mcpServerId: pack.mcpServerId, permissions: pack.permissions,
      capabilities: pack.capabilities, tools: pack.tools,
    }))];
  }
  return {
    registry, toolPacks, approvals, sessionApprovals,
    policy(mode: NonNullable<AgentConfig['toolPolicy']>['mode'], activity: Parameters<typeof createToolConfirmation>[0],
      getRootId: Parameters<typeof createToolConfirmation>[1], onChange: Parameters<typeof createToolConfirmation>[3]) {
      return {
        mode, accessProfile: profile, nonHumanPrincipal,
        isApproved: approvals.allows,
        isSessionCommandApproved: sessionApprovals.allowsCommand,
        isDevCommandApproved: sessionApprovals.allowsDevCommands,
        isEditApproved: sessionApprovals.allowsWorkspaceEdits,
        onManifestTouched: () => sessionApprovals.markManifestTouched(),
        canConfirm: async () => Boolean(activity && await getRootId()),
        confirm: createToolConfirmation(activity, getRootId, {
          projectId: ctx.projectId ?? root,
          runId,
          securedMode,
          expectedActorId,
          approvals,
          sessionApprovals,
          projectRoot: root,
        }, onChange),
      };
    },
    createRunner(config: AgentConfig) {
      const sdk = new AgentSDK();
      for (const pack of toolPacks()) { sdk.register(pack); }
      return sdk.createRunner({
        ...config,
        ...(securedMode && ctx.caller?.authenticated ? { rbac: { permissions: ctx.caller.permissions } } : {}),
      });
    },
    async dispose() {
      await Promise.allSettled(packs.splice(0).map(pack => pack.dispose()));
    },
  };
}

export type RunTools = Awaited<ReturnType<typeof openRunTools>>;
