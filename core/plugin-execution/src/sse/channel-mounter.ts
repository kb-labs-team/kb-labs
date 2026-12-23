import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createSseStream, type SseStream } from "@kb-labs/shared-http";
import { createErrorEnvelope, ErrorEnvelopeError, type ILogger } from "@kb-labs/core-platform";
import { createUxFailureResult } from "@kb-labs/core-platform/ux-result";
import {
  DEFAULT_PERMISSIONS,
  restrictActivityPermissions,
  restrictAnalyticsReadPermissions,
  type EventStreamInput,
  type ManifestV3,
  type PluginContextDescriptor,
  type RestHostContext,
} from "@kb-labs/plugin-contracts";
import type { ExecutionBackend } from "../types.js";
import { createExecutionId, normalizeHeaders } from "../utils.js";
import {
  createStreamRevocationWatcher,
  evaluatePluginSurfaceAccess,
  resolvePluginExecutionCaller,
  stripInternalAuthHeaders,
  type PluginMounterIdentity,
  type StreamAuthorizer,
  type StreamEventBusLike,
  type StreamRevocationEvent,
} from "../caller-authz.js";

export interface MountEventStreamsOptions {
  backend: ExecutionBackend;
  logger: ILogger;
  serviceId: string;
  pluginRoot: string;
  workspaceRoot: string;
  resolveIdentity?: (
    request: FastifyRequest,
  ) => PluginMounterIdentity | undefined | Promise<PluginMounterIdentity | undefined>;
  securedMode?: boolean;
  internalSecret?: string;
  enforcePluginAccess?: boolean;
  localSimulatePermissions?: readonly string[];
  streamAuthorizer?: StreamAuthorizer;
  onRevocationSubscribe?: (listener: (event?: StreamRevocationEvent) => void) => () => void;
  eventBus?: StreamEventBusLike;
  revocationSweepIntervalMs?: number;
  basePath?: string;
  defaultTimeoutMs?: number;
  defaultKeepAliveMs?: number;
}

