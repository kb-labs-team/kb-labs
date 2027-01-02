/**
 * @module @kb-labs/workflow-daemon/rbac-deps
 *
 * Shared ADR-0063 RBAC stores and PolicyDecisionPoint wiring for Workflow Daemon
 * HTTP guards, AutomationGrant routes, and Worker step authority continuity (`S-402.7`, `S-403.7`).
 */

import type { IDocumentDatabase, IEventBus } from '@kb-labs/core-platform';
import type { IEntityRegistry, ManifestV3 } from '@kb-labs/plugin-contracts';
import {
  ApiTokensStore,
  AuthProviderInstancesStore,
  AutomationGrantsStore,
  IdpGroupMappingsStore,
  MembershipsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  createPolicyPDP,
  type PluginDeclaredCapabilityInput,
  type UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';

export interface WorkflowDaemonRbacDeps {
  readonly docs: IDocumentDatabase;
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly users: UsersStore;
  readonly userIdentities: UserIdentitiesStore;
  readonly authProviderInstances: AuthProviderInstancesStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly projectMemberships: ProjectMembershipsStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly idpGroupMappings: IdpGroupMappingsStore;
  readonly automationGrants: AutomationGrantsStore;
  readonly rbacPluginCatalog: RbacPluginCatalogStore;
  readonly apiTokens: ApiTokensStore;
  readonly sessions: SessionsStore;
  readonly securityAudit: SecurityAuditStore;
  readonly defaultTenantId: string;
}

export interface CreateWorkflowDaemonRbacOptions {
  readonly defaultTenantId?: string;
  readonly localMode?: boolean;
  readonly refreshTtlMs?: number;
  readonly graceWindowMs?: number;
}

export function createWorkflowDaemonRbacDeps(
  docs: IDocumentDatabase,
  eventBus?: IEventBus,
  options: CreateWorkflowDaemonRbacOptions = {},
): WorkflowDaemonRbacDeps {
  const defaultTenantId = options.defaultTenantId ?? 'default';
  const policyRevisions = new PolicyRevisionsStore(docs, { eventBus });
  const securityAudit = new SecurityAuditStore(docs);
  const users = new UsersStore(docs);
  const userIdentities = new UserIdentitiesStore(docs);
  const authProviderInstances = new AuthProviderInstancesStore(docs, {
    audit: securityAudit,
    policyRevisions,
  });
  const memberships = new MembershipsStore(docs);
  const roles = new RolesStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, {
    policyRevisions,
    legacyMemberships: memberships,
  });
  const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
  const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
  const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
  const apiTokens = new ApiTokensStore(docs);
  const sessions = new SessionsStore(docs, {
    refreshTtlMs: options.refreshTtlMs ?? 30 * 24 * 60 * 60 * 1000,
    graceWindowMs: options.graceWindowMs ?? 30_000,
  });

  const pdp = createPolicyPDP({
    users,
    userIdentities,
    authProviderInstances,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    automationGrants,
    pluginCatalog: rbacPluginCatalog,
    apiTokens,
    sessions,
    localMode: options.localMode ?? false,
  });

  return {
    docs,
    pdp,
    users,
    userIdentities,
    authProviderInstances,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    automationGrants,
    rbacPluginCatalog,
    apiTokens,
    sessions,
    securityAudit,
    defaultTenantId,
  };
}

function extractRbacPermissionsFromManifest(manifest: ManifestV3): PluginDeclaredCapabilityInput[] {
  const rbacPerms = manifest.rbac?.permissions;
  if (!Array.isArray(rbacPerms)) {
    return [];
  }
  const out: PluginDeclaredCapabilityInput[] = [];
  for (const decl of rbacPerms) {
    if (decl && typeof decl.id === 'string' && typeof decl.title === 'string') {
      out.push({
        id: decl.id,
        title: decl.title,
        ...(typeof decl.description === 'string' ? { description: decl.description } : {}),
        ...(decl.defaultGrant !== undefined ? { defaultGrant: decl.defaultGrant } : {}),
      });
    }
  }
  return out;
}

export async function syncWorkflowRbacPluginCatalog(
  rbac: Pick<WorkflowDaemonRbacDeps, 'rbacPluginCatalog' | 'pdp' | 'defaultTenantId'>,
  cliApi: IEntityRegistry,
  tenantId = rbac.defaultTenantId,
): Promise<void> {
  const snapshot = cliApi.snapshot();
  const plugins = (snapshot.manifests ?? []).map((entry) => ({
    pluginId: entry.pluginId,
    ...(entry.manifest.display?.name ? { title: entry.manifest.display.name } : {}),
    ...(entry.manifest.version ? { version: entry.manifest.version } : {}),
    rbacPermissions: extractRbacPermissionsFromManifest(entry.manifest),
  }));
  if (plugins.length > 0) {
    await rbac.rbacPluginCatalog.syncInstalledPlugins(tenantId, plugins);
  }
  rbac.pdp.clearCaches();
}
