/**
 * @module @kb-labs/gateway-auth/policy-pdp
 *
 * Unified Project-Scoped Policy Decision Point (`createPolicyPDP`, ADR-0063 §4).
 *
 * Implements:
 * - Legacy `check` & `enumeratePermissions` (`IPolicyDecisionPoint`)
 * - Rich `authorize` & `enumerateScopedPermissions` across `organization`, `project`,
 *   plugin Tier-1 (`plugin:<id>:access`) and Tier-2 (`plugin:<id>:<cap>`) scopes
 * - `evaluateWorkflowStepAuthority` preserving originating `InitiatingPrincipalRef`
 *   credential constraints and verifying live credential validity (`S-402.7`, `S-403.7`)
 * - Exact `ADR-0063` §4.2 resolution algorithm (`explicit` empty manual exclusion
 *   overriding both `defaultProjectRoleId` and active/re-synced `idp-sync` bindings `S-401.7`)
 * - Distinct enumeration vs decision caches with live authoritative `policyRevision`
 *   reads (`S-399.15`) and `now < authorityValidUntil` claim-age enforcement (`S-399.14`, `S-401.8`)
 */

import { createHash } from 'node:crypto';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  permissionSetAllows,
  pluginAccessPermissionId,
  resolvePluginPermissionId,
  type AuthenticatedPrincipal,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type HumanAssurance,
  type IPolicyDecisionPoint,
  type Identity,
  type InitiatingPrincipalRef,
  type PolicyContext,
  type PolicyDecision,
  type Resource,
} from '@kb-labs/core-contracts';
import type { IDocumentTransaction } from '@kb-labs/core-platform/adapters';
import type { ApiTokensStore } from './api-tokens-store.js';
import type { AuthProviderInstancesStore } from './auth-provider-instances-store.js';
import type { AutomationGrantsStore } from './automation-grants-store.js';
import type { IdpGroupMappingsStore } from './idp-group-mappings-store.js';
import type { MembershipsStore } from './memberships-store.js';
import type { PlatformAppsStore } from './platform-apps-store.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import type { ProjectMembershipsStore } from './project-memberships-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import {
  ORG_ONLY_PLATFORM_PERMISSIONS,
  type RbacPluginCatalogStore,
} from './rbac-plugin-catalog-store.js';
import {
  ORG_SCOPE_PROJECT_ID,
  type RoleBindingRecord,
  type RoleBindingsStore,
} from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RoleRecord, type RolesStore } from './roles-store.js';
import type { SessionsStore } from './sessions-store.js';
import type { UserIdentitiesStore } from './user-identities-store.js';
import type { User, UsersStore } from './users-store.js';

const MACHINE_DEFAULT_PERMISSIONS: readonly string[] = Object.freeze([
  PERMISSIONS.MACHINE_REGISTER,
]);

const IAM_BROWSER_OPERATOR_ACTIONS: ReadonlySet<string> = new Set<string>([
  PERMISSIONS.IAM_ROLES_MANAGE,
  PERMISSIONS.IAM_USERS_MANAGE,
  PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE,
  PERMISSIONS.PROJECT_MEMBERS_MANAGE,
  PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
  PERMISSIONS.PLATFORM_UPDATES_MANAGE,
]);

export interface AssuranceEvaluationOptions {
  /** Reject `recovery-session` tokens on `operatorOnly` interactive agent/workflow prompts (`S-400.6`). */
  readonly excludeRecoverySession?: boolean;
}

/**
 * Evaluate whether `principal` satisfies `minimumAssurance` under the
 * ADR-0063 §3.1 Normative Assurance Matrix (`S-400.4`, `S-103`, `S-209`).
 */
export function doesPrincipalSatisfyAssurance(
  principal: AuthenticatedPrincipal,
  minimumAssurance: HumanAssurance,
  options: AssuranceEvaluationOptions = {},
): boolean {
  if (minimumAssurance === 'none') {
    return true;
  }

  switch (principal.kind) {
    case 'pat':
    case 'platform-app':
    case 'host-runner':
    case 'automation':
    case 'machine':
      return false;

    case 'local': {
      const level = principal.assurance ?? 'owner-reauthenticated';
      return compareAssuranceRank(level, minimumAssurance) >= 0;
    }

    case 'proxy-session': {
      // Ambient proxy header identity (`none` / `human-session`) is permitted for
      // ordinary operations ONLY; credential, IAM, and Owner mutations require explicit
      // step-up reauthentication (`browser-operator` or `owner-reauthenticated`, `S-400.4e`).
      if (
        principal.assurance !== 'browser-operator' &&
        principal.assurance !== 'owner-reauthenticated'
      ) {
        return false;
      }
      return compareAssuranceRank(principal.assurance, minimumAssurance) >= 0;
    }

    case 'human': {
      if (principal.source === 'recovery-session') {
        if (options.excludeRecoverySession) {
          return false;
        }
        return (
          principal.assurance === 'owner-reauthenticated' &&
          (minimumAssurance !== 'owner-reauthenticated' || principal.isOwner !== false)
        );
      }

      if (principal.source === 'cli-session') {
        if (minimumAssurance === 'human-session') {
          return compareAssuranceRank(principal.assurance, 'human-session') >= 0;
        }
        if (minimumAssurance === 'owner-reauthenticated') {
          // Owner CLI step-up token (`S-209`, `S-400.4f`, `S-400.17`).
          return (
            principal.assurance === 'owner-reauthenticated' && principal.isOwner === true
          );
        }
        // Browser-only IAM & operatorOnly approvals deny `cli-session` (`S-400.4f`).
        return false;
      }

      // Browser session (or default human session).
      if (minimumAssurance === 'owner-reauthenticated') {
        return (
          principal.assurance === 'owner-reauthenticated' && principal.isOwner !== false
        );
      }
      return compareAssuranceRank(principal.assurance, minimumAssurance) >= 0;
    }
  }
}

function compareAssuranceRank(a: HumanAssurance, b: HumanAssurance): number {
  const rank: Readonly<Record<HumanAssurance, number>> = {
    none: 0,
    'human-session': 1,
    'browser-operator': 2,
    'owner-reauthenticated': 3,
  };
  return rank[a] - rank[b];
}

export function expandWildcardPermissions(
  permissions: readonly string[],
  universe: readonly string[],
): string[] {
  if (!permissions.includes(WILDCARD_PERMISSION)) {
    return [...new Set(permissions)];
  }
  const set = new Set<string>(universe);
  for (const p of permissions) {
    if (p !== WILDCARD_PERMISSION) {
      set.add(p);
    }
  }
  return [...set];
}

