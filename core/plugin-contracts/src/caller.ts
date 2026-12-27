/**
 * Shared caller identity, runtime auth-mode, and `localSimulatePermissions` helpers
 * (ADR-0063 §4.6, §5.2).
 *
 * Gateway is the sole public network perimeter and Policy PDP. Internal services
 * consume Gateway-verified forwarded identity and check plugin manifest metadata
 * against the caller's effective `permissions[]` using these shared helpers rather
 * than duplicating mode or principal-mapping logic per service.
 */

import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type { PluginCallerDescriptor } from './descriptor.js';

export type ServiceAuthMode = 'local' | 'secured';

export interface ResolvedServiceAuthMode {
  readonly mode: ServiceAuthMode;
  readonly securedMode: boolean;
  readonly enforcePluginRbac: boolean;
}

export interface ResolveServiceAuthModeOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly gatewayConfig?: unknown;
  readonly explicitMode?: ServiceAuthMode;
  readonly modeEnvVar?: string;
  readonly simulatedPermissions?: readonly string[];
  readonly hasForwardedHeaders?: boolean;
}

export interface PluginPrincipalIdentityInput {
  readonly type?: string;
  readonly source?: string;
  readonly assurance?: PluginCallerDescriptor['assurance'];
  readonly userId?: string;
  readonly namespaceId?: string;
  readonly projectId?: string;
  readonly tokenId?: string;
  readonly appId?: string;
  readonly automationId?: string;
  readonly policyRevision?: number;
}

export interface BuildPluginCallerDescriptorInput {
  readonly auth?: PluginPrincipalIdentityInput | null;
  readonly mode: ServiceAuthMode;
  readonly projectId?: string;
  readonly permissions: readonly string[];
  /**
   * When `true`, an empty `permissions` array represents an explicit zero-permission
   * set (e.g. `localSimulatePermissions: []` or a constrained principal) and MUST NOT
   * be promoted to `['*']` for local operators (`H12`, `S-403.5`).
   */
  readonly explicitPermissions?: boolean;
  readonly isLocalOperator?: boolean;
  readonly explicitPrincipalType?: PluginCallerDescriptor['principalType'];
  readonly explicitPrincipalId?: string;
  readonly defaultTenantId?: string;
}

/**
 * Returns true when an identity represents the Gateway-synthesized local operator
 * (`type: 'machine'`, `userId: 'local-admin'`, `namespaceId: 'local'`, no `tokenId`).
 */
export function isLocalGatewayPrincipal(input: {
  readonly type?: string;
  readonly userId?: string;
  readonly namespaceId?: string;
  readonly tokenId?: string;
}): boolean {
  return (
    input.type === 'machine' &&
    input.userId === 'local-admin' &&
    input.namespaceId === 'local' &&
    !input.tokenId
  );
}

/**
 * Canonical mapping from Gateway `AuthContext` (`type`, `source`) to `PluginCallerDescriptor['principalType']`.
 */
export function derivePluginPrincipalType(input: {
  readonly type?: string;
  readonly source?: string;
  readonly explicit?: PluginCallerDescriptor['principalType'];
  readonly isLocalOperator?: boolean;
}): PluginCallerDescriptor['principalType'] {
  if (input.explicit) {
    return input.explicit;
  }
  if (input.isLocalOperator || input.source === 'local-studio') {
    return 'local';
  }
  switch (input.source) {
    case 'api-token':
      return 'pat';
    case 'proxy-session':
      return 'proxy-session';
    case 'platform-app':
      return 'platform-app';
    case 'automation':
      return 'automation';
    case 'host-runner':
      return 'machine';
    default:
      break;
  }
  return input.type === 'machine' ? 'machine' : 'user';
}

/**
 * Canonical mapping from principal type and identity fields to `PluginCallerDescriptor['principalId']`.
 */
export function derivePluginPrincipalId(input: {
  readonly principalType: PluginCallerDescriptor['principalType'];
  readonly explicitPrincipalId?: string;
  readonly userId?: string;
  readonly tokenId?: string;
  readonly appId?: string;
  readonly automationId?: string;
}): string {
  if (input.explicitPrincipalId) {
    return input.explicitPrincipalId;
  }
  switch (input.principalType) {
    case 'pat':
      return input.tokenId || input.userId || 'pat';
    case 'platform-app':
      return input.appId || input.userId || 'platform-app';
    case 'automation':
      return input.automationId || input.userId || 'automation';
    case 'local':
      return input.userId || 'local-admin';
    default:
      return input.userId || 'anonymous';
  }
}

/**
 * Construct a normalized, IPC-serializable `PluginCallerDescriptor`.
 */