/** Mount manifest-declared plugin SSE streams with a host-owned connection. */
export async function mountEventStreams(
  server: FastifyInstance,
  manifest: ManifestV3,
  options: MountEventStreamsOptions,
): Promise<{ mounted: number; errors: string[] }> {
  const streams = manifest.sse?.streams ?? [];
  const errors: string[] = [];
  let mounted = 0;
  for (const declaration of streams) {
    const path = `${options.basePath ?? ""}${declaration.path}`;
    try {
      server.get(path, async (request: FastifyRequest, reply: FastifyReply) => {
        const requestId =
          typeof request.headers["x-request-id"] === "string"
            ? request.headers["x-request-id"]
            : createExecutionId();
        const traceId =
          typeof request.headers["x-trace-id"] === "string"
            ? request.headers["x-trace-id"]
            : createExecutionId();
        const resolvedIdentity = await options.resolveIdentity?.(request);
        const callerResolution = resolvePluginExecutionCaller(
          {
            pluginId: manifest.id,
            requestHeaders: request.headers,
            resolvedIdentity,
            hasIdentityResolver: Boolean(options.resolveIdentity),
            securedMode: options.securedMode,
            internalSecret: options.internalSecret,
            localSimulatePermissions: options.localSimulatePermissions,
            enforcePluginAccess: options.enforcePluginAccess,
          },
          requestId,
        );
        if (!callerResolution.ok) {
          return reply
            .code(callerResolution.statusCode)
            .send(createUxFailureResult(callerResolution.envelope));
        }

        const surfaceAccess = evaluatePluginSurfaceAccess({
          pluginId: manifest.id,
          surface: declaration,
          effectivePermissions: callerResolution.effectivePermissions,
          enforceTier1Access: callerResolution.enforceTier1Access,
          enforceTier2Capabilities: callerResolution.enforceTier2Capabilities,
          correlationId: requestId,
        });
        if (!surfaceAccess.allowed) {
          return reply
            .code(surfaceAccess.statusCode)
            .send(createUxFailureResult(surfaceAccess.envelope));
        }

        const { identity, caller, isSecuredMode, mode, effectivePermissions } = callerResolution;
        const headers = stripInternalAuthHeaders(normalizeHeaders(request.headers));
        const declared =
          declaration.permissions ??
          manifest.permissions ??
          DEFAULT_PERMISSIONS;
        const governanceGrants = identity ? effectivePermissions : undefined;
        const permissions = restrictAnalyticsReadPermissions(
          restrictActivityPermissions(declared, governanceGrants),
          governanceGrants,
        );
        const rawStream = createSseStream(request, reply, {
          logger: options.logger.child({ pluginId: manifest.id }),
          serviceId: options.serviceId,
          requestId,
          traceId,
          route: path,
          keepAliveMs:
            declaration.keepAliveMs ?? options.defaultKeepAliveMs ?? 30_000,
        });

        const watcher = createStreamRevocationWatcher({
          context: {
            pluginId: manifest.id,
            surface: "sse",
            path: declaration.path,
            tenantId: caller.tenantId,
            projectId: caller.projectId,
            caller,
            tokenId: callerResolution.tokenId,
            initialAuthorityValidUntil: callerResolution.authorityValidUntil,
            requiredPermissions: surfaceAccess.requiredPermissions,
            headers: request.headers,
          },
          streamAuthorizer: options.streamAuthorizer,
          onRevocationSubscribe: options.onRevocationSubscribe,
          eventBus: options.eventBus,
          revocationSweepIntervalMs: options.revocationSweepIntervalMs,
          onRevoked: (_reason, missingPermission) => {
            rawStream.send(
              "error",
              createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                correlationId: requestId,
                details: {
                  permission:
                    missingPermission ??
                    surfaceAccess.requiredPermissions[0] ??
                    `plugin:${manifest.id}:access`,
                },
              }),
            );
            rawStream.close("permission_revoked");
          },
        });
        rawStream.onCleanup(() => watcher.dispose());

        const guardedStream: SseStream = {
          ...rawStream,
          send(event, data, id) {
            if (watcher.isRevoked()) {
              return false;
            }
            if (
              callerResolution.authorityValidUntil !== undefined &&
              !options.streamAuthorizer &&
              Date.now() >= callerResolution.authorityValidUntil
            ) {
              void watcher.recheck();
              return false;
            }
            return rawStream.send(event, data, id);
          },
        };

        const hostContext: RestHostContext = {
          host: "rest",
          ...(identity?.canApprove ? { canApprove: true } : {}),
          method: request.method,
          path: request.url,
          headers,
          query: request.query as Record<string, string> | undefined,
          body: undefined,
          requestId,
          traceId,
          ...(identity?.tenantId ? { tenantId: identity.tenantId } : {}),
          ...(identity?.userId ? { userId: identity.userId } : {}),
          ...(isSecuredMode ? { securedMode: true } : {}),
        };
        const descriptor: PluginContextDescriptor = {
          hostType: "rest",
          pluginId: manifest.id,
          pluginVersion: manifest.version,
          requestId,
          ...(identity ? { projectId: identity.projectId, tenantId: identity.tenantId } : {}),
          ...(caller.userId ? { userId: caller.userId } : {}),
          caller,
          mode,
          permissions,
          hostContext,
          configSection: manifest.configSection,
        };
        const execute = async (input: EventStreamInput) => {
          const executionId = createExecutionId();
          const result = await options.backend.execute({
            executionId,
            descriptor: { ...descriptor, executionId },
            pluginRoot: options.pluginRoot,
            handlerRef: declaration.handler,
            input,
            workspace: { type: "local", cwd: options.workspaceRoot },
            timeoutMs: declaration.timeoutMs ?? options.defaultTimeoutMs,
          });
          if (!result.ok) {
            throw new ErrorEnvelopeError(result.error.envelope);
          }
        };
        rawStream.onError((error) => {
          void execute({ event: "error", error, sender: guardedStream }).catch(
            (handlerError) => {
              if (handlerError instanceof ErrorEnvelopeError) {
                rawStream.send("error", handlerError.envelope);
              } else {
                options.logger.error("SSE error handler transport failed", handlerError instanceof Error ? handlerError : new Error(String(handlerError)), { pluginId: manifest.id, path });
              }
            },
          );
        });
        try {
          await execute({ event: "connect", sender: guardedStream });
        } catch (error) {
          watcher.dispose();
          if (!(error instanceof ErrorEnvelopeError)) {throw error;}
          rawStream.send("error", error.envelope);
          rawStream.close("handler_error");
          return;
        }
        rawStream.onCleanup(() => {
          void execute({ event: "disconnect" }).catch((error) => {
            if (!(error instanceof ErrorEnvelopeError)) {options.logger.error("SSE disconnect transport failed", error instanceof Error ? error : new Error(String(error)), { pluginId: manifest.id, path });}
          });
        });
        await rawStream.closed;
      });
      mounted += 1;
    } catch (error) {
      errors.push(
        `${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { mounted, errors };
}
