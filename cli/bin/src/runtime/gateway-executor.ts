/**
 * Gateway Executor — thin client execution path.
 *
 * When Gateway is available (Host Agent IPC or HTTP credentials),
 * plugin commands execute remotely instead of locally.
 *
 * CLI → resolveTransport() → IGatewayClient.execute() → stream events → render
 *
 * Ctrl+C → client.cancel(executionId) → Gateway aborts execution (CC2).
 */

import type { ExecutionEvent } from '@kb-labs/core-contracts';
import type { IGatewayClient, GatewayExecuteRequest, GatewayProjectCommandRequest } from '@kb-labs/sdk/gateway';
import { HttpSseGatewayTransport, resolveTransport, TerminalEventRenderer } from '@kb-labs/cli-runtime/gateway';
import type { RegisteredCommand } from '@kb-labs/cli-commands';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';
import type { CliResultWriter } from './result-serializer.js';
import { randomUUID } from 'node:crypto';

export interface GatewayExecutionOptions {
  commandId: string;
  projectId?: string;
  /**
   * When true (or omitted while `client.executeProject` exists), routes to the
   * installed host project runtime (`/api/v1/projects/:id/rest/commands/execute`).
   * When false, dispatches via `/api/v1/execute` carrying `projectId` and `commandPath`.
   */
  useProjectRuntime?: boolean;
  cwd?: string;
  argv: string[];
  flags: Record<string, unknown>;
  manifestCmd: RegisteredCommand | undefined;
  resultWriter: CliResultWriter;
}

export function pluginCommandUnavailable(commandPath: string): ErrorEnvelopeError {
  return new ErrorEnvelopeError(createErrorEnvelope('KB_PLUGIN_CONTRACT_VIOLATION', {
    message: `Plugin command "${commandPath}" has no executable handler in its manifest.`,
    hint: 'Run `kb marketplace plugins doctor --scope platform` to inspect the installed manifest, then update or rebuild the plugin with its command handler.',
    details: { command: commandPath },
  }));
}

/**
 * Try to resolve a Gateway transport.
 * Returns null if no Gateway is available (fall back to local execution).
 */
export async function tryResolveGateway(gatewayUrl: string): Promise<IGatewayClient> {
  return resolveTransport(gatewayUrl);
}

/** Verified installed local hosts use their authenticated Gateway, never the Workspace Agent socket. */
export function resolveProjectRuntimeGateway(gatewayUrl: string): IGatewayClient {
  return new HttpSseGatewayTransport({ gatewayUrl, credentialKind: 'either' });
}

function buildGatewayExecutionRequests(
  manifestCmd: RegisteredCommand,
  options: GatewayExecutionOptions,
): { request: GatewayExecuteRequest; projectRequest: GatewayProjectCommandRequest } {
  const v3Manifest = manifestCmd.manifest.v3Manifest;
  const pluginId = v3Manifest?.id || manifestCmd.manifest.id;
  const commandPath = manifestCmd.manifest.segments.join(' ');
  const cliCommand = v3Manifest?.cli?.commands?.find((c) => c.path === commandPath);
  const handlerParts = cliCommand?.handler?.split('#') ?? [];
  const handlerRef = handlerParts[0] ?? '';
  const exportName = handlerParts[1] ?? 'default';

  const request: GatewayExecuteRequest = {
    pluginId,
    handlerRef,
    exportName,
    ...(commandPath ? { commandPath } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
    input: { argv: options.argv, flags: options.flags },
  };
  const projectRequest: GatewayProjectCommandRequest = {
    requestId: randomUUID(),
    pluginId,
    commandPath,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    input: { argv: options.argv, flags: options.flags },
  };
  return { request, projectRequest };
}

function shouldRouteThroughProjectRuntime(
  client: IGatewayClient,
  projectId: string | undefined,
  explicitPreference: boolean | undefined,
): boolean {
  if (explicitPreference === true && projectId && !client.executeProject) {
    throw new Error('The selected Gateway transport cannot execute through a project runtime.');
  }
  return Boolean(projectId) && (explicitPreference ?? Boolean(client.executeProject)) && Boolean(client.executeProject);
}

function renderAndCaptureEvent(
  event: ExecutionEvent,
  renderer: TerminalEventRenderer,
  resultWriter: CliResultWriter,
): number | undefined {
  const jsonOutputMode = process.env.KB_OUTPUT_MODE === 'json';
  if (jsonOutputMode && event.type === 'execution:output') {
    process.stderr.write(event.data);
  } else {
    renderer.render(event);
  }

  if (event.type === 'execution:done') {
    const exitCode = event.exitCode ?? 0;
    if (jsonOutputMode && exitCode === 0) {
      resultWriter({
        ok: true,
        data: event.metadata?.result ?? null,
        ...(event.metadata?.executionOwner === 'project-runtime' ? {
          meta: { execution: { owner: event.metadata.executionOwner, projectId: event.metadata.projectId, mode: event.metadata.executionMode } },
        } : {}),
      });
    }
    return exitCode;
  }

  if (event.type === 'execution:error' && jsonOutputMode) {
    resultWriter({ ok: false, error: event.error });
  }
  return undefined;
}

/**
 * Execute a plugin command via Gateway (thin client mode).
 *
 * Returns exit code from the execution:done event.
 * Handles Ctrl+C by sending cancel request to Gateway.
 */
export async function executeViaGateway(
  client: IGatewayClient,
  options: GatewayExecutionOptions,
): Promise<number> {
  const { commandId, manifestCmd, resultWriter, projectId } = options;
  if (!manifestCmd) {
    throw pluginCommandUnavailable(commandId);
  }

  const { request, projectRequest } = buildGatewayExecutionRequests(manifestCmd, options);
  const useProjectRuntime = shouldRouteThroughProjectRuntime(client, projectId, options.useProjectRuntime);
  const renderer = new TerminalEventRenderer();
  let exitCode = 1;
  let executionId: string | undefined;
  let cancelled = false;

  const onSigint = () => {
    if (!cancelled && (useProjectRuntime || executionId)) {
      cancelled = true;
      const cancellationId = useProjectRuntime && !executionId ? projectRequest.requestId : executionId;
      if (cancellationId) { void client.cancel(cancellationId, 'user'); }
    }
  };
  process.on('SIGINT', onSigint);

  try {
    const events = useProjectRuntime && projectId
      ? client.executeProject!(projectId, projectRequest)
      : client.execute(request);

    for await (const event of events) {
      if (!executionId && 'executionId' in event) {
        executionId = event.executionId;
      }
      const doneCode = renderAndCaptureEvent(event, renderer, resultWriter);
      if (doneCode !== undefined) {
        exitCode = doneCode;
      }
    }
    if (cancelled) { exitCode = 130; }
  } catch (error) {
    if (!cancelled) { throw error; }
    exitCode = 130;
  } finally {
    process.removeListener('SIGINT', onSigint);
    renderer.finish();
    await client.close();
  }

  return exitCode;
}