export function buildPluginCallerDescriptor(
  input: BuildPluginCallerDescriptorInput,
): PluginCallerDescriptor {
  const auth = input.auth ?? undefined;
  const isLocalOperator =
    Boolean(input.isLocalOperator) ||
    (!auth && input.mode === 'local') ||
    (auth !== undefined && isLocalGatewayPrincipal(auth));

  const principalType = derivePluginPrincipalType({
    type: auth?.type,
    source: auth?.source,
    explicit: input.explicitPrincipalType,
    isLocalOperator,
  });

  const principalId = derivePluginPrincipalId({
    principalType,
    explicitPrincipalId: input.explicitPrincipalId,
    userId: auth?.userId,
    tokenId: auth?.tokenId,
    appId: auth?.appId,
    automationId: auth?.automationId,
  });

  const tenantId =
    auth?.namespaceId ??
    input.defaultTenantId ??
    (input.mode === 'local' ? 'local' : 'anonymous');
  const projectId = input.projectId ?? auth?.projectId;
  const userId = auth?.userId ?? (isLocalOperator ? 'local-admin' : undefined);
  const permissions =
    isLocalOperator && !input.explicitPermissions && input.permissions.length === 0
      ? [WILDCARD_PERMISSION]
      : [...input.permissions];

  return {
    authenticated: isLocalOperator || Boolean(auth),
    principalId,
    principalType,
    ...(auth?.source !== undefined ? { source: auth.source } : {}),
    ...(auth?.assurance !== undefined ? { assurance: auth.assurance } : {}),
    tenantId,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(userId !== undefined ? { userId } : {}),
    permissions,
    ...(auth?.policyRevision !== undefined ? { policyRevision: auth.policyRevision } : {}),
  };
}

function readAccessMode(config: unknown): unknown {
  if (!config || typeof config !== 'object' || !('access' in config)) {
    return undefined;
  }
  const access = (config as { access?: unknown }).access;
  if (!access || typeof access !== 'object' || !('mode' in access)) {
    return undefined;
  }
  return (access as { mode?: unknown }).mode;
}

export function isLocalGatewayConfig(config: unknown): boolean {
  return readAccessMode(config) === 'local';
}

export function isSecuredGatewayConfig(config: unknown): boolean {
  return readAccessMode(config) === 'secured';
}

function readLocalSimulateArray(candidate: unknown): readonly string[] | undefined {
  if (!candidate || typeof candidate !== 'object' || !('localSimulatePermissions' in candidate)) {
    return undefined;
  }
  const raw = (candidate as { localSimulatePermissions?: unknown }).localSimulatePermissions;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  return raw.filter((item): item is string => typeof item === 'string');
}

/**
 * Extract `policy.localSimulatePermissions` from policy config or gateway config.
 */
export function extractLocalSimulatePermissions(
  policyConfig: unknown,
  gatewayConfig?: unknown,
): readonly string[] | undefined {
  const fromPolicy = readLocalSimulateArray(policyConfig);
  if (fromPolicy !== undefined) {
    return fromPolicy;
  }
  if (gatewayConfig && typeof gatewayConfig === 'object' && 'policy' in gatewayConfig) {
    const nested = readLocalSimulateArray((gatewayConfig as { policy?: unknown }).policy);
    if (nested !== undefined) {
      return nested;
    }
  }
  return readLocalSimulateArray(gatewayConfig);
}

/**
 * Canonical runtime auth-mode resolution shared across internal platform services.
 *
 * Precedence:
 * 1. `explicitMode`
 * 2. `modeEnvVar` (when defined in `env`): `'local'` iff value is `'local'` and `KB_SECURED_MODE !== 'true'`
 * 3. `gatewayConfig.access.mode === 'local'` (unless `KB_SECURED_MODE === 'true'`)
 * 4. `GATEWAY_INTERNAL_SECRET`, `KB_SECURED_MODE === 'true'`, `gatewayConfig.access.mode === 'secured'`, or `hasForwardedHeaders`
 * 5. Default `'local'`
 */
export function resolveServiceAuthMode(
  options: ResolveServiceAuthModeOptions = {},
): ResolvedServiceAuthMode {
  const env = options.env;
  const forcedSecured = env?.KB_SECURED_MODE === 'true' || env?.KB_TOPOLOGY === 'secured';

  let mode: ServiceAuthMode;
  if (options.explicitMode !== undefined) {
    mode = options.explicitMode;
  } else if (options.modeEnvVar && env && env[options.modeEnvVar] !== undefined) {
    mode = env[options.modeEnvVar] === 'local' && !forcedSecured ? 'local' : 'secured';
  } else if (isLocalGatewayConfig(options.gatewayConfig) && !forcedSecured) {
    mode = 'local';
  } else if (
    Boolean(env?.GATEWAY_INTERNAL_SECRET) ||
    forcedSecured ||
    isSecuredGatewayConfig(options.gatewayConfig) ||
    Boolean(options.hasForwardedHeaders)
  ) {
    mode = 'secured';
  } else {
    mode = 'local';
  }

  return {
    mode,
    securedMode: mode === 'secured',
    enforcePluginRbac: mode === 'secured' || options.simulatedPermissions !== undefined,
  };
}
