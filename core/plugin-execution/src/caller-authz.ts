/**
 * @module @kb-labs/plugin-execution/caller-authz
 *
 * Shared caller identity extraction, header sanitization, Tier-1 + Tier-2
 * plugin RBAC enforcement, and live SSE/WebSocket stream revocation helpers
 * (ADR-0063 §4.6, §5.1, §5.2).
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import {
  WILDCARD_PERMISSION,
  permissionSetAllows,
  pluginAccessPermissionId,
  resolvePluginPermissionId,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope, type ErrorEnvelope } from '@kb-labs/core-platform';
import {
  derivePluginPrincipalId,
  derivePluginPrincipalType,
  getSurfaceRequiredPermissions,
  isLocalGatewayPrincipal,
  type PluginCallerDescriptor,
} from '@kb-labs/plugin-contracts';

const INTERNAL_SECRET_HEADER = 'x-internal-secret';

const FORWARDED_AUTH_HEADER_PREFIX = 'x-kb-auth-';

const VALID_ASSURANCE_LEVELS = new Set<NonNullable<PluginCallerDescriptor['assurance']>>([
  'none',
  'human-session',
  'browser-operator',
  'owner-reauthenticated',
]);

export type RawRequestHeaders = Readonly<Record<string, string | string[] | undefined>>;

/**
 * Identity returned by `resolveIdentity` on REST, SSE, and WebSocket mounters.
 */
export interface PluginMounterIdentity {
  projectId: string;
  tenantId: string;
  permissions: readonly string[];
  canApprove?: boolean;
  userId?: string;
  principalId?: string;
  principalType?: PluginCallerDescriptor['principalType'];
  source?: string;
  assurance?: PluginCallerDescriptor['assurance'];
  tokenId?: string;
  appId?: string;
  automationId?: string;
  policyRevision?: number;
  authorityValidUntil?: number;
  mode?: 'local' | 'secured';
  securedMode?: boolean;
  /** Activate Tier-1 `plugin:<pluginId>:access` enforcement for this caller. */
  enforcePluginRbac?: boolean;
  /** Simulated restricted permissions in `local` mode (`policy.localSimulatePermissions`). */
  localSimulatePermissions?: readonly string[];
}

export interface StreamRevocationEvent {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly userId?: string;
  readonly tokenId?: string;
  readonly policyRevision?: number;
}

export interface StreamAuthorizationCheckContext {
  readonly pluginId: string;
  readonly surface: 'sse' | 'ws';
  readonly path: string;
  readonly tenantId: string;
  readonly projectId?: string;
  readonly caller: PluginCallerDescriptor;
  readonly tokenId?: string;
  readonly initialAuthorityValidUntil?: number;
  readonly requiredPermissions: readonly string[];
  readonly headers: RawRequestHeaders;
}

export interface StreamAuthorizationResult {
  readonly permissions?: readonly string[];
  readonly allowed?: boolean;
  readonly policyRevision?: number;
  readonly authorityValidUntil?: number;
  readonly reason?: string;
}

export type StreamAuthorizer = (
  context: StreamAuthorizationCheckContext,
) => StreamAuthorizationResult | boolean | Promise<StreamAuthorizationResult | boolean>;

export interface StreamEventBusLike {
  subscribe<T = unknown>(
    topic: string,
    handler: (event: T) => Promise<void> | void,
  ): () => void;
}

export interface ResolvePluginCallerOptions {
  readonly pluginId: string;
  readonly requestHeaders: RawRequestHeaders;
  readonly resolvedIdentity?: PluginMounterIdentity;
  readonly hasIdentityResolver?: boolean;
  readonly securedMode?: boolean;
  readonly internalSecret?: string;
  readonly localSimulatePermissions?: readonly string[];
  readonly enforcePluginAccess?: boolean;
  readonly now?: number;
}

