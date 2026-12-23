/**
 * MCP authorization — decides which tools an authenticated identity may see and
 * call, and constructs IPC-serializable `PluginCallerDescriptor` values for V3
 * command execution (ADR-0063 §5).
 */

import { can, type Policy, type Identity } from '@kb-labs/core-policy';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  buildPluginCallerDescriptor,
  derivePluginPrincipalId,
  derivePluginPrincipalType,
  type PluginCallerDescriptor,
} from '@kb-labs/plugin-contracts';

/**
 * Map the gateway-resolved AuthContext to the policy seam. Forwarded gateway
 * permissions are roles here because core-policy matches allow/deny labels
 * against Identity.roles.
 */
export function toIdentity(auth: AuthContext): Identity {
  return { user: auth.userId, roles: [auth.type, auth.tier, ...auth.permissions] };
}

/**
 * Map a command's operationType to a PDP action verb. Read commands require the
 * read action; everything that can mutate or execute requires the write action.
 * Unknown/undefined operation types fail safe to write (the stronger gate).
 */
export function actionForOperation(operationType: string | undefined): string {
  return operationType === 'read' ? 'mcp.read' : 'mcp.write';
}

/** Predicate: may this identity use a command of the given operationType on the given plugin? */
export type Permits = (operationType: string | undefined, resource: string) => boolean;

/**
 * Build a permits predicate bound to a resolved policy and identity.
 */
export function createPermits(policy: Policy, auth: AuthContext): Permits {
  const identity = toIdentity(auth);
  return (operationType, resource) =>
    can(policy, identity, actionForOperation(operationType), resource);
}

export function deriveMcpPrincipalType(
  auth: AuthContext | null,
  isLocalOperator: boolean,
): PluginCallerDescriptor['principalType'] {
  return derivePluginPrincipalType({
    type: auth?.type,
    source: auth?.source,
    isLocalOperator,
  });
}

export function deriveMcpPrincipalId(
  auth: AuthContext | null,
  principalType: PluginCallerDescriptor['principalType'],
): string {
  return derivePluginPrincipalId({
    principalType,
    userId: auth?.userId,
    tokenId: auth?.tokenId,
    appId: auth?.appId,
    automationId: auth?.automationId,
  });
}

/**
 * Construct an IPC-serializable `PluginCallerDescriptor` for MCP command execution (`S-403.3`, `S-403.6`).
 */
export function buildMcpCallerDescriptor(input: {
  readonly authCtx: AuthContext | null;
  readonly authMode: 'local' | 'secured';
  readonly projectId?: string;
  readonly callerPermissions: readonly string[];
  readonly localGatewayIdentity?: boolean;
  /**
   * When `true` (default), `callerPermissions: []` is preserved as an explicit
   * zero-permission set instead of being promoted to `['*']` (`H12`, `S-403.5`).
   */
  readonly explicitPermissions?: boolean;
}): PluginCallerDescriptor {
  return buildPluginCallerDescriptor({
    auth: input.authCtx,
    mode: input.authMode,
    projectId: input.projectId,
    permissions: input.callerPermissions,
    explicitPermissions: input.explicitPermissions ?? true,
    isLocalOperator: input.localGatewayIdentity,
  });
}
