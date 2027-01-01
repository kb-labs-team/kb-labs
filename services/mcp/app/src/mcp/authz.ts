/**
 * MCP authorization — decides which tools an authenticated identity may see and
 * call, and constructs IPC-serializable `PluginCallerDescriptor` values for V3
 * command execution (ADR-0063 §5).
 */

import { can, type Policy, type PolicyRule, type Identity } from '@kb-labs/core-policy';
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

function matchesPolicyAction(ruleAction: string, action: string): boolean {
  if (ruleAction === '*' || ruleAction === action) {
    return true;
  }
  if (ruleAction.endsWith('.*')) {
    return action.startsWith(ruleAction.slice(0, -1));
  }
  return false;
}

function matchesPolicyResource(ruleResource: string | undefined, resource: string | undefined): boolean {
  if (!ruleResource) {
    return true;
  }
  if (!resource) {
    return false;
  }
  if (ruleResource === '*' || ruleResource === resource) {
    return true;
  }
  if (ruleResource.endsWith('*')) {
    return resource.startsWith(ruleResource.slice(0, -1));
  }
  return false;
}

function matchesPolicyRoles(requiredRoles: readonly string[], identityRoles: readonly string[]): boolean {
  if (requiredRoles.includes('*')) {
    return true;
  }
  return identityRoles.some((role) => requiredRoles.includes(role));
}

function sanitizeRuleForStrictServiceToolCheck(rule: PolicyRule): PolicyRule | null {
  const allow = rule.allow?.filter((entry) => entry !== '*');
  const deny = rule.deny;
  const hasAllow = Boolean(allow && allow.length > 0);
  const hasDeny = Boolean(deny && deny.length > 0);
  if (!hasAllow && !hasDeny) {
    return null;
  }
  return {
    action: rule.action,
    ...(rule.resource !== undefined ? { resource: rule.resource } : {}),
    ...(hasAllow ? { allow } : {}),
    ...(hasDeny ? { deny } : {}),
  };
}

function hasExplicitPolicyDeny(
  rules: readonly PolicyRule[],
  identity: Identity,
  action: string,
  resource: string,
): boolean {
  return rules.some(
    (rule) =>
      Boolean(rule.deny && rule.deny.length > 0) &&
      matchesPolicyAction(rule.action, action) &&
      matchesPolicyResource(rule.resource, resource) &&
      matchesPolicyRoles(rule.deny!, identity.roles),
  );
}

/**
 * Return `true` when a policy would implicitly allow callers through an empty
 * rule list (`can()` returns `true` for `rules: []`) or any rule granting
 * wildcard `allow: ['*']` (such as `DEFAULT_POLICY` from `resolvePolicy({})`).
 */
export function isWildcardAllowAllPolicy(policy: Policy): boolean {
  if (!policy.rules || policy.rules.length === 0) {
    return true;
  }
  return policy.rules.some((rule) => Boolean(rule.allow?.includes('*')));
}

export interface CanExecuteServiceToolInput {
  readonly policy: Policy;
  readonly authCtx: AuthContext | null;
  readonly authMode: 'local' | 'secured';
  readonly callerPermissions: readonly string[];
  readonly serviceId: string;
  readonly toolName?: string;
  readonly method?: string;
  readonly permits: Permits | null;
  readonly hasSimulatedPermissions?: boolean;
}

// Keep this list aligned with the workflow service's canonical command routes.
// GET alone is insufficient to establish the required permission.
const WORKFLOW_READ_TOOLS = new Set([
  'workflow__workflow_defs_list',
  'workflow__workflow_defs_view',
  'workflow__workflow_runs_list',
  'workflow__workflow_runs_view',
  'workflow__workflow_runs_status',
  'workflow__workflow_runs_logs',
  'workflow__workflow_health',
]);

/**
 * Authorize a `serviceTools` listing or call (`F-GW-07`).
 *
 * Secured-mode, PAT, and simulated/zero-permission callers are NEVER evaluated
 * through wildcard `allow: ['*']` or empty `rules: []` defaults. Access fails
 * closed unless either:
 *   1. An explicit non-wildcard policy rule allows the caller (with no matching
 *      explicit deny rule), or
 *   2. The caller carries a real wildcard permission grant (`'*'`) in
 *      `callerPermissions` and no explicit deny rule forbids execution.
 */
export function canExecuteServiceTool(input: CanExecuteServiceToolInput): boolean {
  if (!input.permits) {
    return false;
  }

  const isWorkflowRead = input.serviceId === 'workflow' && input.method === 'GET' &&
    input.toolName !== undefined && WORKFLOW_READ_TOOLS.has(input.toolName);
  const identity: Identity = input.authCtx
    ? toIdentity(input.authCtx)
    : { user: 'local-simulated', roles: [...input.callerPermissions] };
  const strictRules = (input.policy.rules ?? [])
    .map(sanitizeRuleForStrictServiceToolCheck)
    .filter((rule): rule is PolicyRule => rule !== null);
  if (isWorkflowRead && hasExplicitPolicyDeny(strictRules, identity, 'mcp.read', input.serviceId)) {
    return false;
  }

  const isUnrestrictedLocal =
    input.authMode === 'local' &&
    !input.hasSimulatedPermissions &&
    input.authCtx?.source !== 'api-token';

  if (isUnrestrictedLocal) {
    return input.permits('execute', input.serviceId);
  }

  const action = actionForOperation('execute');

  if (hasExplicitPolicyDeny(strictRules, identity, action, input.serviceId)) {
    return false;
  }

  if (isWorkflowRead &&
    input.callerPermissions.includes('projects:read') &&
    input.callerPermissions.includes('workflows:read') &&
    can(input.policy, identity, 'mcp.read', input.serviceId)) {
    return true;
  }

  if (
    strictRules.length > 0 &&
    can({ ...input.policy, rules: strictRules }, identity, action, input.serviceId)
  ) {
    return true;
  }

  if (input.callerPermissions.length === 0) {
    return false;
  }

  return input.callerPermissions.includes('*');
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
