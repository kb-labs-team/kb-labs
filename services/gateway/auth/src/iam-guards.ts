/**
 * @module @kb-labs/gateway-auth/iam-guards
 *
 * Normative Human Assurance enforcement, complete root `Owner` lifecycle
 * protection, and Full-Impact Transactional Privilege Ceiling (`ADR-0063` §3,
 * `S-400.1`–`S-400.4`, `S-400.8`–`S-400.12`).
 */

import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
  type HumanAssurance,
} from '@kb-labs/core-contracts';
import type {
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import {
  doesPrincipalSatisfyAssurance,
  expandWildcardPermissions,
  type AssuranceEvaluationOptions,
  type UnifiedPolicyDecisionPoint,
} from './policy-pdp.js';
import type { IdpGroupMappingsStore } from './idp-group-mappings-store.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import type { ProjectMembershipsStore } from './project-memberships-store.js';
import type { RbacPluginCatalogStore } from './rbac-plugin-catalog-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RoleScope, type RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import { runInDocumentTransaction } from './tx-runner.js';
import type { User, UsersStore } from './users-store.js';

export type IamAdminPermission =
  | typeof PERMISSIONS.IAM_ROLES_MANAGE
  | typeof PERMISSIONS.IAM_USERS_MANAGE
  | typeof PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE
  | typeof PERMISSIONS.PROJECT_MEMBERS_MANAGE
  | typeof PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE
  | typeof PERMISSIONS.AUTH_PROVIDERS_MANAGE;

export type OwnerProtectedOperation =
  | 'disable'
  | 'delete'
  | 'edit-system-owner-role'
  | 'remove-system-owner-binding'
  | 'password-reset-link'
  | 'password-overwrite'
  | 'external-identity-link'
  | 'external-identity-unlink'
  | 'external-identity-replace'
  | 'recovery-settings'
  | 'auth-provider-trust'
  | 'ownership-transfer'
  | (string & {});

const ALWAYS_OWNER_PROTECTED_OPS: ReadonlySet<string> = new Set<string>([
  'edit-system-owner-role',
  'remove-system-owner-binding',
  'auth-provider-trust',
  'ownership-transfer',
]);

export function extractCallerActorId(principal: AuthenticatedPrincipal): string {
  switch (principal.kind) {
    case 'human':
    case 'proxy-session':
      return principal.userId.trim();
    case 'pat': {
      const tokenId = principal.tokenId.trim();
      const ownerUserId = principal.ownerUserId.trim();
      return tokenId && ownerUserId ? `pat:${tokenId}:${ownerUserId}` : '';
    }
    case 'platform-app': {
      const appId = principal.appId.trim();
      return appId ? `app:${appId}` : '';
    }
    case 'host-runner': {
      const hostId = principal.hostId.trim();
      return hostId ? `host:${hostId}` : '';
    }
    case 'automation': {
      const automationId = principal.automationId.trim();
      return automationId ? `automation:${automationId}` : '';
    }
    case 'machine': {
      const machineId = principal.machineId.trim();
      return machineId ? `machine:${machineId}` : '';
    }
    case 'local':
      return (principal.userId ?? principal.principalId).trim();
  }
}

function extractCallerActorType(principal: AuthenticatedPrincipal): string {
  switch (principal.kind) {
    case 'human':
    case 'proxy-session':
    case 'pat':
      return 'user';
    case 'automation':
      return 'automation';
    case 'local':
      return 'local';
    case 'platform-app':
    case 'host-runner':
    case 'machine':
      return 'machine';
  }
}

/**
 * Enforce the `ADR-0063` §3.1 Normative Assurance Matrix (`S-400.4`).
 * Throws `403 KB_AUTH_FORBIDDEN` when `principal` does not meet `minimumAssurance`.
 */
export function assertMinimumAssurance(
  principal: AuthenticatedPrincipal,
  minimumAssurance: HumanAssurance,
  options: AssuranceEvaluationOptions = {},
): void {
  if (!doesPrincipalSatisfyAssurance(principal, minimumAssurance, options)) {
    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      `Operation requires minimum human assurance "${minimumAssurance}" (caller kind="${principal.kind}").`,
      { details: { minimumAssurance, principalKind: principal.kind } },
    );
  }
}

export interface AssertOwnerMutationOptions {
  readonly audit?: SecurityAuditStore;
  readonly users?: UsersStore;
  readonly targetRoleId?: string;
}

/**
 * Enforce complete root `Owner` lifecycle protection (`ADR-0063` §3.2, `S-400.1`, `S-400.8`).
 *
 * Throws `409 KB_AUTH_OWNER_PROTECTED` (and appends an immutable security audit event)
 * whenever a non-`owner-reauthenticated` caller attempts direct or indirect `Owner`
 * mutations or `authProvider` trust changes, or whenever `system:owner` permissions
 * are targeted for edit/removal.
 */
