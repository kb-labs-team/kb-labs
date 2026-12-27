import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import {
  activityIdentity,
  FORWARDED_IDENTITY_HEADER_NAMES,
  localActivityIdentity,
  readForwardedIdentity,
} from '@kb-labs/gateway-contracts';
import {
  derivePluginPrincipalId,
  derivePluginPrincipalType,
  extractLocalSimulatePermissions,
  isLocalGatewayConfig,
  isLocalGatewayPrincipal,
  isSecuredGatewayConfig,
  resolveServiceAuthMode,
  type PluginCallerDescriptor,
} from '@kb-labs/plugin-contracts';

export { extractLocalSimulatePermissions, isSecuredGatewayConfig };

export interface PluginCallerIdentityResolution {
  authenticated: boolean;
  projectId: string;
  tenantId: string;
  userId?: string;
  principalId: string;
  principalType: PluginCallerDescriptor['principalType'];
  source?: string;
  assurance?: PluginCallerDescriptor['assurance'];
  tokenId?: string;
  appId?: string;
  automationId?: string;
  policyRevision?: number;
  authorityValidUntil?: number;
  mode: 'local' | 'secured';
  securedMode: boolean;
  permissions: readonly string[];
  localSimulatePermissions?: readonly string[];
  enforcePluginRbac?: boolean;
  canApprove?: boolean;
  caller: PluginCallerDescriptor;
}

/** Resolve Activity authority using the same verified boundary for commands and routes. */
export function resolveActivityIdentity(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  projectId: string | undefined,
  localMode: boolean,
  secret: string | undefined,
): {
  projectId: string;
  tenantId: string;
  userId?: string;
  mode: 'local' | 'secured';
  securedMode: boolean;
  permissions: readonly string[];
  canApprove?: boolean;
} | undefined {
  const forwarded = readForwardedIdentity(headers, secret);
  if (forwarded.kind === 'identity') {
    const effectiveProjectId = projectId ?? forwarded.auth.projectId ?? '_platform';
    const identity = activityIdentity(forwarded.auth, effectiveProjectId);
    const securedMode = !localMode;
    return {
      projectId: effectiveProjectId,
      tenantId: identity.tenantId,
      userId: forwarded.auth.userId,
      mode: localMode ? 'local' : 'secured',
      securedMode,
      ...((identity.actorType === 'human' || identity.localOperator) &&
        (identity.permissions.includes('*') || identity.permissions.includes('activity.answer'))
        ? { canApprove: true } : {}),
      permissions: identity.permissions.map(permission => permission === '*' ? '*' : permission.replace('.', ':')),
    };
  }
  if (!localMode) { return undefined; }
  const effectiveProjectId = projectId ?? '_platform';
  const identity = localActivityIdentity(effectiveProjectId);
  return {
    projectId: effectiveProjectId,
    tenantId: identity.tenantId,
    userId: 'local-admin',
    mode: 'local',
    securedMode: false,
    canApprove: true,
    permissions: identity.permissions.map(permission => permission === '*' ? '*' : permission.replace('.', ':')),
  };
}

export function isLocalActivityMode(config: unknown): boolean {
  return isLocalGatewayConfig(config);
}

export function hasForwardedIdentityHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
): boolean {
  for (const name of FORWARDED_IDENTITY_HEADER_NAMES) {
    if (headers[name] !== undefined) {
      return true;
    }
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && key.toLowerCase().startsWith('x-kb-auth-')) {
      return true;
    }
  }
  return false;
}

export interface PlatformConfigReader {
  config: {
    getConfig(section: string): unknown;
  };
}

export interface RestPlatformCallerResult {
  readonly callerIdentity: PluginCallerIdentityResolution | undefined;
  readonly localMode: boolean;
  readonly isExplicitSecured: boolean;
  readonly simulatedPermissions: readonly string[] | undefined;
}

/**
 * Resolve REST caller identity and effective auth mode from platform config + request headers.
 * Single shared helper used by plugin routes, registry snapshots, and command execution.
 */
export async function resolveRestPluginCallerFromPlatform(
  platformInstance: PlatformConfigReader,
  headers: Readonly<Record<string, string | string[] | undefined>>,
  projectId: string | undefined,
  options?: { readonly treatForwardedHeadersAsSecured?: boolean },
): Promise<RestPlatformCallerResult> {
  const [gatewayConfig, policyConfig] = await Promise.all([
    Promise.resolve(platformInstance.config.getConfig('gateway')).catch(() => undefined),
    Promise.resolve(platformInstance.config.getConfig('policy')).catch(() => undefined),
  ]);
  const simulatedPermissions = extractLocalSimulatePermissions(policyConfig, gatewayConfig);
  const resolvedMode = resolveServiceAuthMode({
    env: process.env,
    ...(process.env.KB_TOPOLOGY === 'secured' ? { explicitMode: 'secured' as const } : {}),
    gatewayConfig,
    simulatedPermissions,
    hasForwardedHeaders:
      Boolean(options?.treatForwardedHeadersAsSecured) && hasForwardedIdentityHeaders(headers),
  });
  const localMode = resolvedMode.mode === 'local';
  const isExplicitSecured = resolvedMode.securedMode;
  const callerIdentity = resolvePluginCallerIdentity(
    headers,
    projectId,
    localMode,
    process.env.GATEWAY_INTERNAL_SECRET,
    localMode ? simulatedPermissions : undefined,
  );
  return {
    callerIdentity,
    localMode,
    isExplicitSecured,
    simulatedPermissions,
  };
}

