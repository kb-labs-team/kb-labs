/**
 * @module gateway-app/clients/ws-handler
 *
 * WebSocket handler for observer clients (CLI, Studio, IDE).
 * Endpoint: GET /clients/connect
 *
 * Enforces ADR-0063 §5.3 project + plugin permission checks on `client:subscribe`
 * and `client:cancel`, plus live `rbac.updated` revocation disconnection (`S-402.8`, `S-399.6`).
 */

import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { WebSocket } from 'ws';
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
  type CancellationReason,
} from '@kb-labs/core-contracts';
import type { ICache, ILogger } from '@kb-labs/core-platform';
import type { IEventBus } from '@kb-labs/core-platform/adapters';
import {
  CLIENT_PROTOCOL_VERSION,
  ClientCancelSchema,
  ClientHelloSchema,
  ClientSubscribeSchema,
  ClientUnsubscribeSchema,
  type AuthContext,
  type ClientOutboundMessage,
} from '@kb-labs/gateway-contracts';
import {
  RBAC_UPDATED_TOPIC,
  verifyUserAccessToken,
  type ApiTokenRealm,
  type ApiTokensStore,
  type IPolicyDecisionPoint,
  type JwtConfig,
  type SessionsStore,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { authContextToPrincipal } from '../auth/session-assurance.js';
import { extractBearerToken, resolveToken } from '../auth/tokens.js';
import { COOKIE_ACCESS } from '../auth/user-cookies.js';
import { executionRegistry, type ActiveExecution } from '../execute/execution-registry.js';
import { subscriptionRegistry } from './subscription-registry.js';

const HELLO_TIMEOUT_MS = 5_000;

interface WsRequest {
  headers: IncomingHttpHeaders & { authorization?: string };
  url?: string;
}

function send(ws: WebSocket, msg: ClientOutboundMessage): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) {
      continue;
    }
    if (part.slice(0, idx).trim() !== name) {
      continue;
    }
    try {
      return decodeURIComponent(part.slice(idx + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isUnifiedPdp(
  pdp?: Pick<IPolicyDecisionPoint, 'enumeratePermissions'> | UnifiedPolicyDecisionPoint,
): pdp is UnifiedPolicyDecisionPoint {
  return Boolean(pdp && 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function');
}

export interface ClientWsUserAuthDeps {
  localMode?: boolean;
  users: Pick<UsersStore, 'getById'>;
  sessions: Pick<SessionsStore, 'hasActiveFamily'>;
  apiTokens?: Pick<ApiTokensStore, 'findActive'> & Partial<Pick<ApiTokensStore, 'findActiveById'>>;
  pdp?: Pick<IPolicyDecisionPoint, 'enumeratePermissions'> | UnifiedPolicyDecisionPoint;
  eventBus?: IEventBus;
}

export function createClientWsHandler(
  cache: ICache,
  jwtConfig: JwtConfig,
  logger: ILogger,
  userAuth?: ClientWsUserAuthDeps,
) {
  return async function clientWsHandler(socket: WebSocket, request: WsRequest): Promise<void> {
    const queryToken = new URL(request.url ?? '/', 'http://localhost').searchParams.get(
      'access_token',
    );
    const cookieHeader = typeof request.headers.cookie === 'string' ? request.headers.cookie : undefined;
    const cookieToken = parseCookieValue(cookieHeader, COOKIE_ACCESS);
    const token = extractBearerToken(request.headers.authorization) ?? cookieToken ?? queryToken ?? null;

    if (!token) {
      socket.close(1008, 'Missing Authorization');
      return;
    }

    if (token.startsWith('kbl_host_') || token.startsWith('kbl_app_')) {
      socket.close(1008, 'Forbidden credential source');
      return;
    }

    const tokenRealm: ApiTokenRealm = userAuth?.localMode ? 'local' : 'secured';
    let authenticatedContext: AuthContext | undefined;
    let authenticatedPrincipal: AuthenticatedPrincipal | undefined;
    let activeFamilyId: string | undefined;
    let activePatId: string | undefined;

    if (token.startsWith('kbl_pat_')) {
      if (!userAuth?.apiTokens || !isUnifiedPdp(userAuth.pdp)) {
        socket.close(1008, 'Token authentication unavailable');
        return;
      }
      const apiToken = await userAuth.apiTokens.findActive(token, { realm: tokenRealm });
      if (!apiToken) {
        socket.close(1008, 'Invalid token');
        return;
      }
      if (
        (tokenRealm === 'local' && apiToken.tenantId !== 'local') ||
        (tokenRealm === 'secured' && apiToken.tenantId === 'local')
      ) {
        socket.close(1008, 'Invalid token');
        return;
      }
      const user = await userAuth.users.getById(apiToken.userId);
      if (!user || user.status !== 'active') {
        socket.close(1008, 'User inactive');
        return;
      }
      activePatId = apiToken.tokenId;
      authenticatedPrincipal = {
        kind: 'pat',
        tokenId: apiToken.tokenId,
        ownerUserId: apiToken.userId,
        tenantId: apiToken.tenantId,
        allowedProjectIds: apiToken.allowedProjectIds ?? null,
        allowedPermissions: apiToken.allowedPermissions ?? null,
        assurance: 'none',
      };
      authenticatedContext = {
        type: 'user',
        source: 'api-token',
        assurance: 'none',
        userId: apiToken.userId,
        tokenId: apiToken.tokenId,
        namespaceId: apiToken.tenantId,
        tier: 'free',
        permissions: [],
        ...(apiToken.allowedProjectIds ? { patAllowedProjectIds: [...apiToken.allowedProjectIds] } : {}),
        ...(apiToken.allowedPermissions ? { patAllowedPermissions: [...apiToken.allowedPermissions] } : {}),
      };
    }

    if (!authenticatedContext) {
      const userVerification = await verifyUserAccessToken(token, jwtConfig);
      if (userVerification.ok) {
        if (!userAuth) {
          socket.close(1008, 'Invalid token');
          return;
        }
        const payload = userVerification.payload;
        const user = await userAuth.users.getById(payload.userId);
        if (!user || user.status !== 'active') {
          socket.close(1008, 'User inactive');
          return;
        }
        if (!(await userAuth.sessions.hasActiveFamily(payload.familyId, payload.userId))) {
          socket.close(1008, 'Session revoked');
          return;
        }
        activeFamilyId = payload.familyId;
        const source = cookieToken ? 'browser-session' : 'cli-session';
        authenticatedPrincipal = {
          kind: 'human',
          userId: payload.userId,
          tenantId: payload.tenantId,
          sessionFamilyId: payload.familyId,
          tokenId: payload.jti,
          source,
          assurance: cookieToken ? 'browser-operator' : 'human-session',
          isOwner: Boolean(user.isOwner),
        };
        authenticatedContext = {
          type: 'user',
          source,
          assurance: cookieToken ? 'browser-operator' : 'human-session',
          userId: payload.userId,
          tokenId: payload.jti,
          namespaceId: payload.tenantId,
          tier: 'free',
          permissions: [],
        };
      }
    }

    if (!authenticatedContext) {
      const authContext = await resolveToken(token, cache, jwtConfig);
      if (!authContext.ok) {
        socket.close(1008, 'Invalid token');
        return;
      }
      authenticatedContext = authContext.payload;
      if (
        authenticatedContext.source === 'host-runner' ||
        authenticatedContext.source === 'platform-app' ||
        authenticatedContext.source === 'api-token'
      ) {
        socket.close(1008, 'Forbidden credential source');
        return;
      }
      if (authenticatedContext.type === 'user' && userAuth) {
        const user = await userAuth.users.getById(authenticatedContext.userId);
        if (!user || user.status !== 'active') {
          socket.close(1008, 'User inactive');
          return;
        }
      }
      authenticatedPrincipal = authContextToPrincipal(authenticatedContext);
    }

    const connectionId = randomUUID();

    let helloDone = false;
    await new Promise<void>((resolve, reject) => {
      const helloTimeout = setTimeout(() => {
        if (!helloDone) {
          helloDone = true;
          socket.close(1008, 'Hello timeout');
          reject(new Error('Hello timeout'));
        }
      }, HELLO_TIMEOUT_MS);

      socket.once('message', (raw) => {
        if (helloDone) {
          return;
        }
        helloDone = true;
        clearTimeout(helloTimeout);

        try {
          const msg = ClientHelloSchema.parse(JSON.parse(raw.toString()));
          void msg;
          resolve();
        } catch {
          socket.close(1008, 'Invalid hello message');
          reject(new Error('Invalid client:hello'));
        }
      });
    }).catch(() => {});

    if (!helloDone || socket.readyState !== socket.OPEN) {
      return;
    }

    subscriptionRegistry.registerSocket(connectionId, socket);

    send(socket, {
      type: 'client:connected',
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      connectionId,
    });

    logger.debug('Client connected', {
      connectionId,
      namespaceId: authenticatedContext.namespaceId,
    });

    const authorizeExecutionAccess = async (execution: ActiveExecution): Promise<boolean> => {
      if (execution.namespaceId !== authenticatedContext.namespaceId) {
        return false;
      }
      if (userAuth && authenticatedContext.type === 'user') {
        const liveUser = await userAuth.users.getById(authenticatedContext.userId);
        if (!liveUser || liveUser.status !== 'active') {
          return false;
        }
        if (
          activeFamilyId &&
          !(await userAuth.sessions.hasActiveFamily(activeFamilyId, authenticatedContext.userId))
        ) {
          return false;
        }
        if (activePatId && userAuth.apiTokens?.findActiveById) {
          const livePat = await userAuth.apiTokens.findActiveById(activePatId, authenticatedContext?.namespaceId, undefined, tokenRealm);
          if (!livePat) {
            return false;
          }
        }
      }
      if (activePatId && (!execution.projectId || !isUnifiedPdp(userAuth?.pdp))) {
        return false;
      }
      if (execution.projectId && isUnifiedPdp(userAuth?.pdp) && authenticatedPrincipal) {
        const scoped = await userAuth.pdp.enumerateScopedPermissions(authenticatedPrincipal, {
          projectId: execution.projectId,
        });
        const accessPerm = pluginAccessPermissionId(execution.pluginId);
        return (
          permissionSetAllows(scoped.permissions, PERMISSIONS.PROJECTS_READ) &&
          permissionSetAllows(scoped.permissions, accessPerm)
        );
      }
      return true;
    };

    const revalidateActiveSubscriptions = async (): Promise<void> => {
      if (socket.readyState !== socket.OPEN) {
        return;
      }
      if (userAuth && authenticatedContext.type === 'user') {
        const liveUser = await userAuth.users.getById(authenticatedContext.userId);
        const familyOk =
          !activeFamilyId ||
          (await userAuth.sessions.hasActiveFamily(activeFamilyId, authenticatedContext.userId));
        const patOk =
          !activePatId ||
          !userAuth.apiTokens?.findActiveById ||
          Boolean(await userAuth.apiTokens.findActiveById(activePatId, authenticatedContext?.namespaceId, undefined, tokenRealm));
        if (!liveUser || liveUser.status !== 'active' || !familyOk || !patOk) {
          subscriptionRegistry.removeConnection(connectionId);
          socket.close(1008, 'Credential or user revoked');
          return;
        }
      }

      const activeSubs = [...subscriptionRegistry.getSubscriptions(connectionId)];
      for (const executionId of activeSubs) {
        const execution = executionRegistry.get(executionId);
        if (!execution) {
          continue;
        }
        const allowed = await authorizeExecutionAccess(execution);
        if (!allowed) {
          subscriptionRegistry.unsubscribe(connectionId, executionId);
          send(socket, {
            type: 'client:error',
            code: 'FORBIDDEN',
            message: 'Access to execution project or plugin was revoked',
            executionId,
          });
        }
      }
    };

    const unsubscribeEventBus = userAuth?.eventBus?.subscribe<{ tenantId?: string }>(
      RBAC_UPDATED_TOPIC,
      async (evt) => {
        if (!evt?.tenantId || evt.tenantId === authenticatedContext.namespaceId) {
          await revalidateActiveSubscriptions();
        }
      },
    );

    const periodicTimer = isUnifiedPdp(userAuth?.pdp)
      ? setInterval(() => {
          void revalidateActiveSubscriptions();
        }, 500)
      : undefined;
    periodicTimer?.unref?.();

    socket.on('message', (raw) => {
      void (async () => {
        let parsed: { type: string };
        try {
          parsed = JSON.parse(raw.toString()) as { type: string };
        } catch {
          send(socket, {
            type: 'client:error',
            code: 'INVALID_MESSAGE',
            message: 'Malformed JSON',
          });
          return;
        }

        switch (parsed.type) {
          case 'client:subscribe': {
            const result = ClientSubscribeSchema.safeParse(parsed);
            if (!result.success) {
              send(socket, {
                type: 'client:error',
                code: 'INVALID_MESSAGE',
                message: 'Invalid subscribe message',
              });
              return;
            }
            const { executionId } = result.data;
            const execution = executionRegistry.get(executionId);
            if (!execution) {
              send(socket, {
                type: 'client:error',
                code: 'EXECUTION_NOT_FOUND',
                message: `Execution ${executionId} not found`,
                executionId,
              });
              return;
            }
            if (!(await authorizeExecutionAccess(execution))) {
              send(socket, {
                type: 'client:error',
                code: 'FORBIDDEN',
                message: 'Insufficient project or plugin permission for execution',
                executionId,
              });
              return;
            }

            subscriptionRegistry.subscribe(connectionId, executionId);
            break;
          }

          case 'client:unsubscribe': {
            const result = ClientUnsubscribeSchema.safeParse(parsed);
            if (!result.success) {
              send(socket, {
                type: 'client:error',
                code: 'INVALID_MESSAGE',
                message: 'Invalid unsubscribe message',
              });
              return;
            }
            subscriptionRegistry.unsubscribe(connectionId, result.data.executionId);
            break;
          }

          case 'client:cancel': {
            const result = ClientCancelSchema.safeParse(parsed);
            if (!result.success) {
              send(socket, {
                type: 'client:error',
                code: 'INVALID_MESSAGE',
                message: 'Invalid cancel message',
              });
              return;
            }
            const { executionId, reason } = result.data;
            const execution = executionRegistry.get(executionId);
            if (!execution) {
              send(socket, {
                type: 'client:error',
                code: 'EXECUTION_NOT_FOUND',
                message: `Execution ${executionId} not found`,
                executionId,
              });
              return;
            }
            if (!(await authorizeExecutionAccess(execution))) {
              send(socket, {
                type: 'client:error',
                code: 'FORBIDDEN',
                message: 'Insufficient project or plugin permission to cancel execution',
                executionId,
              });
              return;
            }

            const cancelled = executionRegistry.cancel(
              executionId,
              (reason ?? 'user') as CancellationReason,
            );
            if (!cancelled) {
              send(socket, {
                type: 'client:error',
                code: 'CANCEL_FAILED',
                message: 'Execution already completed or cancelled',
                executionId,
              });
            }
            break;
          }

          default:
            send(socket, {
              type: 'client:error',
              code: 'INVALID_MESSAGE',
              message: `Unknown message type: ${String(parsed.type)}`,
            });
        }
      })();
    });

    socket.on('close', () => {
      if (periodicTimer) {
        clearInterval(periodicTimer);
      }
      unsubscribeEventBus?.();
      subscriptionRegistry.removeConnection(connectionId);
      logger.debug('Client disconnected', { connectionId });
    });
  };
}