export type OwnerProtectedReason =
  | 'step_up_required'
  | 'not_owner'
  | 'immutable_role'
  | 'self_lockout'
  | 'cross_tenant'
  | 'non_human';

export async function assertOwnerMutationAllowed(
  callerPrincipal: AuthenticatedPrincipal,
  targetUser: Pick<User, 'userId' | 'tenantId' | 'isOwner'> | null | undefined,
  operation: OwnerProtectedOperation,
  options: AssertOwnerMutationOptions = {},
): Promise<void> {
  const touchesOwnerTarget =
    targetUser?.isOwner === true ||
    options.targetRoleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER ||
    ALWAYS_OWNER_PROTECTED_OPS.has(operation);

  if (!touchesOwnerTarget) {
    return;
  }

  const tenantId = targetUser?.tenantId ?? callerPrincipal.tenantId;
  const actorId = extractCallerActorId(callerPrincipal);
  const actorType = extractCallerActorType(callerPrincipal);

  const rejectOwnerProtected = async (
    reasonCode: OwnerProtectedReason,
    reason: string,
  ): Promise<never> => {
    if (options.audit) {
      let actorLabel: string | undefined;
      let targetLabel: string | undefined = options.targetRoleId;
      if (options.users) {
        if (actorId) {
          const actorRecord = await options.users.getById(actorId).catch(() => null);
          actorLabel = actorRecord?.displayName || actorRecord?.email || undefined;
        }
        if (targetUser?.userId) {
          const targetRecord = await options.users.getById(targetUser.userId).catch(() => null);
          targetLabel = targetRecord?.displayName || targetRecord?.email || targetLabel;
        }
      }
      await options.audit.append({
        tenantId,
        action: `owner.mutation.blocked:${operation}`,
        actorId,
        actorType,
        ...(actorLabel !== undefined ? { actorLabel } : {}),
        ...(targetUser?.userId !== undefined ? { targetId: targetUser.userId } : {}),
        ...(targetLabel !== undefined ? { targetLabel } : {}),
        outcome: 'conflict',
        code: 'KB_AUTH_OWNER_PROTECTED',
        details: { operation, reason: reasonCode, detail: reason },
      });
    }
    throw new GatewayAuthError(
      'KB_AUTH_OWNER_PROTECTED',
      `Root Owner protection blocked operation "${operation}" (${reason}).`,
      { details: { operation, reason: reasonCode } },
    );
  };

  // `system:owner` role permissions are immutable for everyone, including Owner (`ADR-0063` §3.2).
  if (operation === 'edit-system-owner-role') {
    return rejectOwnerProtected('immutable_role', 'system:owner role permissions are immutable');
  }

  if (callerPrincipal.kind === 'local') {
    if (!doesPrincipalSatisfyAssurance(callerPrincipal, 'owner-reauthenticated')) {
      return rejectOwnerProtected('step_up_required', 'local principal lacks owner-reauthenticated assurance');
    }
    return;
  }

  if (callerPrincipal.kind !== 'human') {
    return rejectOwnerProtected('non_human', `non-human principal "${callerPrincipal.kind}" cannot mutate Owner`);
  }

  if (callerPrincipal.tenantId !== tenantId) {
    return rejectOwnerProtected('cross_tenant', 'cross-tenant Owner mutation denied');
  }

  let isLiveOwner = callerPrincipal.isOwner === true;
  if (options.users) {
    const liveCaller = await options.users.getById(callerPrincipal.userId);
    isLiveOwner =
      liveCaller !== null &&
      liveCaller.status === 'active' &&
      liveCaller.tenantId === tenantId &&
      liveCaller.isOwner === true;
  }

  if (!isLiveOwner) {
    return rejectOwnerProtected('not_owner', 'caller is not the root Owner');
  }

  if (!doesPrincipalSatisfyAssurance(callerPrincipal, 'owner-reauthenticated')) {
    return rejectOwnerProtected('step_up_required', 'caller lacks step-up owner-reauthenticated assurance');
  }

  // Single-Owner invariant: active Owner cannot disable/delete self or strip `system:owner`
  // without first transferring ownership to another user.
  if (
    (operation === 'disable' ||
      operation === 'delete' ||
      operation === 'remove-system-owner-binding') &&
    targetUser?.isOwner === true
  ) {
    await rejectOwnerProtected(
      'self_lockout',
      'cannot disable, delete, or remove system:owner from the active root Owner without ownership transfer',
    );
  }
}

export interface DirectRoleImpactDescriptor {
  readonly roleId?: string;
  readonly scope: RoleScope;
  /** Specific project(s) where this role is being added/removed; omit for tenant-wide role definitions. */
  readonly projectIds?: readonly string[];
  readonly oldPermissions?: readonly string[];
  readonly newPermissions?: readonly string[];
}