export type PluginCallerResolution =
  | {
      readonly ok: true;
      readonly mode: 'local' | 'secured';
      readonly isSecuredMode: boolean;
      readonly identity: PluginMounterIdentity | undefined;
      readonly caller: PluginCallerDescriptor;
      readonly effectivePermissions: readonly string[];
      readonly enforceTier1Access: boolean;
      readonly enforceTier2Capabilities: boolean;
      readonly authorityValidUntil?: number;
      readonly tokenId?: string;
    }
  | {
      readonly ok: false;
      readonly statusCode: 401;
      readonly envelope: ErrorEnvelope;
    };

export type SurfaceAuthorizationDecision =
  | {
      readonly allowed: true;
      readonly requiredPermissions: readonly string[];
    }
  | {
      readonly allowed: false;
      readonly statusCode: 400 | 403;
      readonly missingPermission?: string;
      readonly envelope: ErrorEnvelope;
    };

function readSingleHeader(headers: RawRequestHeaders, lowerName: string): string | undefined {
  const direct = headers[lowerName];
  if (typeof direct === 'string') {
    return direct;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName && typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function secretMatchesConstantTime(expected: string, received: string | undefined): boolean {
  if (!received) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected).digest();
  const receivedDigest = createHash('sha256').update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

function hasAnyForwardedAuthHeader(headers: RawRequestHeaders): boolean {
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && key.toLowerCase().startsWith(FORWARDED_AUTH_HEADER_PREFIX)) {
      return true;
    }
  }
  return false;
}

/**
 * Strip `x-internal-secret` and all `x-kb-auth-*` headers (case-insensitive)
 * before exposing normalized request headers on `hostContext.headers` (`S-403.3`).
 */
export function stripInternalAuthHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === INTERNAL_SECRET_HEADER || lower.startsWith(FORWARDED_AUTH_HEADER_PREFIX)) {
      delete headers[key];
    }
  }
  return headers;
}

export function derivePrincipalType(input: {
  type?: string;
  source?: string;
  explicit?: PluginCallerDescriptor['principalType'];
}): PluginCallerDescriptor['principalType'] {
  return derivePluginPrincipalType(input);
}

export function derivePrincipalId(input: {
  principalType: PluginCallerDescriptor['principalType'];
  explicitPrincipalId?: string;
  userId?: string;
  tokenId?: string;
  appId?: string;
  automationId?: string;
}): string {
  return derivePluginPrincipalId(input);
}

/**
 * Decode Gateway-forwarded `x-kb-auth-*` headers directly when verified against `internalSecret`.
 */
