/**
 * Tool router — executes a resolved McpTool by routing through the same V3
 * command pipeline the CLI uses (executeCommandV3). Plugin output is captured
 * via the platform's uiProvider mechanism.
 */

import path from 'node:path';
import { executeCommandV3 } from '@kb-labs/cli-runtime';

type ExecuteCommandV3Options = Parameters<typeof executeCommandV3>[0];
import {
  noopUI,
  restrictActivityPermissions,
  restrictAnalyticsReadPermissions,
  type PlatformServices,
  type PluginCallerDescriptor,
  type UIOutput,
} from '@kb-labs/plugin-contracts';
import type { PlatformContainer } from '@kb-labs/core-runtime';
import type { ErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { callOutput } from './output-capture.js';
import type { McpTool } from './tool-builder.js';

export type ToolCallResult = {
  success: true;
  output: string;
  structured: UIOutput[];
  kbSurface?: Record<string, unknown>;
  exitCode: 0;
} | {
  success: false;
  output: string;
  exitCode: number;
  error: ErrorEnvelope;
};

/** Tenant → platform container. Default returns the global container; platform overrides for isolation. */
export type PlatformResolver = (tenantId: string) => PlatformContainer;

/**
 * Resolve a manifest handler reference (e.g. "dist/commands/x.js" or
 * "commands/x.js#handler") to an absolute path under the plugin's dist/.
 * Mirrors the CLI plugin-executor so MCP and CLI execution stay identical.
 */
function resolveHandlerPath(pluginRoot: string, handler: string): string {
  const relative = handler.split('#')[0] ?? handler;
  return relative.startsWith('dist/')
    ? path.resolve(pluginRoot, relative)
    : path.resolve(pluginRoot, 'dist', relative);
}

/** Project a PlatformContainer onto the PlatformServices surface executeCommandV3 consumes. */
function createPlatformServices(container: PlatformContainer): PlatformServices {
  return {
    logger: container.logger,
    llm: container.llm,
    embeddings: container.embeddings,
    vectorStore: container.vectorStore,
    cache: container.cache,
    config: container.config,
    storage: container.storage,
    analytics: container.analytics,
    eventBus: container.eventBus,
    invoke: container.invoke,
    documentDatabase: container.documentDatabase,
    kvStore: container.kvStore,
    logs: container.logs,
  };
}

function serializeMachineResult(result: { ok: true; data: unknown; meta?: unknown }): string {
  try {
    return JSON.stringify(result) ?? 'null';
  } catch {
    return 'The command succeeded, but its result could not be represented as JSON.';
  }
}

function bindCallerToContainer(
  container: PlatformContainer,
  caller: PluginCallerDescriptor | undefined,
): PlatformContainer {
  if (!caller || ('hasExecutionBackend' in container && !container.hasExecutionBackend)) {
    return container;
  }
  const backend = container.executionBackend;
  if (!backend || typeof backend.execute !== 'function') {
    return container;
  }
  const wrappedBackend = new Proxy(backend, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return (
          request: Parameters<typeof backend.execute>[0],
          options?: Parameters<typeof backend.execute>[1],
        ) =>
          target.execute(
            request.descriptor && request.descriptor.caller === undefined
              ? { ...request, descriptor: { ...request.descriptor, caller } }
              : request,
            options,
          );
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });

  return new Proxy(container, {
    get(target, prop, receiver) {
      if (prop === 'executionBackend') {
        return wrappedBackend;
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export async function callTool(
  tool: McpTool,
  args: Record<string, unknown>,
  tenantId: string,
  resolvePlatform: PlatformResolver,
  callerPermissions: readonly string[] = [],
  projectId?: string,
  mode?: 'local' | 'secured',
  userId?: string,
  caller?: PluginCallerDescriptor,
): Promise<ToolCallResult> {
  const output = { text: [] as string[], structured: [] as UIOutput[] };
  const effectiveMode = mode ?? 'secured';
  const effectiveTenantId = effectiveMode === 'local' && (!tenantId || tenantId === 'anonymous') ? 'local' : tenantId;
  const container = resolvePlatform(effectiveTenantId);
  const effectiveContainer = bindCallerToContainer(container, caller);
  let error: ErrorEnvelope | undefined;
  let normalizedResult: { ok: true; data: unknown; meta?: unknown } | undefined;

  const execOptions: ExecuteCommandV3Options & { caller?: PluginCallerDescriptor } = {
    binaryName: 'kb',
    pluginId: tool.pluginId,
    pluginVersion: tool.version,
    commandPath: tool.commandPath,
    onError: (envelope) => { error = envelope; },
    onResult: (result) => { normalizedResult = result; },
    pluginRoot: tool.pluginRoot,
    handlerPath: resolveHandlerPath(tool.pluginRoot, tool.handlerPath),
    argv: [],
    flags: args,
    tenantId: effectiveTenantId,
    userId,
    ...(caller !== undefined ? { caller } : {}),
    projectId,
    mode: effectiveMode,
    ui: noopUI,
    platform: createPlatformServices(container),
    platformContainer: effectiveContainer,
    permissions: restrictAnalyticsReadPermissions(
      restrictActivityPermissions(tool.permissions, callerPermissions),
      callerPermissions,
    ),
    quotas: tool.permissions?.quotas,
  };

  const exitCode = await callOutput.run(output, () => executeCommandV3(execOptions));

  const presentationText = output.text.join('\n');
  if (exitCode === 0) {
    // Server-side fail-closed producer binding for opt-in `_meta.kbSurface` (`ADR-0075 §4`, `S-495.3`).
    let kbSurface: Record<string, unknown> | undefined;
    const rawMeta = normalizedResult?.meta;
    const rawData = normalizedResult?.data;
    const candidate =
      (rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>).kbSurface
        : undefined) ??
      (rawData && typeof rawData === 'object' && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>).kbSurface
        : undefined);
    if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
      const rec = candidate as Record<string, unknown>;
      if (
        rec.schema === 'kb.studio-surface/1' &&
        rec.provider === 'plugin' &&
        rec.ownerId === tool.pluginId
      ) {
        kbSurface = rec;
      }
    }
    const shouldReturnMachineResult =
      args.json === true || presentationText.length === 0 || Boolean(kbSurface);
    const text = shouldReturnMachineResult && normalizedResult
      ? serializeMachineResult(normalizedResult)
      : presentationText;
    return {
      success: true,
      output: text,
      structured: output.structured,
      ...(kbSurface ? { kbSurface } : {}),
      exitCode: 0,
    };
  }
  const shouldReturnMachineResult = args.json === true || presentationText.length === 0;
  const text = shouldReturnMachineResult && normalizedResult
    ? serializeMachineResult(normalizedResult)
    : presentationText;
  if (!error) {throw new Error(`MCP tool ${tool.name} exited ${exitCode} without a normalized error envelope.`);}
  return {
    success: false,
    output: text,
    exitCode,
    error,
  };
}