export interface PreComputedSubjectScopeDiff {
  readonly subjectId: string;
  readonly projectId?: string;
  readonly prePermissions: readonly string[];
  readonly postPermissions: readonly string[];
}

export interface ScopedPermissionSet {
  readonly projectId?: string;
  readonly permissions: readonly string[];
  readonly allowedPluginIds?: readonly string[];
}

export interface AssertIamImpactInput<TResult = void> {
  readonly callerPrincipal: AuthenticatedPrincipal;
  readonly requiredAdminPermission: IamAdminPermission;
  /** Scope in which `requiredAdminPermission` must be held (`{ projectId }` for project IAM, `{}` for org IAM). */
  readonly authoritativeScope?: { readonly projectId?: string };
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly docs?: IDocumentDatabase;
  readonly users?: UsersStore;
  readonly roles?: RolesStore;
  readonly roleBindings?: RoleBindingsStore;
  readonly projectMemberships?: ProjectMembershipsStore;
  readonly idpGroupMappings?: IdpGroupMappingsStore;
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly pluginCatalog?: RbacPluginCatalogStore;
  readonly audit?: SecurityAuditStore;
  /** Target user (if mutating a user's status, roles, or memberships) for Owner protection checks. */
  readonly targetUser?: Pick<User, 'userId' | 'tenantId' | 'isOwner'> | null;
  readonly ownerOperation?: OwnerProtectedOperation;
  /** Users whose pre/post effective permissions must be diffed across `affectedScopes`. */
  readonly affectedUserIds?: readonly string[];
  /** Scopes (`{}` for org, `{ projectId }` for project) to evaluate pre/post diffs across. */
  readonly affectedScopes?: ReadonlyArray<{ readonly projectId?: string }>;
  /** Directly created, edited, deleted, bound, or unbound roles (including unbound roles `S-400.10`!). */
  readonly directRoles?: readonly DirectRoleImpactDescriptor[];
  /** Proposed explicit permission grants (e.g. invite `orgRoleIds`/`projectPolicies` or `AutomationGrant`). */
  readonly proposedScopedPermissionSets?: readonly ScopedPermissionSet[];
  /** Existing automation grant replaced or deleted by this mutation (`H11`, `S-400.11`). */
  readonly existingAutomationGrant?: ScopedPermissionSet | null;
  /** Removed explicit permission grants (e.g. automation delete/narrowing `H11`, `S-400.11`). */
  readonly removedScopedPermissionSets?: readonly ScopedPermissionSet[];
  /** Optional pre-computed pre/post diffs when evaluating without a `mutate` callback. */
  readonly preComputedDiffs?: readonly PreComputedSubjectScopeDiff[];
  /** Optional client-observed `policyRevision` for optimistic concurrency locking (`S-400.12`). */
  readonly expectedPolicyRevision?: number;
  /** Minimum human assurance (defaults to `'browser-operator'`; `'owner-reauthenticated'` for provider trust). */
  readonly minimumAssurance?: HumanAssurance;
  /**
   * Optional transactional mutation callback. Runs inside `docs.transaction(tx)`:
   * if ANY ceiling check fails, the entire transaction rolls back (`S-400.9`–`S-400.12`).
   */
  readonly mutate?: (tx: IDocumentTransaction) => Promise<TResult>;
}

function isSubsetOfCeiling(
  candidatePermissions: Iterable<string>,
  callerEffective: readonly string[],
): { ok: true } | { ok: false; offendingPermission: string } {
  const callerHasWildcard = callerEffective.includes(WILDCARD_PERMISSION);
  const callerSet = new Set(callerEffective);
  for (const perm of candidatePermissions) {
    if (callerHasWildcard) {
      continue;
    }
    if (perm === WILDCARD_PERMISSION || !callerSet.has(perm)) {
      return { ok: false, offendingPermission: perm };
    }
  }
  return { ok: true };
}

function computeSetDifference(
  left: readonly string[],
  right: readonly string[],
  universe: readonly string[],
): string[] {
  const expandedLeft = expandWildcardPermissions(left, universe);
  const rightHasWildcard = right.includes(WILDCARD_PERMISSION);
  if (rightHasWildcard) {
    return [];
  }
  const rightSet = new Set(right);
  return expandedLeft.filter((p) => !rightSet.has(p));
}

/**
 * Full-Impact Transactional Privilege Ceiling (`ADR-0063` §3.3, `S-400.2`–`S-400.4`,
 * `S-400.9`–`S-400.12`).
 *
 * 1. Enforces Normative Human Assurance (`browser-operator` or `owner-reauthenticated`).
 * 2. Enforces root `Owner` lifecycle protection (`409 KB_AUTH_OWNER_PROTECTED`).
 * 3. Independently verifies caller holds `requiredAdminPermission` in `authoritativeScope`
 *    (`403 KB_AUTH_FORBIDDEN` if missing, even when caller holds a superset of target permissions `S-400.3`!).
 * 4. Evaluates `effectiveAdded`, `effectiveRemoved`, and full old & proposed permission sets of
 *    every directly created/edited/deleted/added/removed role (including unbound roles `S-400.10`!)
 *    across every affected subject and scope `S`: every set must be `⊆ callerPreEffective(S)`
 *    (`403 KB_AUTH_PRIVILEGE_ESCALATION` on any violation, rolling back `mutate(tx)` completely).
 */