export function decodeVerifiedForwardedHeaders(
  headers: RawRequestHeaders,
  internalSecret: string | undefined,
): { kind: 'identity'; identity: PluginMounterIdentity } | { kind: 'service' } | { kind: 'rejected' } {
  if (!internalSecret || !secretMatchesConstantTime(internalSecret, readSingleHeader(headers, INTERNAL_SECRET_HEADER))) {
    return { kind: 'rejected' };
  }
  if (!hasAnyForwardedAuthHeader(headers)) {
    return { kind: 'service' };
  }

  const rawType = readSingleHeader(headers, 'x-kb-auth-type');
  const userId = readSingleHeader(headers, 'x-kb-auth-user-id');
  const tenantId = readSingleHeader(headers, 'x-kb-auth-namespace-id');
  const rawPerms = readSingleHeader(headers, 'x-kb-auth-permissions');
  if (!rawType || !userId || !tenantId || rawPerms === undefined) {
    return { kind: 'rejected' };
  }

  let parsedPermissions: unknown;
  try {
    parsedPermissions = JSON.parse(rawPerms);
  } catch {
    return { kind: 'rejected' };
  }
  if (!Array.isArray(parsedPermissions) || parsedPermissions.some((item) => typeof item !== 'string')) {
    return { kind: 'rejected' };
  }

  const rawPolicyRev = readSingleHeader(headers, 'x-kb-auth-policy-revision');
  let policyRevision: number | undefined;
  if (rawPolicyRev !== undefined) {
    const num = Number(rawPolicyRev);
    if (rawPolicyRev.trim() === '' || !Number.isInteger(num) || num < 0) {
      return { kind: 'rejected' };
    }
    policyRevision = num;
  }

  const rawValidUntil = readSingleHeader(headers, 'x-kb-auth-valid-until');
  let authorityValidUntil: number | undefined;
  if (rawValidUntil !== undefined) {
    const num = Number(rawValidUntil);
    if (rawValidUntil.trim() === '' || !Number.isFinite(num) || num < 0) {
      return { kind: 'rejected' };
    }
    authorityValidUntil = num;
  }

  const source = readSingleHeader(headers, 'x-kb-auth-source');
  const rawAssurance = readSingleHeader(headers, 'x-kb-auth-assurance');
  let assurance: PluginCallerDescriptor['assurance'];
  if (rawAssurance !== undefined) {
    if (!VALID_ASSURANCE_LEVELS.has(rawAssurance as NonNullable<PluginCallerDescriptor['assurance']>)) {
      return { kind: 'rejected' };
    }
    assurance = rawAssurance as PluginCallerDescriptor['assurance'];
  }

  const tokenId = readSingleHeader(headers, 'x-kb-auth-token-id');
  const projectId = readSingleHeader(headers, 'x-kb-auth-project-id') ?? '_platform';
  const appId = readSingleHeader(headers, 'x-kb-auth-app-id');
  const automationId = readSingleHeader(headers, 'x-kb-auth-automation-id');

  const isLocalGatewayMachine = isLocalGatewayPrincipal({
    type: rawType,
    userId,
    namespaceId: tenantId,
    tokenId,
  });

  const principalType = isLocalGatewayMachine
    ? 'local'
    : derivePrincipalType({ type: rawType, source });
  const principalId = derivePrincipalId({
    principalType,
    userId,
    tokenId,
    appId,
    automationId,
  });

  const permissions = parsedPermissions as string[];
  const isSimulatedLocal =
    isLocalGatewayMachine && !permissions.includes(WILDCARD_PERMISSION);

  return {
    kind: 'identity',
    identity: {
      projectId,
      tenantId,
      userId,
      principalId,
      principalType,
      ...(source !== undefined ? { source } : {}),
      ...(assurance !== undefined ? { assurance } : {}),
      ...(tokenId !== undefined ? { tokenId } : {}),
      ...(appId !== undefined ? { appId } : {}),
      ...(automationId !== undefined ? { automationId } : {}),
      ...(policyRevision !== undefined ? { policyRevision } : {}),
      ...(authorityValidUntil !== undefined ? { authorityValidUntil } : {}),
      permissions,
      mode: isLocalGatewayMachine ? 'local' : 'secured',
      securedMode: !isLocalGatewayMachine,
      enforcePluginRbac: !isLocalGatewayMachine || isSimulatedLocal,
      ...(isSimulatedLocal ? { localSimulatePermissions: permissions } : {}),
      ...(source === 'browser-session' && (permissions.includes(WILDCARD_PERMISSION) || permissions.includes('activity:answer'))
        ? { canApprove: true }
        : {}),
    },
  };
}

/**
 * Resolve caller identity, mode, and `PluginCallerDescriptor` for plugin execution.
 */