export function intersectPermissionSets(
  left: readonly string[],
  right: readonly string[],
  universe: readonly string[],
): string[] {
  const leftHasWildcard = left.includes(WILDCARD_PERMISSION);
  const rightHasWildcard = right.includes(WILDCARD_PERMISSION);
  if (leftHasWildcard && rightHasWildcard) {
    return [WILDCARD_PERMISSION];
  }
  const expandedLeft = leftHasWildcard ? expandWildcardPermissions(left, universe) : left;
  const expandedRight = rightHasWildcard ? new Set(expandWildcardPermissions(right, universe)) : new Set(right);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const perm of expandedLeft) {
    if (perm !== WILDCARD_PERMISSION && expandedRight.has(perm) && !seen.has(perm)) {
      seen.add(perm);
      out.push(perm);
    }
  }
  return out;
}

export interface WorkflowStepAuthorityOptions {
  readonly projectId?: string;
  readonly pluginId?: string;
  readonly requiredPermissions?: readonly string[];
  readonly workflowRestriction?: readonly string[];
  readonly parentExecutionAuthority?: readonly string[];
  readonly isCredentialActive?: (ref: InitiatingPrincipalRef) => Promise<boolean>;
}

export interface WorkflowStepAuthorityResult {
  readonly allow: boolean;
  readonly code?: 'KB_AUTH_FORBIDDEN' | 'KB_AUTH_PROJECT_SCOPE_REQUIRED';
  readonly reason: string;
  readonly effectivePermissions: string[];
  readonly policyRevision: number;
  readonly authorityValidUntil?: number;
}

export interface ScopedPermissionsResult {
  permissions: string[];
  policyRevision: number;
  authorityValidUntil?: number;
}

export interface UnifiedPolicyDecisionPoint extends IPolicyDecisionPoint {
  authorize(request: AuthorizationRequest): Promise<AuthorizationDecision>;
  enumerateScopedPermissions(
    principal: AuthenticatedPrincipal,
    scope?: { projectId?: string },
  ): Promise<ScopedPermissionsResult>;
  /** Uncached transactional evaluation for pre/post IAM ceiling diffing. */
  enumerateScopedPermissionsInTx(
    principal: AuthenticatedPrincipal,
    scope: { projectId?: string } | undefined,
    tx?: IDocumentTransaction,
  ): Promise<ScopedPermissionsResult>;
  evaluateWorkflowStepAuthority(
    initiatingRef: InitiatingPrincipalRef,
    options?: WorkflowStepAuthorityOptions,
  ): Promise<WorkflowStepAuthorityResult>;
  clearCaches(): void;
}

export interface PolicyPDPOptions {
  readonly users: UsersStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly projectMemberships: ProjectMembershipsStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly idpGroupMappings?: IdpGroupMappingsStore;
  readonly authProviderInstances?: AuthProviderInstancesStore;
  readonly pluginCatalog?: RbacPluginCatalogStore;
  readonly automationGrants?: AutomationGrantsStore;
  readonly userIdentities?: UserIdentitiesStore;
  readonly apiTokens?: ApiTokensStore;
  readonly sessions?: SessionsStore;
  readonly platformApps?: PlatformAppsStore;
  readonly legacyMemberships?: MembershipsStore;
  readonly localMode?: boolean;
  readonly now?: () => number;
}

interface EnumerationCacheEntry {
  readonly permissions: readonly string[];
  readonly policyRevision: number;
  readonly catalogRevision: number;
  readonly authorityValidUntil?: number;
}

interface DecisionCacheEntry {
  readonly decision: AuthorizationDecision;
  readonly policyRevision: number;
  readonly catalogRevision: number;
  readonly authorityValidUntil?: number;
}

function getPrincipalIdentifiers(principal: AuthenticatedPrincipal): {
  principalId: string;
  credentialId: string;
  constraintFingerprint: string;
  humanAssurance: HumanAssurance;
} {
  let principalId: string;
  let credentialId = '';
  let constraintPayload: unknown = null;
  let humanAssurance: HumanAssurance = 'none';

  switch (principal.kind) {
    case 'human':
      principalId = principal.userId;
      credentialId = principal.sessionFamilyId ?? principal.tokenId ?? '';
      constraintPayload = { source: principal.source ?? null, isOwner: principal.isOwner ?? null };
      humanAssurance = principal.assurance;
      break;
    case 'pat':
      principalId = principal.ownerUserId;
      credentialId = principal.tokenId;
      constraintPayload = {
        projects:
          principal.allowedProjectIds === null
            ? null
            : [...principal.allowedProjectIds].sort(),
        perms:
          principal.allowedPermissions === null
            ? null
            : [...principal.allowedPermissions].sort(),
      };
      humanAssurance = 'none';
      break;
    case 'proxy-session':
      principalId = principal.userId;
      credentialId = principal.sessionId ?? principal.providerNamespaceId;
      constraintPayload = { ns: principal.providerNamespaceId };
      humanAssurance = principal.assurance;
      break;
    case 'platform-app':
      principalId = principal.appId;
      credentialId = principal.tokenId ?? principal.appId;
      constraintPayload = {
        projectId: principal.projectId ?? null,
        perms: principal.allowedPermissions ? [...principal.allowedPermissions].sort() : null,
      };
      break;
    case 'host-runner':
      principalId = principal.hostId;
      credentialId = principal.clientId ?? principal.hostId;
      constraintPayload = { projectId: principal.projectId ?? null };
      break;
    case 'automation':
      principalId = principal.automationId;
      credentialId = principal.grantId ?? `${principal.projectId}:${principal.automationId}:${principal.trigger}`;
      constraintPayload = {
        projectId: principal.projectId,
        trigger: principal.trigger,
        plugins: principal.allowedPluginIds ? [...principal.allowedPluginIds].sort() : null,
        perms: principal.allowedPermissions ? [...principal.allowedPermissions].sort() : null,
      };
      break;
    case 'machine':
      principalId = principal.machineId;
      credentialId = principal.tokenId ?? principal.machineId;
      constraintPayload = {
        projectId: principal.projectId ?? null,
        perms: principal.allowedPermissions ? [...principal.allowedPermissions].sort() : null,
      };
      break;
    case 'local':
      principalId = principal.principalId;
      credentialId = principal.userId ?? principal.principalId;
      constraintPayload = {
        projectId: principal.projectId ?? null,
        simulated: principal.simulatedPermissions
          ? [...principal.simulatedPermissions].sort()
          : null,
      };
      humanAssurance = principal.assurance ?? 'owner-reauthenticated';
      break;
  }

  const constraintFingerprint = createHash('sha256')
    .update(JSON.stringify(constraintPayload))
    .digest('hex')
    .slice(0, 16);

  return { principalId, credentialId, constraintFingerprint, humanAssurance };
}

function buildEnumerationCacheKey(
  principal: AuthenticatedPrincipal,
  projectId: string | undefined,
  policyRevision: number,
  catalogRevision: number,
): string {
  const ids = getPrincipalIdentifiers(principal);
  return [
    principal.tenantId,
    principal.kind,
    ids.principalId,
    ids.credentialId,
    projectId ?? ORG_SCOPE_PROJECT_ID,
    ids.constraintFingerprint,
    String(policyRevision),
    String(catalogRevision),
  ].join('|');
}