/**
 * Resolve full caller identity, preserved `AuthContext.permissions` (including `plugin:<id>:*`),
 * and IPC-serializable `PluginCallerDescriptor` (ADR-0063 §5).
 */
export function resolvePluginCallerIdentity(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  projectId: string | undefined,
  localMode: boolean,
  secret: string | undefined,
  localSimulatePermissions?: readonly string[],
): PluginCallerIdentityResolution | undefined {
  const forwarded = readForwardedIdentity(headers, secret);
  if (forwarded.kind === 'identity') {
    const auth = forwarded.auth;
    const isPatCaller = auth.source === 'api-token';
    const isLocalMachine = !isPatCaller && isLocalGatewayPrincipal(auth);
    const mode: 'local' | 'secured' = !isPatCaller && (localMode || isLocalMachine) ? 'local' : 'secured';
    const securedMode = mode === 'secured';

    if (
      (securedMode || isPatCaller) &&
      auth.authorityValidUntil !== undefined &&
      Date.now() >= auth.authorityValidUntil
    ) {
      return undefined;
    }

    const isSimulatedLocal =
      isLocalMachine && !auth.permissions.includes(WILDCARD_PERMISSION);
    const resolvedLocalSim =
      mode === 'local' && !isPatCaller
        ? (localSimulatePermissions ?? (isSimulatedLocal ? auth.permissions : undefined))
        : undefined;
    const effectivePermissions =
      resolvedLocalSim !== undefined
        ? [...resolvedLocalSim]
        : [...auth.permissions];

    const effectiveProjectId = projectId ?? auth.projectId ?? '_platform';
    const actIdentity = activityIdentity(auth, effectiveProjectId);
    const canApprove =
      (actIdentity.actorType === 'human' || actIdentity.localOperator) &&
      (resolvedLocalSim !== undefined
        ? effectivePermissions.includes(WILDCARD_PERMISSION) ||
          effectivePermissions.includes('activity:answer') ||
          effectivePermissions.includes('activity.answer')
        : actIdentity.permissions.includes('*') || actIdentity.permissions.includes('activity.answer'));

    const principalType = derivePluginPrincipalType({
      type: auth.type,
      source: auth.source,
      isLocalOperator: isLocalMachine,
    });
    const principalId = derivePluginPrincipalId({
      principalType,
      userId: auth.userId,
      tokenId: auth.tokenId,
      appId: auth.appId,
      automationId: auth.automationId,
    });

    const caller: PluginCallerDescriptor = {
      authenticated: true,
      principalId,
      principalType,
      ...(auth.source !== undefined ? { source: auth.source } : {}),
      ...(auth.assurance !== undefined ? { assurance: auth.assurance } : {}),
      tenantId: auth.namespaceId,
      projectId: effectiveProjectId,
      userId: auth.userId,
      permissions: effectivePermissions,
      ...(auth.policyRevision !== undefined ? { policyRevision: auth.policyRevision } : {}),
    };

    return {
      authenticated: true,
      projectId: effectiveProjectId,
      tenantId: auth.namespaceId,
      userId: auth.userId,
      principalId,
      principalType,
      ...(auth.source !== undefined ? { source: auth.source } : {}),
      ...(auth.assurance !== undefined ? { assurance: auth.assurance } : {}),
      ...(auth.tokenId !== undefined ? { tokenId: auth.tokenId } : {}),
      ...(auth.appId !== undefined ? { appId: auth.appId } : {}),
      ...(auth.automationId !== undefined ? { automationId: auth.automationId } : {}),
      ...(auth.policyRevision !== undefined ? { policyRevision: auth.policyRevision } : {}),
      ...(auth.authorityValidUntil !== undefined ? { authorityValidUntil: auth.authorityValidUntil } : {}),
      mode,
      securedMode,
      ...(canApprove ? { canApprove: true } : {}),
      permissions: effectivePermissions,
      ...(resolvedLocalSim !== undefined
        ? { localSimulatePermissions: effectivePermissions }
        : {}),
      enforcePluginRbac: securedMode || resolvedLocalSim !== undefined,
      caller,
    };
  }

  if (!localMode) {
    return undefined;
  }

  const effectiveProjectId = projectId ?? '_platform';
  const effectivePermissions =
    localSimulatePermissions !== undefined
      ? [...localSimulatePermissions]
      : [WILDCARD_PERMISSION];
  const caller: PluginCallerDescriptor = {
    authenticated: true,
    principalId: 'local-admin',
    principalType: 'local',
    tenantId: 'local',
    projectId: effectiveProjectId,
    userId: 'local-admin',
    permissions: effectivePermissions,
  };

  return {
    authenticated: true,
    projectId: effectiveProjectId,
    tenantId: 'local',
    userId: 'local-admin',
    principalId: 'local-admin',
    principalType: 'local',
    mode: 'local',
    securedMode: false,
    canApprove: true,
    permissions: effectivePermissions,
    ...(localSimulatePermissions !== undefined
      ? { localSimulatePermissions: effectivePermissions, enforcePluginRbac: true }
      : {}),
    caller,
  };
}