export async function assertIamImpactAllowed<TResult = void>(
  input: AssertIamImpactInput<TResult>,
): Promise<TResult> {
  const { callerPrincipal, requiredAdminPermission } = input;
  const tenantId = callerPrincipal.tenantId;
  const actorId = extractCallerActorId(callerPrincipal);
  const actorType = extractCallerActorType(callerPrincipal);
  const authoritativeScope = input.authoritativeScope ?? {};

  const requiredAssurance: HumanAssurance =
    input.minimumAssurance ??
    (requiredAdminPermission === PERMISSIONS.AUTH_PROVIDERS_MANAGE
      ? 'owner-reauthenticated'
      : 'browser-operator');

  // 1. Assurance Matrix check (`S-400.4`)
  try {
    assertMinimumAssurance(callerPrincipal, requiredAssurance);
  } catch (error) {
    if (input.audit) {
      await input.audit.append({
        tenantId,
        action: `iam.assurance.denied:${requiredAdminPermission}`,
        actorId,
        actorType,
        outcome: 'deny',
        code: 'KB_AUTH_FORBIDDEN',
        details: { requiredAssurance, principalKind: callerPrincipal.kind },
      });
    }
    throw error;
  }

  // 2. Owner lifecycle protection (`S-400.1`, `S-400.8`)
  const touchesSystemOwnerRole = input.directRoles?.some(
    (r) => r.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER,
  );
  if (input.targetUser || input.ownerOperation || touchesSystemOwnerRole) {
    await assertOwnerMutationAllowed(
      callerPrincipal,
      input.targetUser,
      input.ownerOperation ??
        (touchesSystemOwnerRole ? 'edit-system-owner-role' : 'iam-mutation'),
      {
        audit: input.audit,
        users: input.users,
        ...(touchesSystemOwnerRole ? { targetRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER } : {}),
      },
    );
  }

  // Helper to evaluate everything inside (or without) a DB transaction.
  let pendingAuditDenial:
    | {
        code: 'KB_AUTH_FORBIDDEN' | 'KB_AUTH_PRIVILEGE_ESCALATION';
        action: string;
        details: Record<string, unknown>;
      }
    | undefined;
  let committedRevisionToPublish: number | undefined;

  const evaluateAndMutate = async (tx?: IDocumentTransaction): Promise<TResult> => {
    // Optimistic `policyRevision` check at transaction start (`S-400.12`)
    const preRevision = input.policyRevisions
      ? await input.policyRevisions.getRevision(tenantId, tx)
      : 1;
    if (
      input.expectedPolicyRevision !== undefined &&
      preRevision !== input.expectedPolicyRevision
    ) {
      pendingAuditDenial = {
        code: 'KB_AUTH_PRIVILEGE_ESCALATION',
        action: `iam.revision_conflict:${requiredAdminPermission}`,
        details: { expectedPolicyRevision: input.expectedPolicyRevision, actualRevision: preRevision },
      };
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        `Stale policyRevision (${input.expectedPolicyRevision} !== ${preRevision}); concurrent policy change invalidated IAM mutation.`,
      );
    }

    const universe = input.pluginCatalog
      ? (await input.pluginCatalog.getCatalog(tenantId, tx)).allPermissionIds
      : Object.values(PERMISSIONS);

    const callerPreCache = new Map<string, readonly string[]>();
    const getCallerPreForScope = async (projectId?: string): Promise<readonly string[]> => {
      const key = projectId ?? '_org';
      const existing = callerPreCache.get(key);
      if (existing) {
        return existing;
      }
      const res = await input.pdp.enumerateScopedPermissionsInTx(
        callerPrincipal,
        projectId !== undefined ? { projectId } : undefined,
        tx,
      );
      callerPreCache.set(key, res.permissions);
      return res.permissions;
    };

    // 3. Independent Administrative Permission Prerequisite (`S-400.3`)
    const callerAuthScopePerms = await getCallerPreForScope(authoritativeScope.projectId);
    if (!permissionSetAllows(callerAuthScopePerms, requiredAdminPermission)) {
      pendingAuditDenial = {
        code: 'KB_AUTH_FORBIDDEN',
        action: `iam.admin_permission.denied:${requiredAdminPermission}`,
        details: {
          requiredAdminPermission,
          projectId: authoritativeScope.projectId ?? null,
        },
      };
      throw new GatewayAuthError(
        'KB_AUTH_FORBIDDEN',
        `Caller lacks required administrative permission "${requiredAdminPermission}" in scope "${authoritativeScope.projectId ?? 'organization'}".`,
        { details: { permission: requiredAdminPermission } },
      );
    }

    const failCeiling = (reason: string, offendingPermission: string, scopeLabel: string): never => {
      pendingAuditDenial = {
        code: 'KB_AUTH_PRIVILEGE_ESCALATION',
        action: `iam.ceiling.denied:${requiredAdminPermission}`,
        details: { reason, offendingPermission, scope: scopeLabel },
      };
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        `Privilege ceiling violation in scope "${scopeLabel}": missing "${offendingPermission}" (${reason}).`,
        { details: { offendingPermission, scope: scopeLabel } },
      );
    };

    // 4a. Validate directly created / modified / deleted / added / removed roles (`S-400.10`)
    for (const roleImpact of input.directRoles ?? []) {
      if (roleImpact.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
        failCeiling('system:owner cannot be granted or modified via IAM', WILDCARD_PERMISSION, 'organization');
      }

      const setsToCheck: Array<{ label: string; perms: readonly string[] }> = [];
      if (roleImpact.oldPermissions !== undefined) {
        setsToCheck.push({ label: 'old_role_permissions', perms: roleImpact.oldPermissions });
      }
      if (roleImpact.newPermissions !== undefined) {
        setsToCheck.push({ label: 'proposed_role_permissions', perms: roleImpact.newPermissions });
      }

      if (roleImpact.scope === 'organization') {
        const callerOrg = await getCallerPreForScope(undefined);
        for (const s of setsToCheck) {
          const check = isSubsetOfCeiling(s.perms, callerOrg);
          if (!check.ok) {
            failCeiling(s.label, check.offendingPermission, 'organization');
          }
        }
      } else {
        // Project-scoped role: determine all affected projects!
        // When explicit `projectIds` are supplied (e.g., member assignment/removal on a single
        // project), evaluate ONLY those projects; when omitted (mutating the role definition
        // itself), expand to every project where the role is bound or applies as default (`S-400.10b`).
        const explicitProjectIds = roleImpact.projectIds ?? [];
        const targetProjects = new Set<string>(explicitProjectIds);
        if (explicitProjectIds.length === 0) {
          if (roleImpact.roleId && input.roleBindings) {
            const existingBindings = await input.roleBindings.listBindingsByTenant(tenantId, {
              scopeType: 'project',
              roleId: roleImpact.roleId,
              tx,
            });
            for (const b of existingBindings) {
              targetProjects.add(b.projectId);
            }
          }
          if (roleImpact.roleId && input.projectMemberships) {
            const settings = await input.projectMemberships.getTenantSettings(tenantId, tx);
            if (settings.defaultProjectRoleId === roleImpact.roleId) {
              const projects = await input.projectMemberships.listProjectsAccess(tenantId, { tx });
              for (const p of projects) {
                if (p.visibility === 'organization') {
                  targetProjects.add(p.projectId);
                }
              }
            }
          }
          if (roleImpact.roleId && input.idpGroupMappings) {
            const mappings = await input.idpGroupMappings.listMappings(tenantId, {
              enabledOnly: true,
              tx,
            });
            for (const m of mappings) {
              if (
                m.enabled &&
                m.roleId === roleImpact.roleId &&
                m.scopeType === 'project' &&
                m.projectId &&
                m.projectId !== '_org'
              ) {
                targetProjects.add(m.projectId);
              }
            }
          }
        }

        if (targetProjects.size > 0) {
          // Validate against EVERY project where the role is bound (`S-400.10b`)!
          for (const projectId of targetProjects) {
            const callerProj = await getCallerPreForScope(projectId);
            for (const s of setsToCheck) {
              const check = isSubsetOfCeiling(s.perms, callerProj);
              if (!check.ok) {
                failCeiling(s.label, check.offendingPermission, `project:${projectId}`);
              }
            }
          }
        } else if (authoritativeScope.projectId) {
          const callerProj = await getCallerPreForScope(authoritativeScope.projectId);
          for (const s of setsToCheck) {
            const check = isSubsetOfCeiling(s.perms, callerProj);
            if (!check.ok) {
              failCeiling(
                s.label,
                check.offendingPermission,
                `project:${authoritativeScope.projectId}`,
              );
            }
          }
        } else {
          // Unbound tenant-wide custom project role (`S-400.10a`):
          // Must be within caller's ceiling across every registered project in the tenant
          // (or a baseline organization project when zero projects are registered yet).
          const registeredProjects = input.projectMemberships
            ? await input.projectMemberships.listProjectsAccess(tenantId, { tx })
            : [];
          if (registeredProjects.length > 0) {
            for (const proj of registeredProjects) {
              const callerProj = await getCallerPreForScope(proj.projectId);
              for (const s of setsToCheck) {
                const check = isSubsetOfCeiling(s.perms, callerProj);
                if (!check.ok) {
                  failCeiling(
                    `unbound_${s.label}`,
                    check.offendingPermission,
                    `project:${proj.projectId}`,
                  );
                }
              }
            }
          } else {
            const callerBaselineProj = await getCallerPreForScope('_unbound_role_baseline');
            const callerOrg = await getCallerPreForScope(undefined);
            const combinedBaseline = callerOrg.includes(WILDCARD_PERMISSION)
              ? [WILDCARD_PERMISSION]
              : [...new Set([...callerOrg, ...callerBaselineProj])];
            for (const s of setsToCheck) {
              const check = isSubsetOfCeiling(s.perms, combinedBaseline);
              if (!check.ok) {
                failCeiling(`unbound_${s.label}`, check.offendingPermission, 'tenant-unbound-role');
              }
            }
          }
        }
      }
    }

    // 4b. Validate proposed explicit grants (invites, IdP mappings, AutomationGrants `S-400.11c`)
    const checkScopedPermissionSet = async (
      grant: ScopedPermissionSet,
      reason: string,
    ): Promise<void> => {
      const callerScopePerms = await getCallerPreForScope(grant.projectId);
      const scopeLabel = grant.projectId ? `project:${grant.projectId}` : 'organization';
      const requiredPerms = new Set<string>(grant.permissions);
      for (const pluginId of grant.allowedPluginIds ?? []) {
        requiredPerms.add(pluginAccessPermissionId(pluginId));
      }
      const check = isSubsetOfCeiling(requiredPerms, callerScopePerms);
      if (!check.ok) {
        failCeiling(reason, check.offendingPermission, scopeLabel);
      }
    };

    for (const proposed of input.proposedScopedPermissionSets ?? []) {
      await checkScopedPermissionSet(proposed, 'proposed_grant_permissions');
    }
    if (input.existingAutomationGrant) {
      await checkScopedPermissionSet(
        input.existingAutomationGrant,
        'existing_automation_grant_permissions',
      );
    }
    for (const removed of input.removedScopedPermissionSets ?? []) {
      await checkScopedPermissionSet(removed, 'removed_grant_permissions');
    }

    // 4c. Validate any pre-computed subject diffs
    for (const diff of input.preComputedDiffs ?? []) {
      const callerScopePerms = await getCallerPreForScope(diff.projectId);
      const scopeLabel = diff.projectId ? `project:${diff.projectId}` : 'organization';
      const added = computeSetDifference(diff.postPermissions, diff.prePermissions, universe);
      const removed = computeSetDifference(diff.prePermissions, diff.postPermissions, universe);
      const addCheck = isSubsetOfCeiling(added, callerScopePerms);
      if (!addCheck.ok) {
        failCeiling('effectiveAdded', addCheck.offendingPermission, scopeLabel);
      }
      const remCheck = isSubsetOfCeiling(removed, callerScopePerms);
      if (!remCheck.ok) {
        failCeiling('effectiveRemoved', remCheck.offendingPermission, scopeLabel);
      }
    }

    // 4d. Snapshot pre-mutation effective permissions for all affected users & scopes
    const scopesToEvaluate: ReadonlyArray<{ readonly projectId?: string }> =
      input.affectedScopes && input.affectedScopes.length > 0
        ? input.affectedScopes
        : [authoritativeScope];

    const subjectIds = new Set<string>(input.affectedUserIds ?? []);
    if (input.targetUser?.userId) {
      subjectIds.add(input.targetUser.userId);
    }

    const preSnapshots = new Map<string, readonly string[]>();
    for (const userId of subjectIds) {
      for (const sc of scopesToEvaluate) {
        const snapKey = `${userId}::${sc.projectId ?? '_org'}`;
        const pre = await input.pdp.enumerateScopedPermissionsInTx(
          {
            kind: 'human',
            userId,
            tenantId,
            assurance: 'human-session',
          },
          sc.projectId !== undefined ? { projectId: sc.projectId } : undefined,
          tx,
        );
        preSnapshots.set(snapKey, pre.permissions);
      }
    }

    if (!input.mutate) {
      return undefined as TResult;
    }

    if (!tx) {
      throw new Error('assertIamImpactAllowed: mutate callback requires `docs` IDocumentDatabase');
    }

    const result = await input.mutate(tx);

    // 4e. Compute post-mutation effective permissions and enforce `effectiveAdded` & `effectiveRemoved` (`S-400.9`, `S-400.11`)
    for (const userId of subjectIds) {
      for (const sc of scopesToEvaluate) {
        const snapKey = `${userId}::${sc.projectId ?? '_org'}`;
        const prePerms = preSnapshots.get(snapKey) ?? [];
        const post = await input.pdp.enumerateScopedPermissionsInTx(
          {
            kind: 'human',
            userId,
            tenantId,
            assurance: 'human-session',
          },
          sc.projectId !== undefined ? { projectId: sc.projectId } : undefined,
          tx,
        );
        const callerScopePerms = await getCallerPreForScope(sc.projectId);
        const scopeLabel = sc.projectId ? `project:${sc.projectId}` : 'organization';

        const effectiveAdded = computeSetDifference(post.permissions, prePerms, universe);
        const effectiveRemoved = computeSetDifference(prePerms, post.permissions, universe);

        const addCheck = isSubsetOfCeiling(effectiveAdded, callerScopePerms);
        if (!addCheck.ok) {
          failCeiling('effectiveAdded', addCheck.offendingPermission, scopeLabel);
        }
        const remCheck = isSubsetOfCeiling(effectiveRemoved, callerScopePerms);
        if (!remCheck.ok) {
          failCeiling('effectiveRemoved', remCheck.offendingPermission, scopeLabel);
        }
      }
    }

    // 4f. Optimistic compare-and-set `policyRevision` commit (`S-400.12`)
    if (input.policyRevisions) {
      const currentAfterMutate = await input.policyRevisions.getRevision(tenantId, tx);
      if (currentAfterMutate === preRevision) {
        committedRevisionToPublish = await input.policyRevisions.bumpRevision(tenantId, {
          tx,
          expectedRevision: preRevision,
          deferPublish: true,
        });
      } else {
        committedRevisionToPublish = currentAfterMutate;
      }
    }

    return result;
  };

  try {
    let output: TResult;
    if (input.mutate && input.docs) {
      const ensureSchemas: Array<() => Promise<void>> = [];
      if (input.users) {
        ensureSchemas.push(() => input.users!.ensureSchema());
      }
      if (input.roles) {
        ensureSchemas.push(() => input.roles!.ensureSchema());
      }
      if (input.roleBindings) {
        ensureSchemas.push(() => input.roleBindings!.ensureSchema());
      }
      if (input.projectMemberships) {
        ensureSchemas.push(() => input.projectMemberships!.ensureSchema());
      }
      if (input.idpGroupMappings) {
        ensureSchemas.push(() => input.idpGroupMappings!.ensureSchema());
      }
      if (input.policyRevisions) {
        ensureSchemas.push(() => input.policyRevisions!.ensureSchema());
      }
      if (input.pluginCatalog) {
        ensureSchemas.push(() => input.pluginCatalog!.ensureSchema());
      }
      if (input.audit) {
        ensureSchemas.push(() => input.audit!.ensureSchema());
      }
      output = await runInDocumentTransaction(input.docs, ensureSchemas, (tx) =>
        evaluateAndMutate(tx),
      );
    } else {
      output = await evaluateAndMutate(undefined);
    }

    if (committedRevisionToPublish !== undefined && input.policyRevisions) {
      await input.policyRevisions.publishRevisionUpdate(tenantId, committedRevisionToPublish);
    }
    input.pdp.clearCaches();
    return output;
  } catch (error) {
    // Persist denial audit event OUTSIDE the rolled-back transaction so security evidence is retained!
    if (pendingAuditDenial && input.audit) {
      await input.audit.append({
        tenantId,
        action: pendingAuditDenial.action,
        actorId,
        actorType,
        ...(input.targetUser?.userId !== undefined ? { targetId: input.targetUser.userId } : {}),
        outcome: 'deny',
        code: pendingAuditDenial.code,
        details: pendingAuditDenial.details,
      });
    }
    throw error;
  }
}