export function resolvePluginExecutionCaller(
  options: ResolvePluginCallerOptions,
  correlationId: string,
): PluginCallerResolution {
  const now = options.now ?? Date.now();
  const effectiveSecret = options.internalSecret ?? process.env.GATEWAY_INTERNAL_SECRET;

  let identity = options.resolvedIdentity;
  let decodedFromVerifiedHeaders = false;

  if (!options.hasIdentityResolver && !identity && effectiveSecret) {
    const forwarded = decodeVerifiedForwardedHeaders(options.requestHeaders, effectiveSecret);
    if (forwarded.kind === 'identity') {
      identity = forwarded.identity;
      decodedFromVerifiedHeaders = true;
    }
  }

  const isSecuredMode =
    identity?.securedMode ??
    (identity?.mode === 'secured' ? true : identity?.mode === 'local' ? false : undefined) ??
    options.securedMode ??
    (process.env.KB_SECURED_MODE === 'true' || Boolean(effectiveSecret));

  const mode: 'local' | 'secured' = identity?.mode ?? (isSecuredMode ? 'secured' : 'local');
  const simulatedPermissions = identity?.localSimulatePermissions ?? options.localSimulatePermissions;

  if (isSecuredMode && !identity) {
    return {
      ok: false,
      statusCode: 401,
      envelope: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authentication required',
        hint: 'Provide a valid authenticated identity.',
        details: {
          gatewayUrl: process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
        },
        correlationId,
      }),
    };
  }

  if (
    isSecuredMode &&
    identity?.authorityValidUntil !== undefined &&
    now >= identity.authorityValidUntil
  ) {
    return {
      ok: false,
      statusCode: 401,
      envelope: createErrorEnvelope('KB_AUTH_REQUIRED', {
        message: 'Authentication required',
        hint: 'Re-authenticate to refresh expired authorization claims.',
        details: {
          gatewayUrl: process.env.GATEWAY_PUBLIC_URL ?? process.env.KB_GATEWAY_URL ?? '<url>',
        },
        correlationId,
      }),
    };
  }

  const effectivePermissions: readonly string[] =
    simulatedPermissions !== undefined
      ? [...simulatedPermissions]
      : mode === 'local'
        ? identity?.permissions !== undefined
          ? [...identity.permissions]
          : [WILDCARD_PERMISSION]
        : [...(identity?.permissions ?? [])];

  const principalType: PluginCallerDescriptor['principalType'] =
    mode === 'local' && !identity?.principalType
      ? 'local'
      : derivePrincipalType({
          explicit: identity?.principalType,
          source: identity?.source,
        });

  const principalId =
    mode === 'local' && !identity?.principalId && !identity?.userId
      ? 'local-admin'
      : derivePrincipalId({
          principalType,
          explicitPrincipalId: identity?.principalId,
          userId: identity?.userId,
          tokenId: identity?.tokenId,
          appId: identity?.appId,
          automationId: identity?.automationId,
        });

  const caller: PluginCallerDescriptor = {
    authenticated: mode === 'local' ? true : Boolean(identity),
    principalId,
    principalType,
    ...(identity?.source !== undefined ? { source: identity.source } : {}),
    ...(identity?.assurance !== undefined ? { assurance: identity.assurance } : {}),
    tenantId: identity?.tenantId ?? (mode === 'local' ? 'local' : 'default'),
    ...(identity?.projectId !== undefined ? { projectId: identity.projectId } : {}),
    ...(identity?.userId !== undefined
      ? { userId: identity.userId }
      : mode === 'local'
        ? { userId: 'local-admin' }
        : {}),
    permissions: effectivePermissions,
    ...(identity?.policyRevision !== undefined ? { policyRevision: identity.policyRevision } : {}),
  };

  const enforceTier2Capabilities = isSecuredMode || simulatedPermissions !== undefined;
  const enforceTier1Access =
    simulatedPermissions !== undefined ||
    (isSecuredMode &&
      options.enforcePluginAccess !== false &&
      (options.enforcePluginAccess === true ||
        identity?.enforcePluginRbac === true ||
        identity?.policyRevision !== undefined ||
        decodedFromVerifiedHeaders));

  return {
    ok: true,
    mode,
    isSecuredMode,
    identity,
    caller,
    effectivePermissions,
    enforceTier1Access,
    enforceTier2Capabilities,
    ...(identity?.authorityValidUntil !== undefined
      ? { authorityValidUntil: identity.authorityValidUntil }
      : {}),
    ...(identity?.tokenId !== undefined ? { tokenId: identity.tokenId } : {}),
  };
}

/**
 * Verify Tier-1 (`plugin:<pluginId>:access`) + Tier-2 (`requiredPermissions`) before invoking any plugin handler.
 */