function buildDecisionCacheKey(
  request: AuthorizationRequest,
  policyRevision: number,
  catalogRevision: number,
): string {
  const base = buildEnumerationCacheKey(
    request.principal,
    request.resource?.projectId,
    policyRevision,
    catalogRevision,
  );
  const ids = getPrincipalIdentifiers(request.principal);
  return [
    base,
    request.action,
    request.resource?.type ?? '',
    request.resource?.scope ?? '',
    request.resource?.pluginId ?? '',
    request.resource?.surfaceId ?? '',
    request.resource?.executionId ?? '',
    request.resource?.targetUserId ?? '',
    request.minimumAssurance ?? 'none',
    ids.humanAssurance,
    String(catalogRevision),
  ].join('|');
}

/**
 * Return `true` when `tenantId` already has canonical ADR-0063 RBAC state
 * initialized (an appointed Owner or any row in `role_bindings`), meaning the
 * pre-ADR-0063 `legacyMemberships` fallback must stay disabled (`R2-H1`).
 */
export async function tenantHasCanonicalRbac(
  tenantId: string,
  deps: {
    readonly users: UsersStore;
    readonly roleBindings: RoleBindingsStore;
    readonly tx?: IDocumentTransaction;
  },
): Promise<boolean> {
  if (await deps.users.findOwnerByTenant(tenantId, deps.tx)) {
    return true;
  }
  const tenantBindings = await deps.roleBindings.listBindingsByTenant(tenantId, {
    tx: deps.tx,
  });
  return tenantBindings.length > 0;
}