/**
 * Optional host-level installation operator flag attached on multi-tenant
 * installations (ADR-0076 §8). Intentionally outside tenant `PERMISSIONS`
 * and never conferred by `system:owner` wildcard `'*'`.
 */
export type InstallationOperatorCandidate = AuthenticatedPrincipal & {
  readonly isInstallationOperator?: boolean;
};

export interface InstallationOperatorOptions {
  readonly multiTenant: boolean;
  readonly installationOperatorIds?: readonly string[];
  /**
   * Authoritative bootstrap tenant ID for single-tenant installations.
   * When set on a single-tenant host, a tenant `isOwner` from any other
   * tenant MUST NOT gain installation-operator authority unless explicitly
   * listed in `installationOperatorIds` or flagged `isInstallationOperator`.
   */
  readonly bootstrapTenantId?: string;
}

export type StorageCleanupPdpInput =
  | { readonly permissions: readonly string[] }
  | { readonly effectivePermissions: readonly string[] };

export interface StorageCleanupAccessDecision {
  readonly canViewBreakdown: boolean;
  readonly canDeletePrefixes: boolean;
}

/**
 * Verify human operator assurance (`browser-operator` / `owner-reauthenticated`,
 * or interactive `cli-session`). Always denies machine credentials (`kbl_pat_*`,
 * `kbl_app_*`, `kbl_host_*`, `automation`, and `machine`).
 */