export function evaluatePluginSurfaceAccess(input: {
  readonly pluginId: string;
  readonly surface: { requiredPermissions?: readonly string[]; permissions?: unknown };
  readonly effectivePermissions: readonly string[];
  readonly enforceTier1Access: boolean;
  readonly enforceTier2Capabilities: boolean;
  readonly correlationId: string;
}): SurfaceAuthorizationDecision {
  const surfaceCapabilities = getSurfaceRequiredPermissions(input.surface);
  const mustCheckTier1 =
    input.enforceTier1Access ||
    (input.enforceTier2Capabilities && surfaceCapabilities.length > 0);

  const canonicalRequired: string[] = [];

  if (mustCheckTier1) {
    canonicalRequired.push(pluginAccessPermissionId(input.pluginId));
  }

  if (input.enforceTier2Capabilities || surfaceCapabilities.length > 0) {
    for (const rawPerm of surfaceCapabilities) {
      try {
        const canonical = resolvePluginPermissionId(input.pluginId, rawPerm);
        if (!canonicalRequired.includes(canonical)) {
          canonicalRequired.push(canonical);
        }
      } catch (error) {
        return {
          allowed: false,
          statusCode: 400,
          envelope: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: error instanceof Error ? error.message : 'Invalid surface permission declaration.',
            correlationId: input.correlationId,
          }),
        };
      }
    }
  }

  if (!mustCheckTier1 && !input.enforceTier2Capabilities) {
    return { allowed: true, requiredPermissions: canonicalRequired };
  }

  for (const requiredPerm of canonicalRequired) {
    if (!permissionSetAllows(input.effectivePermissions, requiredPerm)) {
      return {
        allowed: false,
        statusCode: 403,
        missingPermission: requiredPerm,
        envelope: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          correlationId: input.correlationId,
          details: { permission: requiredPerm },
        }),
      };
    }
  }

  return { allowed: true, requiredPermissions: canonicalRequired };
}

export interface CreateStreamRevocationWatcherOptions {
  readonly context: StreamAuthorizationCheckContext;
  readonly streamAuthorizer?: StreamAuthorizer;
  readonly onRevocationSubscribe?: (listener: (event?: StreamRevocationEvent) => void) => () => void;
  readonly eventBus?: StreamEventBusLike;
  /** Periodic recheck interval when `streamAuthorizer` is configured (default: 500ms, capped <= 1000ms). */
  readonly revocationSweepIntervalMs?: number;
  readonly onRevoked: (reason: string, missingPermission?: string) => void;
}

export interface StreamRevocationWatcher {
  readonly isRevoked: () => boolean;
  readonly recheck: () => Promise<boolean>;
  readonly dispose: () => void;
}

function eventMatchesStream(
  event: StreamRevocationEvent | undefined,
  context: StreamAuthorizationCheckContext,
): boolean {
  if (!event || typeof event !== 'object') {
    return true;
  }
  if (event.tenantId && event.tenantId !== context.tenantId) {
    return false;
  }
  if (event.projectId && context.projectId && event.projectId !== context.projectId) {
    return false;
  }
  if (event.userId && context.caller.userId && event.userId !== context.caller.userId) {
    return false;
  }
  if (event.tokenId && context.tokenId && event.tokenId !== context.tokenId) {
    return false;
  }
  return true;
}

/**
 * Watch an open SSE (`200`) or WebSocket (`101`) stream for `authorityValidUntil` expiry,
 * `rbac.updated` / revocation callbacks, per-frame checks, and bounded `<= 1s` sweeps
 * (`S-399.6`, `S-402.3`, `S-403.6`).
 */