export function createPolicyPDP(opts: PolicyPDPOptions): UnifiedPolicyDecisionPoint {
  if (opts.idpGroupMappings && (!opts.authProviderInstances || !opts.userIdentities)) {
    throw new Error(
      'policy-pdp: authProviderInstances and userIdentities are required whenever idpGroupMappings is configured',
    );
  }
  const now = opts.now ?? Date.now;
  const enumerationCache = new Map<string, EnumerationCacheEntry>();
  const decisionCache = new Map<string, DecisionCacheEntry>();

  const getCatalogSnapshot = async (
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<{
    catalogRevision: number;
    allPermissionIds: readonly string[];
    projectScopedPermissionIds: readonly string[];
  }> => {
    if (opts.pluginCatalog) {
      const cat = await opts.pluginCatalog.getCatalog(tenantId, tx);
      return {
        catalogRevision: cat.catalogRevision,
        allPermissionIds: cat.allPermissionIds,
        projectScopedPermissionIds: cat.projectScopedPermissionIds,
      };
    }
    const all = Object.values(PERMISSIONS);
    const proj = all.filter((p) => !ORG_ONLY_PLATFORM_PERMISSIONS.has(p));
    return {
      catalogRevision: 0,
      allPermissionIds: all,
      projectScopedPermissionIds: proj,
    };
  };

  const resolveHumanUserAuthority = async (
    userId: string,
    tenantId: string,
    projectId: string | undefined,
    ts: number,
    tx?: IDocumentTransaction,
  ): Promise<{ permissions: string[]; authorityValidUntil?: number }> => {
    if (!userId || userId === '_system') {
      // ADR-0063 §4.5: `_system` is strictly a storage namespace coordinate and never confers `*`.
      return { permissions: [] };
    }

    const user: User | null = await opts.users.getById(userId, tx);
    if (!user || user.tenantId !== tenantId || user.status !== 'active') {
      return { permissions: [] };
    }

    const allRoles = await opts.roles.listRoles(tenantId, { tx });
    const roleMap = new Map<string, RoleRecord>(allRoles.map((r) => [r.roleId, r]));
    const bindings = await opts.roleBindings.listBindingsForUser(tenantId, userId, {
      includeLegacyFallback: false,
      tx,
    });

    const mappingsList = opts.idpGroupMappings
      ? await opts.idpGroupMappings.listMappings(tenantId, { tx })
      : [];
    const mappingsById = new Map(mappingsList.map((m) => [m.mappingId, m]));

    const instancesList =
      opts.idpGroupMappings && opts.authProviderInstances
        ? await opts.authProviderInstances.listByTenant(tenantId, tx)
        : [];
    const instancesByNs = new Map(instancesList.map((i) => [i.providerNamespaceId, i]));

    const identitiesList = opts.userIdentities
      ? await opts.userIdentities.listByUser(tenantId, userId, tx)
      : [];
    const identitiesByNs = new Map(identitiesList.map((i) => [i.providerNamespaceId, i]));

    let earliestDeadline: number | undefined;
    const recordDeadline = (deadline: number): void => {
      if (earliestDeadline === undefined || deadline < earliestDeadline) {
        earliestDeadline = deadline;
      }
    };

    const isIdpBindingValid = async (
      binding: RoleBindingRecord,
    ): Promise<{ valid: boolean; deadline?: number }> => {
      const mapping = mappingsById.get(binding.originRef);
      if (!mapping || !mapping.enabled) {
        return { valid: false };
      }
      const providerInstance = instancesByNs.get(mapping.providerNamespaceId);
      if (
        !providerInstance ||
        providerInstance.tenantId !== tenantId ||
        providerInstance.status !== 'active'
      ) {
        return { valid: false };
      }
      if (
        mapping.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER ||
        mapping.roleId !== binding.roleId ||
        mapping.scopeType !== binding.scopeType ||
        mapping.projectId !== binding.projectId
      ) {
        return { valid: false };
      }
      if (!roleMap.has(mapping.roleId)) {
        return { valid: false };
      }
      if (mapping.scopeType === 'project') {
        const projAccess = await opts.projectMemberships.getProjectAccess(
          tenantId,
          mapping.projectId,
          tx,
        );
        if (projAccess?.deleted === true) {
          return { valid: false };
        }
      }

      let lastAuthAt: number | undefined;
      if (opts.userIdentities) {
        const identity = identitiesByNs.get(mapping.providerNamespaceId);
        if (!identity || identity.lastAuthoritativeGroupsAt === undefined) {
          return { valid: false };
        }
        lastAuthAt = identity.lastAuthoritativeGroupsAt;
      } else {
        lastAuthAt = binding.createdAt;
      }

      const deadline = lastAuthAt + mapping.maxGroupClaimAgeMs;
      if (ts >= deadline) {
        return { valid: false };
      }
      return { valid: true, deadline };
    };

    const permissionsOfRoles = (roleIds: Iterable<string>): string[] => {
      const permSet = new Set<string>();
      for (const roleId of roleIds) {
        const role = roleMap.get(roleId);
        if (!role) {
          continue;
        }
        for (const p of role.permissions) {
          if (p === WILDCARD_PERMISSION) {
            return [WILDCARD_PERMISSION];
          }
          permSet.add(p);
        }
      }
      return [...permSet];
    };

    // 1. Evaluate active organization roles
    const activeOrgRoles = new Set<string>();
    if (user.isOwner === true) {
      activeOrgRoles.add(BUILTIN_ROLE_IDS.SYSTEM_OWNER);
    }

    for (const b of bindings) {
      if (b.scopeType !== 'organization') {
        continue;
      }
      if (b.originType === 'manual' || b.originType === 'system') {
        if (roleMap.has(b.roleId)) {
          activeOrgRoles.add(b.roleId);
        }
      } else if (b.originType === 'idp-sync') {
        const check = await isIdpBindingValid(b);
        if (check.valid) {
          activeOrgRoles.add(b.roleId);
          if (check.deadline !== undefined) {
            recordDeadline(check.deadline);
          }
        }
      }
    }

    // Legacy memberships fallback ONLY when the tenant has no canonical RBAC initialized yet (`R2-H1`)
    if (
      activeOrgRoles.size === 0 &&
      bindings.length === 0 &&
      opts.legacyMemberships &&
      !tx &&
      !(await tenantHasCanonicalRbac(tenantId, {
        users: opts.users,
        roleBindings: opts.roleBindings,
        tx,
      }))
    ) {
      const legacy = (await opts.legacyMemberships.listByUser(userId)).find(
        (m) => m.tenantId === tenantId,
      );
      if (legacy) {
        activeOrgRoles.add(
          legacy.groupId === 'tenant-admin'
            ? BUILTIN_ROLE_IDS.ORG_ADMIN
            : BUILTIN_ROLE_IDS.ORG_MEMBER,
        );
      }
    }

    // Root Owner always holds `['*']` across organization and project scopes (Axis B)
    if (user.isOwner === true || activeOrgRoles.has(BUILTIN_ROLE_IDS.SYSTEM_OWNER)) {
      return {
        permissions: [WILDCARD_PERMISSION],
        ...(earliestDeadline !== undefined ? { authorityValidUntil: earliestDeadline } : {}),
      };
    }

    // 2. Organization-scope evaluation
    if (!projectId) {
      return {
        permissions: permissionsOfRoles(activeOrgRoles),
        ...(earliestDeadline !== undefined ? { authorityValidUntil: earliestDeadline } : {}),
      };
    }

    // 3. Project-scope evaluation (`ADR-0063` §4.2 Normative Project Resolution Algorithm)
    const projectAccess = await opts.projectMemberships.getProjectAccess(tenantId, projectId, tx);
    if (projectAccess?.deleted === true) {
      return { permissions: [] };
    }

    const manualProjectRoles: string[] = [];
    const syncedProjectRoles: Array<{ roleId: string; deadline?: number }> = [];

    for (const b of bindings) {
      if (b.scopeType !== 'project' || b.projectId !== projectId) {
        continue;
      }
      if (b.originType === 'manual' || b.originType === 'system') {
        if (roleMap.has(b.roleId)) {
          manualProjectRoles.push(b.roleId);
        }
      } else if (b.originType === 'idp-sync') {
        const check = await isIdpBindingValid(b);
        if (check.valid) {
          syncedProjectRoles.push({ roleId: b.roleId, deadline: check.deadline });
        }
      }
    }

    // Global project administrator (`org-admin`) cannot be excluded at project scope (`ADR-0063` §4.2)
    if (activeOrgRoles.has(BUILTIN_ROLE_IDS.ORG_ADMIN)) {
      for (const s of syncedProjectRoles) {
        if (s.deadline !== undefined) {
          recordDeadline(s.deadline);
        }
      }
      const combinedRoles = [
        ...activeOrgRoles,
        ...manualProjectRoles,
        ...syncedProjectRoles.map((s) => s.roleId),
      ];
      return {
        permissions: permissionsOfRoles(combinedRoles),
        ...(earliestDeadline !== undefined ? { authorityValidUntil: earliestDeadline } : {}),
      };
    }

    const membership = await opts.projectMemberships.getEffectivePolicy(
      tenantId,
      projectId,
      userId,
      tx,
    );

    if (membership.mode === 'explicit') {
      if (manualProjectRoles.length === 0) {
        // Explicit exclusion: ALWAYS zero permissions, overriding org defaults AND IdP sync (`S-401.7`)!
        return { permissions: [] };
      }
      const chosenRoleIds = new Set<string>(manualProjectRoles);
      if (!membership.blockIdpSync) {
        for (const s of syncedProjectRoles) {
          chosenRoleIds.add(s.roleId);
          if (s.deadline !== undefined) {
            recordDeadline(s.deadline);
          }
        }
      }
      return {
        permissions: permissionsOfRoles(chosenRoleIds),
        ...(earliestDeadline !== undefined ? { authorityValidUntil: earliestDeadline } : {}),
      };
    }

    // `membership.mode === 'inherit'`
    const visibility = projectAccess?.visibility ?? 'organization';
    const orgPerms = permissionsOfRoles(activeOrgRoles);
    const isOrgMember =
      activeOrgRoles.has(BUILTIN_ROLE_IDS.ORG_MEMBER) ||
      orgPerms.includes(PERMISSIONS.PROJECTS_READ);

    const inheritedRoles: string[] = [];
    if (visibility === 'organization' && isOrgMember) {
      const tenantSettings = await opts.projectMemberships.getTenantSettings(tenantId, tx);
      if (roleMap.has(tenantSettings.defaultProjectRoleId)) {
        inheritedRoles.push(tenantSettings.defaultProjectRoleId);
      }
    }

    // ADR-0063 §4.2: inherited mode grants strictly inherited org defaults ∪ eligible IdP-synced roles.
    const unionRoles = new Set<string>(inheritedRoles);
    for (const s of syncedProjectRoles) {
      unionRoles.add(s.roleId);
      if (s.deadline !== undefined) {
        recordDeadline(s.deadline);
      }
    }

    return {
      permissions: permissionsOfRoles(unionRoles),
      ...(earliestDeadline !== undefined ? { authorityValidUntil: earliestDeadline } : {}),
    };
  };

  const evaluateScopedUncached = async (
    principal: AuthenticatedPrincipal,
    scope: { projectId?: string } | undefined,
    policyRevision: number,
    catalog: {
      catalogRevision: number;
      allPermissionIds: readonly string[];
      projectScopedPermissionIds: readonly string[];
    },
    ts: number,
    tx?: IDocumentTransaction,
  ): Promise<ScopedPermissionsResult> => {
    const projectId = scope?.projectId;

    switch (principal.kind) {
      case 'local': {
        if (!opts.localMode) {
          return { permissions: [], policyRevision };
        }
        if (principal.simulatedPermissions !== undefined) {
          return {
            permissions: [...principal.simulatedPermissions],
            policyRevision,
          };
        }
        const settings = await opts.projectMemberships.getTenantSettings(principal.tenantId, tx);
        if (settings.localSimulatePermissions !== undefined) {
          return {
            permissions: [...settings.localSimulatePermissions],
            policyRevision,
          };
        }
        return {
          permissions: [WILDCARD_PERMISSION],
          policyRevision,
        };
      }

      case 'human':
      case 'proxy-session': {
        if (
          principal.kind === 'human' &&
          principal.sessionFamilyId &&
          opts.sessions &&
          !tx
        ) {
          // If sessions store has been used to track this session and user was disabled/kicked,
          // note that `resolveHumanUserAuthority` already checks `user.status === 'active'`.
        }
        const resolved = await resolveHumanUserAuthority(
          principal.userId,
          principal.tenantId,
          projectId,
          ts,
          tx,
        );
        return {
          permissions: resolved.permissions,
          policyRevision,
          ...(resolved.authorityValidUntil !== undefined
            ? { authorityValidUntil: resolved.authorityValidUntil }
            : {}),
        };
      }

      case 'pat': {
        if (!opts.apiTokens) {
          return { permissions: [], policyRevision };
        }
        const expectedRealm = opts.localMode ? 'local' : 'secured';
        const stored = await opts.apiTokens.getById(principal.tokenId, tx);
        // Fail closed on missing, revoked, expired, owner/tenant-mismatched, or wrong-realm PAT records.
        if (
          !stored ||
          stored.tenantId !== principal.tenantId ||
          stored.userId !== principal.ownerUserId ||
          (stored.realm ?? 'secured') !== expectedRealm ||
          stored.revokedAt !== undefined ||
          (stored.expiresAt !== undefined && stored.expiresAt <= ts)
        ) {
          return { permissions: [], policyRevision };
        }
        const tokenDeadline: number | undefined = stored.expiresAt;

        if (
          (principal.allowedPermissions !== null && principal.allowedPermissions.length === 0) ||
          (principal.allowedProjectIds !== null && principal.allowedProjectIds.length === 0)
        ) {
          return { permissions: [], policyRevision };
        }

        // Project-constrained PAT receives ZERO org-admin permissions (`ADR-0063` §4.3, `S-401.6`)!
        if (!projectId) {
          if (principal.allowedProjectIds !== null) {
            return { permissions: [], policyRevision };
          }
          const ownerOrg = await resolveHumanUserAuthority(
            principal.ownerUserId,
            principal.tenantId,
            undefined,
            ts,
            tx,
          );
          const authorityValidUntil = minDeadline(ownerOrg.authorityValidUntil, tokenDeadline);
          if (principal.allowedPermissions === null) {
            return {
              permissions: ownerOrg.permissions,
              policyRevision,
              ...(authorityValidUntil !== undefined ? { authorityValidUntil } : {}),
            };
          }
          const universe = buildUniverseWithExplicitPluginPerms(
            catalog.allPermissionIds,
            principal.allowedPermissions,
            false,
          );
          return {
            permissions: intersectPermissionSets(
              principal.allowedPermissions,
              ownerOrg.permissions,
              universe,
            ),
            policyRevision,
            ...(authorityValidUntil !== undefined ? { authorityValidUntil } : {}),
          };
        }

        // Project scope for PAT
        if (
          principal.allowedProjectIds !== null &&
          !principal.allowedProjectIds.includes(projectId)
        ) {
          return { permissions: [], policyRevision };
        }

        const ownerProj = await resolveHumanUserAuthority(
          principal.ownerUserId,
          principal.tenantId,
          projectId,
          ts,
          tx,
        );
        const authorityValidUntil = minDeadline(ownerProj.authorityValidUntil, tokenDeadline);

        if (principal.allowedProjectIds !== null) {
          // Project-constrained PAT: strip all org-only admin permissions even if Owner holds `*` or `org-admin`!
          const projectUniverse = buildUniverseWithExplicitPluginPerms(
            catalog.projectScopedPermissionIds,
            principal.allowedPermissions ?? [],
            true,
          );
          const ownerProjectBounded = ownerProj.permissions.includes(WILDCARD_PERMISSION)
            ? [...projectUniverse]
            : ownerProj.permissions.filter((p) => !ORG_ONLY_PLATFORM_PERMISSIONS.has(p));

          const effective =
            principal.allowedPermissions === null
              ? ownerProjectBounded
              : intersectPermissionSets(
                  principal.allowedPermissions,
                  ownerProjectBounded,
                  projectUniverse,
                );
          return {
            permissions: effective,
            policyRevision,
            ...(authorityValidUntil !== undefined ? { authorityValidUntil } : {}),
          };
        }

        // Unconstrained-project PAT (`allowedProjectIds === null`) evaluated on `projectId`
        if (principal.allowedPermissions === null) {
          return {
            permissions: ownerProj.permissions,
            policyRevision,
            ...(authorityValidUntil !== undefined ? { authorityValidUntil } : {}),
          };
        }

        const universe = buildUniverseWithExplicitPluginPerms(
          catalog.allPermissionIds,
          principal.allowedPermissions,
          false,
        );
        return {
          permissions: intersectPermissionSets(
            principal.allowedPermissions,
            ownerProj.permissions,
            universe,
          ),
          policyRevision,
          ...(authorityValidUntil !== undefined ? { authorityValidUntil } : {}),
        };
      }

      case 'automation': {
        if (!projectId || projectId !== principal.projectId) {
          return { permissions: [], policyRevision };
        }
        const projAccess = await opts.projectMemberships.getProjectAccess(
          principal.tenantId,
          projectId,
          tx,
        );
        if (projAccess?.deleted === true) {
          return { permissions: [], policyRevision };
        }

        let allowedPluginIds: readonly string[] | undefined = principal.allowedPluginIds;
        let allowedPermissions: readonly string[] | undefined = principal.allowedPermissions;

        if (opts.automationGrants) {
          const liveGrant = principal.grantId
            ? await opts.automationGrants.getGrant(principal.tenantId, principal.grantId, tx)
            : await opts.automationGrants.findByAutomation(
                principal.tenantId,
                principal.projectId,
                principal.automationId,
                principal.trigger,
                tx,
              );
          if (!liveGrant || liveGrant.projectId !== principal.projectId) {
            return { permissions: [], policyRevision };
          }
          allowedPluginIds =
            allowedPluginIds !== undefined
              ? liveGrant.allowedPluginIds.filter((id) => allowedPluginIds!.includes(id))
              : liveGrant.allowedPluginIds;
          allowedPermissions =
            allowedPermissions !== undefined
              ? liveGrant.allowedPermissions.filter((p) => allowedPermissions!.includes(p))
              : liveGrant.allowedPermissions;
        }

        if (!allowedPermissions) {
          return { permissions: [], policyRevision };
        }

        const pluginSet = new Set(allowedPluginIds ?? []);
        const filtered = new Set<string>();
        for (const pluginId of pluginSet) {
          filtered.add(pluginAccessPermissionId(pluginId));
        }
        for (const perm of allowedPermissions) {
          if (perm === WILDCARD_PERMISSION || ORG_ONLY_PLATFORM_PERMISSIONS.has(perm)) {
            continue;
          }
          if (perm.startsWith('plugin:')) {
            const rest = perm.slice('plugin:'.length);
            const sep = rest.indexOf(':');
            const targetPlugin = sep > 0 ? rest.slice(0, sep) : '';
            if (allowedPluginIds !== undefined && !pluginSet.has(targetPlugin)) {
              continue;
            }
          }
          filtered.add(perm);
        }
        return { permissions: [...filtered], policyRevision };
      }

      case 'platform-app': {
        if (principal.projectId && projectId && principal.projectId !== projectId) {
          return { permissions: [], policyRevision };
        }
        if (opts.platformApps) {
          const active = await opts.platformApps.findActiveById(
            principal.appId,
            principal.tenantId,
          );
          if (!active) {
            return { permissions: [], policyRevision };
          }
        }
        const perms = (principal.allowedPermissions ?? []).filter(
          (p) => p !== WILDCARD_PERMISSION,
        );
        return { permissions: perms, policyRevision };
      }

      case 'host-runner': {
        if (principal.projectId && projectId && principal.projectId !== projectId) {
          return { permissions: [], policyRevision };
        }
        return { permissions: [], policyRevision };
      }

      case 'machine': {
        if (principal.projectId && projectId && principal.projectId !== projectId) {
          return { permissions: [], policyRevision };
        }
        const perms = (principal.allowedPermissions ?? MACHINE_DEFAULT_PERMISSIONS).filter(
          (p) => p !== WILDCARD_PERMISSION,
        );
        return { permissions: [...perms], policyRevision };
      }
    }
  };

  const observedRevisions = new Map<string, number>();

  const isTenantInitializedInStore = async (
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<boolean> => {
    if (observedRevisions.has(tenantId)) {
      return true;
    }
    if (await opts.roles.hasPersistedRoles(tenantId, tx)) {
      return true;
    }
    if ((await opts.users.listByTenant(tenantId, tx)).length > 0) {
      return true;
    }
    if (
      opts.authProviderInstances &&
      (await opts.authProviderInstances.listByTenant(tenantId, tx)).length > 0
    ) {
      return true;
    }
    return false;
  };

  const readRequiredPolicyRevision = async (
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<number> => {
    if (opts.localMode) {
      return opts.policyRevisions.getRevision(tenantId, tx);
    }
    const rev = await opts.policyRevisions.getAuthoritativeRevision(tenantId, tx);
    if (rev === null) {
      if (await isTenantInitializedInStore(tenantId, tx)) {
        throw new GatewayAuthError(
          'KB_AUTH_CONFIG_SYNC_FAILED',
          `Missing authoritative policy revision for tenant "${tenantId}".`,
        );
      }
      return 0;
    }
    const prev = observedRevisions.get(tenantId);
    if (prev !== undefined && rev < prev) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_SYNC_FAILED',
        `Authoritative policy revision regressed for tenant "${tenantId}" (observed=${prev}, current=${rev}).`,
      );
    }
    if (!tx) {
      observedRevisions.set(tenantId, rev);
    }
    return rev;
  };

  const enumerateScopedPermissions = async (
    principal: AuthenticatedPrincipal,
    scope?: { projectId?: string },
  ): Promise<ScopedPermissionsResult> => {
    const ts = now();
    // Always read authoritative `policyRevision` directly from `PolicyRevisionsStore` (`S-399.15`)!
    const currentRevision = await readRequiredPolicyRevision(principal.tenantId);
    const catalog = await getCatalogSnapshot(principal.tenantId);
    const cacheKey = buildEnumerationCacheKey(
      principal,
      scope?.projectId,
      currentRevision,
      catalog.catalogRevision,
    );

    const canCache =
      (principal.kind !== 'human' || principal.assurance !== 'owner-reauthenticated') &&
      !(principal.kind === 'pat' && Boolean(opts.apiTokens));

    if (canCache) {
      const hit = enumerationCache.get(cacheKey);
      if (
        hit &&
        hit.policyRevision === currentRevision &&
        hit.catalogRevision === catalog.catalogRevision &&
        (hit.authorityValidUntil === undefined || ts < hit.authorityValidUntil)
      ) {
        return {
          permissions: [...hit.permissions],
          policyRevision: hit.policyRevision,
          ...(hit.authorityValidUntil !== undefined
            ? { authorityValidUntil: hit.authorityValidUntil }
            : {}),
        };
      }
    }

    const evaluated = await evaluateScopedUncached(
      principal,
      scope,
      currentRevision,
      catalog,
      ts,
      undefined,
    );

    if (canCache) {
      enumerationCache.set(cacheKey, {
        permissions: Object.freeze([...evaluated.permissions]),
        policyRevision: currentRevision,
        catalogRevision: catalog.catalogRevision,
        ...(evaluated.authorityValidUntil !== undefined
          ? { authorityValidUntil: evaluated.authorityValidUntil }
          : {}),
      });
    }

    return evaluated;
  };

  const enumerateScopedPermissionsInTx = async (
    principal: AuthenticatedPrincipal,
    scope: { projectId?: string } | undefined,
    tx?: IDocumentTransaction,
  ): Promise<ScopedPermissionsResult> => {
    const ts = now();
    const currentRevision = await readRequiredPolicyRevision(principal.tenantId, tx);
    const catalog = await getCatalogSnapshot(principal.tenantId, tx);
    return evaluateScopedUncached(principal, scope, currentRevision, catalog, ts, tx);
  };

  const authorize = async (request: AuthorizationRequest): Promise<AuthorizationDecision> => {
    const { principal, action, resource } = request;
    const ts = now();
    const currentRevision = await readRequiredPolicyRevision(principal.tenantId);

    if (!action || action.trim() === '' || action === WILDCARD_PERMISSION) {
      return {
        allow: false,
        reason: 'invalid_action',
        policyRevision: currentRevision,
        effectivePermissions: [],
      };
    }

    if (resource?.tenantId !== undefined && resource.tenantId !== principal.tenantId) {
      return {
        allow: false,
        reason: 'cross_tenant_denied',
        policyRevision: currentRevision,
        effectivePermissions: [],
      };
    }

    // Normative fail-closed rule (ADR-0063 §0): missing projectId on a project-scoped resource
    // never falls back to organization scope (`S-401.9`, `S-402.6`).
    if (
      (resource?.scope === 'project' || Boolean(resource?.pluginId)) &&
      (!resource?.projectId || resource.projectId.trim() === '')
    ) {
      return {
        allow: false,
        reason: 'project_scope_required',
        policyRevision: currentRevision,
        effectivePermissions: [],
      };
    }

    // Determine effective required human assurance (`ADR-0063` §3.1).
    let requiredAssurance: HumanAssurance = request.minimumAssurance ?? 'none';
    if (
      action === PERMISSIONS.AUTH_PROVIDERS_MANAGE &&
      compareAssuranceRank(requiredAssurance, 'owner-reauthenticated') < 0
    ) {
      requiredAssurance = 'owner-reauthenticated';
    } else if (
      IAM_BROWSER_OPERATOR_ACTIONS.has(action) &&
      compareAssuranceRank(requiredAssurance, 'browser-operator') < 0
    ) {
      requiredAssurance = 'browser-operator';
    }

    const excludeRecovery = request.context?.operatorOnly === true;
    if (
      !doesPrincipalSatisfyAssurance(principal, requiredAssurance, {
        excludeRecoverySession: excludeRecovery,
      })
    ) {
      return {
        allow: false,
        reason: 'insufficient_assurance',
        policyRevision: currentRevision,
        effectivePermissions: [],
      };
    }

    const catalog = await getCatalogSnapshot(principal.tenantId);
    const hasDynamicContext =
      request.context !== undefined && Object.keys(request.context).length > 0;
    const isStepUp =
      requiredAssurance === 'owner-reauthenticated' ||
      (principal.kind === 'human' && principal.assurance === 'owner-reauthenticated');
    const canCacheDecision =
      !hasDynamicContext &&
      !isStepUp &&
      !(principal.kind === 'pat' && Boolean(opts.apiTokens));

    const decisionKey = canCacheDecision
      ? buildDecisionCacheKey(request, currentRevision, catalog.catalogRevision)
      : '';

    if (canCacheDecision) {
      const cached = decisionCache.get(decisionKey);
      if (
        cached &&
        cached.policyRevision === currentRevision &&
        cached.catalogRevision === catalog.catalogRevision &&
        (cached.authorityValidUntil === undefined || ts < cached.authorityValidUntil)
      ) {
        return cached.decision;
      }
    }

    const scoped = await enumerateScopedPermissions(principal, {
      projectId: resource?.projectId,
    });

    // Tier-1 binary plugin perimeter check (`plugin:<pluginId>:access`, ADR-0063 §5.1)
    if (resource?.pluginId) {
      const tier1Access = pluginAccessPermissionId(resource.pluginId);
      if (!permissionSetAllows(scoped.permissions, tier1Access)) {
        const denyDecision: AuthorizationDecision = {
          allow: false,
          reason: 'plugin_access_denied',
          policyRevision: scoped.policyRevision,
          ...(scoped.authorityValidUntil !== undefined
            ? { authorityValidUntil: scoped.authorityValidUntil }
            : {}),
          effectivePermissions: scoped.permissions,
        };
        if (canCacheDecision) {
          decisionCache.set(decisionKey, {
            decision: denyDecision,
            policyRevision: scoped.policyRevision,
            catalogRevision: catalog.catalogRevision,
            authorityValidUntil: scoped.authorityValidUntil,
          });
        }
        return denyDecision;
      }
    }

    let resolvedAction = action;
    if (resource?.pluginId && !action.includes(':')) {
      resolvedAction = resolvePluginPermissionId(resource.pluginId, action);
    }

    const allowed = permissionSetAllows(scoped.permissions, resolvedAction);
    const decision: AuthorizationDecision = {
      allow: allowed,
      reason: allowed ? 'allowed' : 'permission_denied',
      policyRevision: scoped.policyRevision,
      ...(scoped.authorityValidUntil !== undefined
        ? { authorityValidUntil: scoped.authorityValidUntil }
        : {}),
      effectivePermissions: scoped.permissions,
    };

    if (canCacheDecision) {
      decisionCache.set(decisionKey, {
        decision,
        policyRevision: scoped.policyRevision,
        catalogRevision: catalog.catalogRevision,
        authorityValidUntil: scoped.authorityValidUntil,
      });
    }

    return decision;
  };

  const evaluateWorkflowStepAuthority = async (
    initiatingRef: InitiatingPrincipalRef,
    stepOpts: WorkflowStepAuthorityOptions = {},
  ): Promise<WorkflowStepAuthorityResult> => {
    const currentRevision = await readRequiredPolicyRevision(initiatingRef.tenantId);

    if (
      !initiatingRef.projectId ||
      initiatingRef.projectId.trim() === '' ||
      (stepOpts.projectId !== undefined && stepOpts.projectId !== initiatingRef.projectId)
    ) {
      return {
        allow: false,
        code: 'KB_AUTH_PROJECT_SCOPE_REQUIRED',
        reason: 'project_scope_mismatch',
        effectivePermissions: [],
        policyRevision: currentRevision,
      };
    }

    if (
      initiatingRef.principalId === '_system' ||
      initiatingRef.initiatorUserId === '_system' ||
      !initiatingRef.credentialId
    ) {
      return {
        allow: false,
        code: 'KB_AUTH_FORBIDDEN',
        reason: 'unverified_execution_provenance',
        effectivePermissions: [],
        policyRevision: currentRevision,
      };
    }

    // 1. Live originating credential check (`ADR-0063` §4.5, `S-403.7`)
    let credentialActive = false;
    if (stepOpts.isCredentialActive) {
      credentialActive = await stepOpts.isCredentialActive(initiatingRef);
    } else if (initiatingRef.principalKind === 'pat') {
      if (opts.apiTokens) {
        const activeToken = await opts.apiTokens.findActiveById(
          initiatingRef.credentialId,
          initiatingRef.tenantId,
        );
        credentialActive = activeToken !== null;
      }
    } else if (initiatingRef.principalKind === 'human') {
      const userId = initiatingRef.initiatorUserId ?? initiatingRef.principalId;
      const user = await opts.users.getById(userId);
      if (user && user.status === 'active' && user.tenantId === initiatingRef.tenantId) {
        credentialActive = opts.sessions
          ? await opts.sessions.hasActiveFamily(initiatingRef.credentialId, userId)
          : true;
      }
    } else if (initiatingRef.principalKind === 'local') {
      credentialActive = opts.localMode === true;
    } else if (initiatingRef.principalKind === 'platform-app' && opts.platformApps) {
      const app = await opts.platformApps.findActiveById(
        initiatingRef.principalId,
        initiatingRef.tenantId,
      );
      credentialActive = app !== null;
    }

    if (!credentialActive) {
      return {
        allow: false,
        code: 'KB_AUTH_FORBIDDEN',
        reason: 'initiating_credential_revoked',
        effectivePermissions: [],
        policyRevision: currentRevision,
      };
    }

    // 2. Reconstruct credential-preserving principal (NEVER collapsing PAT to `initiatorUserId` alone!)
    let reconstructedPrincipal: AuthenticatedPrincipal;
    switch (initiatingRef.principalKind) {
      case 'pat':
        reconstructedPrincipal = {
          kind: 'pat',
          tokenId: initiatingRef.credentialId,
          ownerUserId: initiatingRef.initiatorUserId ?? initiatingRef.principalId,
          tenantId: initiatingRef.tenantId,
          allowedProjectIds:
            initiatingRef.credentialConstraints?.allowedProjectIds !== undefined
              ? initiatingRef.credentialConstraints.allowedProjectIds
              : [initiatingRef.projectId],
          allowedPermissions:
            initiatingRef.credentialConstraints?.allowedPermissions !== undefined
              ? initiatingRef.credentialConstraints.allowedPermissions
              : null,
        };
        break;
      case 'human':
        reconstructedPrincipal = {
          kind: 'human',
          userId: initiatingRef.initiatorUserId ?? initiatingRef.principalId,
          tenantId: initiatingRef.tenantId,
          sessionFamilyId: initiatingRef.credentialId,
          assurance: 'human-session',
        };
        break;
      case 'local':
        reconstructedPrincipal = {
          kind: 'local',
          principalId: initiatingRef.principalId,
          userId: initiatingRef.initiatorUserId,
          tenantId: initiatingRef.tenantId,
          projectId: initiatingRef.projectId,
        };
        break;
      default:
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          reason: 'unsupported_workflow_principal_kind',
          effectivePermissions: [],
          policyRevision: currentRevision,
        };
    }

    // 3. Evaluate `livePrincipalAuthority ∩ originalCredentialConstraints ∩ currentProjectPolicy`
    const liveScoped = await enumerateScopedPermissions(reconstructedPrincipal, {
      projectId: initiatingRef.projectId,
    });
    const catalog = await getCatalogSnapshot(initiatingRef.tenantId);
    const universe = catalog.projectScopedPermissionIds;

    let effective = liveScoped.permissions;
    if (initiatingRef.submittedExecutionCeiling !== undefined) {
      effective = intersectPermissionSets(
        effective,
        initiatingRef.submittedExecutionCeiling,
        universe,
      );
    }
    if (stepOpts.workflowRestriction !== undefined) {
      effective = intersectPermissionSets(effective, stepOpts.workflowRestriction, universe);
    }
    if (stepOpts.parentExecutionAuthority !== undefined) {
      effective = intersectPermissionSets(effective, stepOpts.parentExecutionAuthority, universe);
    }

    // 4. Enforce plugin Tier-1 binary perimeter + step capabilities (`S-402.7`, `S-403.7`)
    if (stepOpts.pluginId) {
      const tier1 = pluginAccessPermissionId(stepOpts.pluginId);
      if (!permissionSetAllows(effective, tier1)) {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          reason: 'plugin_access_denied',
          effectivePermissions: effective,
          policyRevision: liveScoped.policyRevision,
          ...(liveScoped.authorityValidUntil !== undefined
            ? { authorityValidUntil: liveScoped.authorityValidUntil }
            : {}),
        };
      }
    }

    for (const reqPerm of stepOpts.requiredPermissions ?? []) {
      const resolved = stepOpts.pluginId
        ? resolvePluginPermissionId(stepOpts.pluginId, reqPerm)
        : reqPerm;
      if (!permissionSetAllows(effective, resolved)) {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          reason: `missing_permission:${resolved}`,
          effectivePermissions: effective,
          policyRevision: liveScoped.policyRevision,
          ...(liveScoped.authorityValidUntil !== undefined
            ? { authorityValidUntil: liveScoped.authorityValidUntil }
            : {}),
        };
      }
    }

    return {
      allow: true,
      reason: 'allowed',
      effectivePermissions: effective,
      policyRevision: liveScoped.policyRevision,
      ...(liveScoped.authorityValidUntil !== undefined
        ? { authorityValidUntil: liveScoped.authorityValidUntil }
        : {}),
    };
  };

  return {
    async check(
      identity: Identity,
      action: string,
      resource?: Resource,
      ctx?: PolicyContext,
    ): Promise<PolicyDecision> {
      const contextPrincipal = ctx?.principal as AuthenticatedPrincipal | undefined;
      const principal: AuthenticatedPrincipal =
        contextPrincipal ??
        (identity.type === 'machine'
          ? {
              kind: 'machine',
              machineId: identity.userId,
              tenantId: identity.tenantId,
            }
          : {
              kind: 'human',
              userId: identity.userId,
              tenantId: identity.tenantId,
              assurance: 'browser-operator',
            });

      const projectId =
        (resource as { projectId?: string } | undefined)?.projectId ??
        (typeof ctx?.projectId === 'string' ? ctx.projectId : undefined);

      const decision = await authorize({
        principal,
        action,
        resource: resource
          ? { ...resource, ...(projectId !== undefined ? { projectId } : {}) }
          : projectId !== undefined
            ? { type: 'project', projectId }
            : undefined,
        context: ctx,
      });

      return decision.allow ? { allow: true } : { allow: false, reason: decision.reason };
    },

    async enumeratePermissions(identity: Identity): Promise<string[]> {
      if (identity.type === 'machine') {
        return [...MACHINE_DEFAULT_PERMISSIONS];
      }
      const res = await enumerateScopedPermissions({
        kind: 'human',
        userId: identity.userId,
        tenantId: identity.tenantId,
        assurance: 'browser-operator',
      });
      if (res.permissions.includes(WILDCARD_PERMISSION)) {
        const catalog = await getCatalogSnapshot(identity.tenantId);
        return expandWildcardPermissions(res.permissions, catalog.allPermissionIds);
      }
      return res.permissions;
    },

    authorize,
    enumerateScopedPermissions,
    enumerateScopedPermissionsInTx,
    evaluateWorkflowStepAuthority,

    clearCaches(): void {
      enumerationCache.clear();
      decisionCache.clear();
    },
  };
}

function minDeadline(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) {
    return b;
  }
  if (b === undefined) {
    return a;
  }
  return Math.min(a, b);
}

const VALID_PLUGIN_PERM_RE = /^plugin:[^:\s]+:[a-z0-9][a-z0-9._-]*$/i;

function buildUniverseWithExplicitPluginPerms(
  baseUniverse: readonly string[],
  candidatePermissions: readonly string[],
  excludeOrgOnly: boolean,
): string[] {
  const set = new Set<string>(baseUniverse);
  for (const p of candidatePermissions) {
    if (p === WILDCARD_PERMISSION) {
      continue;
    }
    if (excludeOrgOnly && ORG_ONLY_PLATFORM_PERMISSIONS.has(p)) {
      continue;
    }
    if (VALID_PLUGIN_PERM_RE.test(p)) {
      set.add(p);
    }
  }
  return [...set];
}