export function hasHumanAssurance(principal: AuthenticatedPrincipal): boolean {
  switch (principal.kind) {
    case 'pat':
    case 'platform-app':
    case 'host-runner':
    case 'automation':
    case 'machine':
      return false;

    case 'local': {
      const level = principal.assurance ?? 'owner-reauthenticated';
      return level === 'browser-operator' || level === 'owner-reauthenticated';
    }

    case 'proxy-session':
      return (
        principal.assurance === 'browser-operator' ||
        principal.assurance === 'owner-reauthenticated'
      );

    case 'human':
      if (principal.source === 'cli-session') {
        return principal.assurance !== 'none';
      }
      return (
        principal.assurance === 'browser-operator' ||
        principal.assurance === 'owner-reauthenticated'
      );
  }
}

function isListedInInstallationOperatorIds(
  userId: string,
  installationOperatorIds?: readonly string[],
): boolean {
  const normalized = userId.trim();
  if (!normalized || !installationOperatorIds || installationOperatorIds.length === 0) {
    return false;
  }
  return installationOperatorIds.some((id) => id.trim() === normalized);
}

/**
 * Independent host-level installation operator check evaluated BEFORE tenant
 * wildcard `'*'` matching (ADR-0076 §8).
 *
 * - Always denies non-human/machine principals (`pat`, `platform-app`,
 *   `host-runner`, `automation`, `machine`) and callers lacking human assurance.
 * - On `local` mode or single-tenant hosts (`multiTenant === false`): allows
 *   human local/owner operators (as well as explicitly flagged/listed operators).
 * - On `multiTenant === true` hosts: allows ONLY human operators explicitly
 *   flagged `isInstallationOperator === true` OR listed in
 *   `installationOperatorIds`; tenant `system:owner` (`'*'`) and `org-admin`
 *   are denied.
 */