export function createStreamRevocationWatcher(
  options: CreateStreamRevocationWatcherOptions,
): StreamRevocationWatcher {
  const { context, streamAuthorizer } = options;
  let disposed = false;
  let revoked = false;
  let currentValidUntil = context.initialAuthorityValidUntil;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  let inflightCheck: Promise<boolean> | undefined;
  const unsubscribers: Array<() => void> = [];

  const clearDeadlineTimer = () => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
  };

  const dispose = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    clearDeadlineTimer();
    if (sweepTimer !== undefined) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
    while (unsubscribers.length > 0) {
      const unsub = unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // Ignore teardown errors
      }
    }
  };

  const triggerRevoke = (reason: string, missingPermission?: string): false => {
    if (revoked || disposed) {
      return false;
    }
    revoked = true;
    dispose();
    options.onRevoked(reason, missingPermission);
    return false;
  };

  const scheduleDeadline = (validUntil: number | undefined) => {
    clearDeadlineTimer();
    currentValidUntil = validUntil;
    if (disposed || revoked || validUntil === undefined) {
      return;
    }
    const delayMs = Math.max(0, validUntil - Date.now());
    deadlineTimer = setTimeout(() => {
      if (disposed || revoked) {
        return;
      }
      if (streamAuthorizer) {
        void recheck();
      } else {
        triggerRevoke('authority_expired');
      }
    }, delayMs);
    deadlineTimer.unref?.();
  };

  const runAuthorizerCheck = async (): Promise<boolean> => {
    if (revoked || disposed) {
      return false;
    }

    if (!streamAuthorizer) {
      if (currentValidUntil !== undefined && Date.now() >= currentValidUntil) {
        return triggerRevoke('authority_expired');
      }
      return true;
    }

    let result: StreamAuthorizationResult | boolean;
    try {
      result = await streamAuthorizer(context);
    } catch {
      return triggerRevoke('authorizer_error');
    }

    if (revoked || disposed) {
      return false;
    }

    if (typeof result === 'boolean') {
      if (!result) {
        return triggerRevoke('permission_revoked', context.requiredPermissions[0]);
      }
      if (currentValidUntil !== undefined && Date.now() >= currentValidUntil) {
        return triggerRevoke('authority_expired');
      }
      return true;
    }

    if (result.allowed === false) {
      return triggerRevoke(result.reason ?? 'permission_revoked', context.requiredPermissions[0]);
    }

    const nextValidUntil =
      result.authorityValidUntil !== undefined ? result.authorityValidUntil : currentValidUntil;
    if (nextValidUntil !== undefined && Date.now() >= nextValidUntil) {
      return triggerRevoke('authority_expired');
    }
    if (result.authorityValidUntil !== undefined && result.authorityValidUntil !== currentValidUntil) {
      scheduleDeadline(result.authorityValidUntil);
    }

    if (result.permissions !== undefined) {
      for (const reqPerm of context.requiredPermissions) {
        if (!permissionSetAllows(result.permissions, reqPerm)) {
          return triggerRevoke(result.reason ?? 'permission_revoked', reqPerm);
        }
      }
    }

    return true;
  };

  const recheck = (): Promise<boolean> => {
    if (revoked || disposed) {
      return Promise.resolve(false);
    }
    if (inflightCheck) {
      return inflightCheck;
    }
    inflightCheck = runAuthorizerCheck().finally(() => {
      inflightCheck = undefined;
    });
    return inflightCheck;
  };

  scheduleDeadline(currentValidUntil);

  if (options.onRevocationSubscribe) {
    const unsub = options.onRevocationSubscribe((event) => {
      if (!disposed && !revoked && eventMatchesStream(event, context)) {
        void recheck();
      }
    });
    unsubscribers.push(unsub);
  }

  if (options.eventBus) {
    for (const topic of ['rbac.updated', 'auth.revoked'] as const) {
      try {
        const unsub = options.eventBus.subscribe<StreamRevocationEvent>(topic, (event) => {
          if (!disposed && !revoked && eventMatchesStream(event, context)) {
            void recheck();
          }
        });
        if (typeof unsub === 'function') {
          unsubscribers.push(unsub);
        }
      } catch {
        // Non-fatal if eventBus adapter does not support subscriptions in test harness
      }
    }
  }

  if (streamAuthorizer && options.revocationSweepIntervalMs !== 0) {
    const intervalMs = Math.min(Math.max(25, options.revocationSweepIntervalMs ?? 500), 1000);
    sweepTimer = setInterval(() => {
      if (!disposed && !revoked) {
        void recheck();
      }
    }, intervalMs);
    sweepTimer.unref?.();
  }

  return {
    isRevoked: () => revoked,
    recheck,
    dispose,
  };
}
