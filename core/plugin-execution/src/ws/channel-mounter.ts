/**
 * @module @kb-labs/plugin-execution/ws/channel-mounter
 *
 * Mount plugin WebSocket channels to Fastify server.
 * Follows the same pattern as route-mounter but for WebSocket channels.
 */

import type {
  FastifyInstance,
  FastifyPluginCallback,
  FastifyReply,
  FastifyRequest,
  RouteShorthandOptions,
} from 'fastify';
import fastifyWebsocket, { type WebsocketHandler, type WebsocketPluginOptions } from '@fastify/websocket';
import type {
  ManifestV3,
  PluginContextDescriptor,
  WebSocketHostContext,
  WSInputReference,
  WSMessage,
} from '@kb-labs/plugin-contracts';
import { webSocketFrameTopic, matchesPermissionPattern, DEFAULT_PERMISSIONS, restrictActivityPermissions, restrictAnalyticsReadPermissions } from '@kb-labs/plugin-contracts';
import { withTransientEventBus, createErrorEnvelope, ErrorEnvelopeError, type IPlatformAdapters } from '@kb-labs/core-platform';
import { createUxFailureResult } from '@kb-labs/core-platform/ux-result';
import type { ExecutionBackend } from '../types.js';
import { connectionRegistry } from './connection-registry.js';
import { createExecutionId, normalizeHeaders } from '../utils.js';
import {
  createStreamRevocationWatcher,
  evaluatePluginSurfaceAccess,
  resolvePluginExecutionCaller,
  stripInternalAuthHeaders,
  type PluginCallerResolution,
  type PluginMounterIdentity,
  type StreamAuthorizer,
  type StreamEventBusLike,
  type StreamRevocationEvent,
  type SurfaceAuthorizationDecision,
} from '../caller-authz.js';

interface PreVerifiedWsAuth {
  readonly callerResolution: Extract<PluginCallerResolution, { ok: true }>;
  readonly surfaceAccess: Extract<SurfaceAuthorizationDecision, { allowed: true }>;
  readonly requestId: string;
  readonly traceId: string;
}

const PRE_VERIFIED_WS_AUTH = Symbol('kb.ws.preVerifiedAuth');

type WsUpgradeRequest = FastifyRequest & {
  [PRE_VERIFIED_WS_AUTH]?: PreVerifiedWsAuth;
};

export interface MountWebSocketChannelsOptions {
  /** Execution backend */
  backend: ExecutionBackend;

  /** Runtime platform whose adapter:call server services the WS host operations. */
  hostPlatform: IPlatformAdapters & { setAdapter(key: string, instance: unknown): void };

  /** Plugin root directory */
  pluginRoot: string;

  /** Workspace root directory */
  workspaceRoot: string;

  /** Resolve identity at the same trusted boundary as REST routes. */
  resolveIdentity?: (
    request: FastifyRequest,
  ) => PluginMounterIdentity | undefined | Promise<PluginMounterIdentity | undefined>;

  /** Enforce fail-closed authentication when enabled. */
  securedMode?: boolean;

  /** Internal Gateway secret for verifying `x-kb-auth-*` headers directly when `resolveIdentity` is omitted. */
  internalSecret?: string;

  /** Explicitly control Tier-1 `plugin:<pluginId>:access` enforcement in secured mode. */
  enforcePluginAccess?: boolean;

  /** Simulated restricted permissions in `local` mode (`policy.localSimulatePermissions`). */
  localSimulatePermissions?: readonly string[];

  /** Live stream authorizer re-evaluated on `rbac.updated` / sweep / inbound frames (`S-399.6`, `S-402.3`, `S-403.6`). */
  streamAuthorizer?: StreamAuthorizer;

  /** Optional direct revocation listener subscription. */
  onRevocationSubscribe?: (listener: (event?: StreamRevocationEvent) => void) => () => void;

  /** Optional event bus (`rbac.updated`, `auth.revoked`) triggering immediate stream re-evaluation. */
  eventBus?: StreamEventBusLike;

  /** Bounded periodic revocation sweep interval in ms (default: 500, capped <= 1000). */
  revocationSweepIntervalMs?: number;

  /** WebSocket close code sent on live capability revocation (default: 4403). */
  revocationCloseCode?: number;