export function isInstallationOperator(
  principal: InstallationOperatorCandidate,
  opts: InstallationOperatorOptions,
): boolean {
  if (!hasHumanAssurance(principal)) {
    return false;
  }

  if (principal.kind === 'local') {
    if (opts.multiTenant) {
      return false;
    }
    if (
      opts.bootstrapTenantId !== undefined &&
      principal.tenantId !== undefined &&
      principal.tenantId !== opts.bootstrapTenantId
    ) {
      return false;
    }
    return true;
  }

  if (principal.kind !== 'human' && principal.kind !== 'proxy-session') {
    return false;
  }

  const explicitlyAuthorized =
    principal.isInstallationOperator === true ||
    isListedInInstallationOperatorIds(principal.userId, opts.installationOperatorIds);

  if (opts.multiTenant) {
    return explicitlyAuthorized;
  }

  if (
    opts.bootstrapTenantId !== undefined &&
    principal.tenantId !== opts.bootstrapTenantId
  ) {
    return explicitlyAuthorized;
  }

  if (principal.kind === 'human' && principal.isOwner === true) {
    return true;
  }

  return explicitlyAuthorized;
}

/**
 * Enforce independent host-level installation operator authority before any
 * tenant wildcard `'*'` matching (ADR-0076 §8). Throws `403 KB_AUTH_FORBIDDEN`
 * when denied.
 */