  /** Base path prefix (optional, defaults to /v1/ws/plugins/{manifest.id}) */
  basePath?: string;

  /** Default timeout in ms (optional, default: 300000 = 5 minutes) */
  defaultTimeoutMs?: number;

  /** Default max message size in bytes (optional, default: 1MB) */
  defaultMaxMessageSize?: number;
}

/**
 * Mount plugin WebSocket channels to Fastify server.
 */
export async function mountWebSocketChannels(
  server: FastifyInstance,
  manifest: ManifestV3,
  options: MountWebSocketChannelsOptions
): Promise<{ mounted: number; errors: string[] }> {
  const errors: string[] = [];
  let mounted = 0;

  const channels = manifest.ws?.channels ?? [];

  if (channels.length === 0) {
    return { mounted, errors };
  }

  options.hostPlatform.setAdapter('websocket', connectionRegistry.hostOperations);

  // Register WebSocket plugin if not already registered
  if (!server.hasPlugin('@fastify/websocket')) {
    try {
      await server.register(fastifyWebsocket as FastifyPluginCallback<WebsocketPluginOptions>);
    } catch (error) {
      errors.push(`Failed to register WebSocket plugin: ${error instanceof Error ? error.message : String(error)}`);
      return { mounted, errors };
    }
  }

  const basePath = options.basePath ?? `/v1/ws/plugins/${manifest.id}`;
  const revocationCloseCode = options.revocationCloseCode ?? 4403;

  for (const channel of channels) {
    try {
      const fullPath = `${basePath}${channel.path}`;

      // Verify authentication and Tier-1 + Tier-2 Plugin RBAC BEFORE HTTP 101 upgrade (`S-402.3`, `S-403.6`).
      const preHandler = async (request: FastifyRequest, reply: FastifyReply) => {
        const requestId =
          (typeof request.headers['x-request-id'] === 'string' ? request.headers['x-request-id'] : undefined) ||
          createExecutionId();
        const traceId =
          (typeof request.headers['x-trace-id'] === 'string' ? request.headers['x-trace-id'] : undefined) ||
          createExecutionId();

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
          surface: channel,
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

        (request as WsUpgradeRequest)[PRE_VERIFIED_WS_AUTH] = {
          callerResolution,
          surfaceAccess,
          requestId,
          traceId,
        };
      };

      const handler: WebsocketHandler = async (socket, request) => {
        const ws = socket;
        const connectionId = createExecutionId();

        let verified = (request as WsUpgradeRequest)[PRE_VERIFIED_WS_AUTH];
        if (!verified) {
          const requestId =
            (typeof request.headers['x-request-id'] === 'string' ? request.headers['x-request-id'] : undefined) ||
            createExecutionId();
          const traceId =
            (typeof request.headers['x-trace-id'] === 'string' ? request.headers['x-trace-id'] : undefined) ||
            createExecutionId();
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
            ws.close(1008, 'Authentication required');
            return;
          }
          const surfaceAccess = evaluatePluginSurfaceAccess({
            pluginId: manifest.id,
            surface: channel,
            effectivePermissions: callerResolution.effectivePermissions,
            enforceTier1Access: callerResolution.enforceTier1Access,
            enforceTier2Capabilities: callerResolution.enforceTier2Capabilities,
            correlationId: requestId,
          });
          if (!surfaceAccess.allowed) {
            ws.close(revocationCloseCode, 'KB_AUTH_FORBIDDEN');
            return;
          }
          verified = { callerResolution, surfaceAccess, requestId, traceId };
        }

        const { callerResolution, surfaceAccess, requestId, traceId } = verified;
        const { identity, caller, isSecuredMode, mode, effectivePermissions } = callerResolution;
        const tenantId = identity?.tenantId;
        const headers = stripInternalAuthHeaders(normalizeHeaders(request.headers));
        const connectionLogger = server.log.child({
          pluginId: manifest.id,
          requestId,
          traceId,
          tenantId,
          'network.transport': 'websocket',
          'network.connection_id': connectionId,
          'websocket.channel': channel.path,
        });
        const transportStats = {
          inboundMessages: 0,
          inboundBytes: 0,
          outboundMessages: 0,
          outboundBytes: 0,
          droppedMessages: 0,
          handlerErrors: 0,
        };
        const connectedAt = Date.now();
        const handlerTimeoutMs = channel.timeoutMs ?? options.defaultTimeoutMs;
        const maxMessageSize = channel.maxMessageSize ?? options.defaultMaxMessageSize;
        const idleTimeoutMs = channel.idleTimeoutMs ?? manifest.ws?.defaults?.idleTimeoutMs;
        let idleTimer: NodeJS.Timeout | undefined;
        const resetIdleTimer = () => {
          if (!idleTimeoutMs || idleTimeoutMs <= 0) { return; }
          if (idleTimer) { clearTimeout(idleTimer); }
          idleTimer = setTimeout(() => {
            connectionLogger.warn({
              event: 'websocket.connection.idle_timeout',
              idleTimeoutMs,
            }, '[ws] idle timeout');
            ws.close(1001, 'Idle timeout');
          }, idleTimeoutMs);
        };

        // Register connection with plugin, tenant, and project scope
        connectionRegistry.register({
          connectionId,
          channelPath: channel.path,
          socket: ws,
          pluginId: manifest.id,
          tenantId: caller.tenantId ?? tenantId,
          projectId: caller.projectId ?? identity?.projectId,
          metadata: {},
          telemetry: { logger: connectionLogger, stats: transportStats },
        });

        const watcher = createStreamRevocationWatcher({
          context: {
            pluginId: manifest.id,
            surface: 'ws',
            path: channel.path,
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
          eventBus: options.eventBus ?? options.hostPlatform.eventBus,
          revocationSweepIntervalMs: options.revocationSweepIntervalMs,
          onRevoked: (_reason, missingPermission) => {
            const envelope = createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              correlationId: requestId,
              details: {
                permission:
                  missingPermission ??
                  surfaceAccess.requiredPermissions[0] ??
                  `plugin:${manifest.id}:access`,
              },
            });
            void Promise.resolve(
              connectionRegistry.hostOperations.send(connectionId, {
                type: 'error',
                payload: envelope,
                timestamp: Date.now(),
              }),
            )
              .catch(() => {})
              .finally(() => {
                try {
                  ws.close(revocationCloseCode, 'KB_AUTH_FORBIDDEN');
                } catch {
                  // Socket already closing/closed
                }
              });
          },
        });

        const connection = { connectionId };

        // Build WebSocketHostContext
        const hostContext: WebSocketHostContext = {
          host: 'ws',
          channelPath: channel.path,
          connectionId,
          clientIp: request.ip,
          headers,
          query: request.query as Record<string, string> | undefined,
          params: request.params as Record<string, string> | undefined,
          requestId,
          traceId,
          tenantId,
          ...(identity?.userId ? { userId: identity.userId } : {}),
          ...(isSecuredMode ? { securedMode: true } : {}),
        };

        const governanceGrants = identity ? effectivePermissions : undefined;
        const descriptor: PluginContextDescriptor = {
          hostType: 'ws',
          pluginId: manifest.id,
          pluginVersion: manifest.version,
          requestId,
          ...(identity ? { projectId: identity.projectId, tenantId: identity.tenantId } : {}),
          ...(caller.userId ? { userId: caller.userId } : {}),
          caller,
          mode,
          permissions: restrictAnalyticsReadPermissions(
            restrictActivityPermissions(channel.permissions || manifest.permissions || DEFAULT_PERMISSIONS, governanceGrants),
            governanceGrants,
          ),
          hostContext,
          configSection: manifest.configSection,
        };
        Object.assign(descriptor as unknown as Record<string, unknown>, { traceId });

        const executeChannelHandler = async (input: WSInputReference, timeoutMs?: number): Promise<void> => {
          const executionId = createExecutionId();
          const result = await options.backend.execute({
            executionId,
            descriptor: Object.assign({ ...descriptor }, {
              executionId,
              spanId: executionId,
              invocationId: executionId,
            }) as PluginContextDescriptor,
            pluginRoot: options.pluginRoot,
            handlerRef: channel.handler,
            input,
            workspace: {
              type: 'local',
              cwd: options.workspaceRoot,
            },
            timeoutMs: timeoutMs ?? handlerTimeoutMs,
          });
          // Propagate backend errors so onConnect catch block can close the socket
          if (!result.ok) {
            throw new ErrorEnvelopeError(result.error.envelope);
          }
        };

        let connectReady = false;
        const pendingMessages: Buffer[] = [];

        const processMessage = async (data: Buffer): Promise<void> => {
          if (watcher.isRevoked()) {
            return;
          }
          if (!(await watcher.recheck())) {
            return;
          }
          try {
            if (maxMessageSize && data.byteLength > maxMessageSize) {
              connectionLogger.warn({
                event: 'websocket.message.rejected',
                reason: 'max_message_size_exceeded',
                payloadBytes: data.byteLength,
                maxMessageSize,
              }, '[ws] message rejected: too large');
              ws.close(1009, 'Message too large');
              return;
            }
            resetIdleTimer();
            const rawMessage = JSON.parse(data.toString());
            transportStats.inboundMessages += 1;
            transportStats.inboundBytes += data.byteLength;
            connectionLogger.info(
              {
                event: 'websocket.message.received',
                'messaging.direction': 'inbound',
                'messaging.message_type': rawMessage?.type,
                'messaging.message_id': rawMessage?.messageId,
                payloadBytes: data.byteLength,
              },
              `[ws] message received — type=${rawMessage?.type}`
            );
            let payload = rawMessage.payload;
            if (payload === undefined) {
              const { type: _t, messageId: _mid, timestamp: _ts, ...rest } = rawMessage;
              if (Object.keys(rest).length > 0) { payload = rest; }
            }
            const messageInput: WSInputReference = {
              event: 'message',
              message: {
                type: rawMessage.type,
                payload,
                messageId: rawMessage.messageId,
                timestamp: rawMessage.timestamp || Date.now(),
              },
              connection,
            };
            const t0 = Date.now();
            await executeChannelHandler(messageInput);
            connectionLogger.info(
              { event: 'websocket.handler.completed', durationMs: Date.now() - t0 },
              `[ws] message handler completed`
            );
          } catch (error) {
            transportStats.handlerErrors += 1;
            if (error instanceof ErrorEnvelopeError) {
              await connectionRegistry.hostOperations.send(connectionId, { type: 'error', payload: error.envelope, timestamp: Date.now() });
            }
            const errorInput: WSInputReference = {
              event: 'error',
              error: error instanceof Error ? error : new Error('WebSocket handler failed.'),
              connection,
            };
            try {
              await executeChannelHandler(errorInput);
            } catch (err) {
              if (err instanceof ErrorEnvelopeError) {
                await connectionRegistry.hostOperations.send(connectionId, { type: 'error', payload: err.envelope, timestamp: Date.now() });
              } else {
                connectionLogger.error({ err, plugin: manifest.id, channel: channel.path, connectionId }, '[ws] onError transport failed');
              }
            }
          }
        };

        ws.on('message', (data: Buffer) => {
          if (!connectReady) {
            pendingMessages.push(data);
            return;
          }
          void processMessage(data);
        });

        // The socket lives longer than the worker that builds its initial
        // snapshot. Keep the listener on the host and never retain its token.
        const bufferedFrames: WSMessage[] = [];
        let releaseRelay: (() => void) | undefined;
        const stopRelay = () => {
          releaseRelay?.();
          releaseRelay = undefined;
          bufferedFrames.length = 0;
        };
        const forward = async (frame: WSMessage) => {
          if (!releaseRelay || watcher.isRevoked() || ws.readyState !== 1) { return; }
          try {
            await connectionRegistry.hostOperations.send(connectionId, frame);
          } catch {
            stopRelay();
            ws.close(1011, 'Frame delivery failed');
          }
        };
        const frameKey = channel.frameKeyParam && hostContext.params?.[channel.frameKeyParam];
        if (frameKey) {
          const topic = webSocketFrameTopic(descriptor, channel.path, frameKey);
          const events = descriptor.permissions.platform?.events;
          if (events === true || (events && events.subscribe?.some(pattern => matchesPermissionPattern(topic, pattern)))) {
            Object.assign(hostContext, { frameRelay: true });
            releaseRelay = withTransientEventBus(options.hostPlatform.eventBus).subscribe<WSMessage[]>(topic, async frames => {
              if (!Array.isArray(frames) || !releaseRelay || watcher.isRevoked()) { return; }
              for (const frame of frames) {
                if (!frame || typeof frame.type !== 'string' || typeof frame.timestamp !== 'number') { continue; }
                if (connectReady) { await forward(frame); }
                else if (bufferedFrames.length < 512) { bufferedFrames.push(frame); }
                else {
                  stopRelay();
                  ws.close(1013, 'Reconnect to refresh snapshot');
                  return;
                }
              }
            });
            ws.once('close', stopRelay);
          }
        }

        // Call onConnect lifecycle
        try {
          const connectInput: WSInputReference = { event: 'connect', connection };
          const connectedHandlerAt = Date.now();
          await executeChannelHandler(connectInput);
          resetIdleTimer();
          connectionLogger.info({
            event: 'websocket.connection.opened',
            connectDurationMs: Date.now() - connectedHandlerAt,
          }, '[ws] connection opened');
        } catch (error) {
          stopRelay();
          watcher.dispose();
          if (error instanceof ErrorEnvelopeError) {
            await connectionRegistry.hostOperations.send(connectionId, { type: 'error', payload: error.envelope, timestamp: Date.now() });
          } else {
            connectionLogger.error({ err: error, plugin: manifest.id, channel: channel.path, connectionId }, '[ws] onConnect transport failed');
          }
          ws.close(1011, 'Handler error');
          connectionRegistry.unregister(connectionId);
          return;
        }

        if (ws.readyState !== 1) {
          stopRelay();
          watcher.dispose();
          connectionRegistry.unregister(connectionId);
          if (idleTimer) { clearTimeout(idleTimer); }
          return;
        }
        // Flush buffered events in publication order before accepting new frames.
        for (const frame of bufferedFrames) { await forward(frame); }
        bufferedFrames.length = 0;
        connectReady = true;
        for (const buffered of pendingMessages) {
          void processMessage(buffered);
        }
        pendingMessages.length = 0;

        // Handle disconnect
        ws.on('close', async (code: number, reason: Buffer) => {
          watcher.dispose();
          if (idleTimer) { clearTimeout(idleTimer); }
          connectionRegistry.unregister(connectionId);

          try {
            const disconnectInput: WSInputReference = {
              event: 'disconnect',
              connection,
              disconnectCode: code,
              disconnectReason: reason.toString(),
            };
            await executeChannelHandler(disconnectInput);
          } catch (error) {
            transportStats.handlerErrors += 1;
            if (!(error instanceof ErrorEnvelopeError)) {connectionLogger.error({ err: error, plugin: manifest.id, channel: channel.path, connectionId, code }, '[ws] onDisconnect transport failed');}
          } finally {
            connectionLogger.info({
              event: 'websocket.connection.closed',
              closeCode: code,
              closeReason: reason.toString(),
              durationMs: Date.now() - connectedAt,
              ...transportStats,
            }, '[ws] connection closed');
          }
        });

        // Handle errors
        ws.on('error', async (error: Error) => {
          try {
            const errorInput: WSInputReference = {
              event: 'error',
              error,
              connection,
            };
            await executeChannelHandler(errorInput);
          } catch (err) {
            transportStats.handlerErrors += 1;
            if (err instanceof ErrorEnvelopeError) {
              await connectionRegistry.hostOperations.send(connectionId, { type: 'error', payload: err.envelope, timestamp: Date.now() });
            } else {
              connectionLogger.error({ err, plugin: manifest.id, channel: channel.path, connectionId }, '[ws] onError transport failed');
            }
          }
        });
      };

      server.get(
        fullPath,
        { websocket: true, preHandler } as RouteShorthandOptions & { websocket: true },
        handler as WebsocketHandler,
      );

      mounted++;
      server.log.info({ plugin: manifest.id, channel: channel.path, fullPath }, `[ws] Mounted WebSocket channel: ${fullPath}`);
    } catch (error) {
      const errorMsg = `[ws] Failed to mount channel "${channel.path}" (plugin: ${manifest.id}): ${error instanceof Error ? error.message : String(error)}`;
      errors.push(errorMsg);
      server.log.error({ err: error, plugin: manifest.id, channel: channel.path }, errorMsg);
    }
  }

  return { mounted, errors };
}