export function requireInstallationOperator(
  principal: InstallationOperatorCandidate,
  opts: InstallationOperatorOptions,
): void {
  if (!isInstallationOperator(principal, opts)) {
    throw new GatewayAuthError(
      'KB_AUTH_FORBIDDEN',
      `Operation requires host-level installation operator authority (multiTenant=${String(opts.multiTenant)}, principalKind="${principal.kind}").`,
      {
        details: {
          principalKind: principal.kind,
          reason: opts.multiTenant
            ? 'installation_operator_required'
            : 'human_local_or_owner_operator_required',
        },
      },
    );
  }
}

/**
 * Evaluate project Storage Cleanup access strictly from effective PDP
 * permissions on `:projectId` (ADR-0076 Rev 10 §8), never from role slugs alone.
 *
 * - `canViewBreakdown`: effective `projects:read` OR `quotas:read` (`quotas:write` alone -> `false`)
 * - `canDeletePrefixes`: effective `projects:write` (`quotas:write` alone or `viewer` -> `false`;
 *   `developer` and `org-member` inheriting default `developer` on an org-visible project -> `true`)
 */
export function evaluateStorageCleanupAccess(
  pdpResult: StorageCleanupPdpInput,
): StorageCleanupAccessDecision {
  const effectivePermissions =
    'effectivePermissions' in pdpResult
      ? pdpResult.effectivePermissions
      : pdpResult.permissions;

  return {
    canViewBreakdown:
      permissionSetAllows(effectivePermissions, PERMISSIONS.PROJECTS_READ) ||
      permissionSetAllows(effectivePermissions, PERMISSIONS.QUOTAS_READ),
    canDeletePrefixes: permissionSetAllows(effectivePermissions, PERMISSIONS.PROJECTS_WRITE),
  };
}
