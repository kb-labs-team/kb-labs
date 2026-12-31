/**
 * @module @kb-labs/gateway-app/auth/rbac-admin-routes
 *
 * ADR-0063 RBAC, Custom Roles, Plugin Permission Catalog, IdP Group Mappings,
 * Multi-Role User Bindings, User Identity Link/Unlink, Owner-Protected User Delete,
 * and Dynamic `owner-reauthenticated` Auth Provider Activation routes.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  type AuthenticatedPrincipal,
  type IdentityProviderDeps,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import type { BaseDocument, IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';
import type { IEntityRegistry, ManifestV3 } from '@kb-labs/plugin-contracts';
import {
  BUILTIN_ROLE_IDS,
  GatewayAuthError,
  ORG_ONLY_PLATFORM_PERMISSIONS,
  activateIdentityProviders,
  assertIamImpactAllowed,
  assertMinimumAssurance,
  assertOwnerMutationAllowed,
  deleteUserAtomically,
  verifyCsrfToken,
  type AdapterPackagePolicyOptions,
  type ApiTokensStore,
  type AuthProviderInstancesStore,
  type DirectRoleImpactDescriptor,
  type IdpGroupMappingsStore,
  type MembershipsStore,
  type PluginDeclaredCapabilityInput,
  type PolicyRevisionsStore,
  type ProjectMembershipsStore,
  type ProviderRegistry,
  type ProvidersConfig,
  type RbacPluginCatalogStore,
  type RoleBindingsStore,
  type RoleScope,
  type RolesStore,
  type SecurityAuditStore,
  type SessionsStore,
  type UnifiedPolicyDecisionPoint,
  type UserIdentitiesStore,
  type UsersStore,
} from '@kb-labs/gateway-auth';
import { sendAuthError } from './error-response.js';
import { isVerifiedLocalOperatorRequest } from './health-route.js';
import {
  IDENTITY_LINK_PROOF_KV_PREFIX,
  hashLinkProofToken,
  type IdentityLinkProofRecord,
} from './oauth-routes.js';
import { authContextToPrincipal, sendGatewayAuthError } from './session-assurance.js';
import { COOKIE_ACCESS, COOKIE_CSRF } from './user-cookies.js';

export interface RbacAdminRouteDeps {
  readonly localMode?: boolean;
  readonly docs?: IDocumentDatabase;
  readonly kv?: IKVStore;
  readonly users: UsersStore;
  readonly memberships?: MembershipsStore;
  readonly sessions: SessionsStore;
  readonly apiTokens: ApiTokensStore;
  readonly roles?: RolesStore;
  readonly roleBindings?: RoleBindingsStore;
  readonly projectMemberships?: ProjectMembershipsStore;
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly idpGroupMappings?: IdpGroupMappingsStore;
  readonly rbacPluginCatalog?: RbacPluginCatalogStore;
  readonly authProviderInstances?: AuthProviderInstancesStore;
  readonly userIdentities?: UserIdentitiesStore;
  readonly securityAudit?: SecurityAuditStore;
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly getProviders: () => ProviderRegistry;
  readonly setProviders?: (next: ProviderRegistry) => void;
  readonly providerDeps?: IdentityProviderDeps;
  readonly platformRoot?: string;
  readonly adapterPackagePolicy?: AdapterPackagePolicyOptions;
  readonly catalog?: IEntityRegistry;
}

function getCookies(request: FastifyRequest): Record<string, string | undefined> {
  return (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies ?? {};
}

function checkCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!getCookies(request)[COOKIE_ACCESS]) {
    return true;
  }
  const cookieVal = getCookies(request)[COOKIE_CSRF];
  const headerVal = request.headers['x-csrf-token'];
  const headerStr = typeof headerVal === 'string' ? headerVal : undefined;
  if (!verifyCsrfToken(cookieVal, headerStr)) {
    void sendAuthError(reply, 403, undefined, 'CSRF token mismatch');
    return false;
  }
  return true;
}

function extractManifestRbacPermissions(manifest: ManifestV3): PluginDeclaredCapabilityInput[] {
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

export async function syncCatalogFromEntityRegistry(
  tenantId: string,
  rbacPluginCatalog: RbacPluginCatalogStore,
  catalog: IEntityRegistry | undefined,
): Promise<void> {
  if (!catalog) {
    return;
  }
  try {
    const snapshot = catalog.snapshot();
    const plugins = snapshot.manifests.map((entry) => ({
      pluginId: entry.pluginId,
      ...(entry.manifest.display?.name ? { title: entry.manifest.display.name } : {}),
      ...(entry.manifest.version ? { version: entry.manifest.version } : {}),
      rbacPermissions: extractManifestRbacPermissions(entry.manifest),
    }));
    if (plugins.length > 0) {
      await rbacPluginCatalog.syncInstalledPlugins(tenantId, plugins);
    }
  } catch {
    // Non-fatal in isolated tests without a live snapshot
  }
}

async function assertPermissionsValidForRoleScope(
  tenantId: string,
  scope: RoleScope,
  permissions: readonly string[],
  rbacPluginCatalog: RbacPluginCatalogStore | undefined,
): Promise<void> {
  for (const perm of permissions) {
    if (typeof perm !== 'string' || !perm.trim()) {
      throw new GatewayAuthError('KB_RUNTIME_INPUT_INVALID', 'Empty permission ID in role.', {
        details: { field: 'permissions' },
      });
    }
    if (perm === WILDCARD_PERMISSION) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Custom or mutable roles cannot declare wildcard permission "*".',
        { details: { field: 'permissions' } },
      );
    }
    if (scope === 'project' && ORG_ONLY_PLATFORM_PERMISSIONS.has(perm)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Organization-only permission "${perm}" cannot be assigned to a project-scoped role.`,
        { details: { field: 'permissions' } },
      );
    }
  }

  if (rbacPluginCatalog) {
    const snap = await rbacPluginCatalog.getCatalog(tenantId);
    const known = new Set(snap.allPermissionIds);
    for (const perm of permissions) {
      if (!known.has(perm)) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          `Unknown or uninstalled permission "${perm}".`,
          { details: { field: 'permissions' } },
        );
      }
    }
  }
}

export function registerRbacAdminRoutes(app: FastifyInstance, deps: RbacAdminRouteDeps): void {
  const {
    localMode,
    docs,
    kv,
    users,
    memberships,
    sessions,
    apiTokens,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    idpGroupMappings,
    rbacPluginCatalog,
    authProviderInstances,
    userIdentities,
    securityAudit,
    pdp,
    getProviders,
    setProviders,
    providerDeps,
    platformRoot,
    adapterPackagePolicy,
    catalog,
  } = deps;

  const resolveCallerPrincipal = async (
    request: FastifyRequest,
    reply: FastifyReply,
    options: { readonly mutating?: boolean } = {},
  ): Promise<AuthenticatedPrincipal | null> => {
    const auth = request.authContext;
    if (!auth) {
      void sendAuthError(reply, 401);
      return null;
    }
    const principal = request.principal ?? (
      auth.type === 'user'
        ? authContextToPrincipal(auth, {
            isOwner: (await users.getById(auth.userId))?.isOwner,
            sessionFamilyId: request.userAuthContext?.familyId,
          })
        : authContextToPrincipal(auth, {
            sessionFamilyId: request.userAuthContext?.familyId,
          })
    );
    if (principal.kind === 'local') {
      reply.header('Cache-Control', 'no-store');
      if (!isVerifiedLocalOperatorRequest(request, options)) {
        void sendAuthError(
          reply,
          403,
          PERMISSIONS.IAM_ROLES_MANAGE,
          'Local RBAC management requires a verified same-origin loopback browser session or non-browser loopback CLI.',
        );
        return null;
      }
    }
    return principal;
  };

  const resolveCallerActorMeta = async (principal: AuthenticatedPrincipal): Promise<{
    actorId: string;
    actorType: string;
    actorLabel: string;
  }> => {
    if (principal.kind === 'human') {
      const u = await users.getById(principal.userId).catch(() => null);
      return {
        actorId: principal.userId,
        actorType: 'user',
        actorLabel: u?.displayName || u?.email || principal.userId,
      };
    }
    if (principal.kind === 'local') {
      return {
        actorId: 'local-admin',
        actorType: 'local',
        actorLabel: 'Local operator',
      };
    }
    return {
      actorId: 'machineId' in principal ? principal.machineId : principal.kind,
      actorType: principal.kind === 'automation' ? 'automation' : 'machine',
      actorLabel: 'machineId' in principal ? principal.machineId : principal.kind,
    };
  };

  const computePermissionDiff = (
    before: readonly string[],
    after: readonly string[],
  ): { added: string[]; removed: string[] } => {
    const beforeSet = new Set(before);
    const afterSet = new Set(after);
    return {
      added: [...new Set(after)].filter((p) => !beforeSet.has(p)),
      removed: [...new Set(before)].filter((p) => !afterSet.has(p)),
    };
  };

  // ── GET /api/v1/admin/rbac/catalog (`S-402.1`, `S-403.1`) ──────────────────
  if (rbacPluginCatalog) {
    app.get('/api/v1/admin/rbac/catalog', {
      schema: { tags: ['RBAC'], summary: 'Read tenant RBAC platform and plugin permission catalog' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (principal.kind !== 'human' && principal.kind !== 'local') {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE, 'Delegated credentials cannot read the RBAC catalog.');
      }
      const decision = await pdp.authorize({
        principal,
        action: PERMISSIONS.USERS_READ,
        resource: { type: 'iam', scope: 'organization' },
      });
      const rolesDecision = decision.allow
        ? decision
        : await pdp.authorize({
            principal,
            action: PERMISSIONS.IAM_ROLES_MANAGE,
            resource: { type: 'iam', scope: 'organization' },
          });
      if (!rolesDecision.allow) {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE);
      }

      await syncCatalogFromEntityRegistry(principal.tenantId, rbacPluginCatalog, catalog);
      const snap = await rbacPluginCatalog.getCatalog(principal.tenantId);

      return reply.send({
        tenantId: snap.tenantId,
        catalogRevision: snap.catalogRevision,
        platformPermissions: snap.platformPermissions,
        plugins: snap.plugins.map((plugin) => ({
          pluginId: plugin.pluginId,
          ...(plugin.version ? { version: plugin.version } : {}),
          accessPermissionId: plugin.accessPermission.id,
          accessPermission: plugin.accessPermission,
          capabilities: plugin.capabilities.map((cap) => ({
            ...cap,
            permissionId: cap.id,
          })),
        })),
      });
    });
  }

  // ── Roles CRUD (`/auth/roles`, `/auth/roles/:roleId`, `S-400.4`, `S-400.10`, `S-401.1`) ──
  if (roles && roleBindings) {
    const computeRoleImpact = async (
      tenantId: string,
      roleId: string,
      scope: RoleScope,
      tx?: Parameters<NonNullable<Parameters<typeof assertIamImpactAllowed>[0]['mutate']>>[0],
    ) => {
      const affectedUserIds = new Set<string>();
      const affectedProjectIds = new Set<string>();

      const bindings = await roleBindings.listBindingsByTenant(tenantId, {
        roleId,
        ...(tx ? { tx } : {}),
      });
      for (const b of bindings) {
        affectedUserIds.add(b.userId);
        if (b.scopeType === 'project' && b.projectId && b.projectId !== '_org') {
          affectedProjectIds.add(b.projectId);
        }
      }

      if (scope === 'project' && projectMemberships) {
        const settings = await projectMemberships.getTenantSettings(tenantId, tx);
        if (settings.defaultProjectRoleId === roleId) {
          const projects = await projectMemberships.listProjectsAccess(tenantId, {
            ...(tx ? { tx } : {}),
          });
          for (const p of projects) {
            if (p.visibility === 'organization') {
              affectedProjectIds.add(p.projectId);
              const pmList = await projectMemberships.listProjectMemberships(
                tenantId,
                p.projectId,
                tx,
              );
              for (const pm of pmList) {
                affectedUserIds.add(pm.userId);
              }
            }
          }
        }
      }

      if (idpGroupMappings) {
        const mappings = await idpGroupMappings.listMappings(tenantId, {
          enabledOnly: true,
          ...(tx ? { tx } : {}),
        });
        for (const m of mappings) {
          if (
            m.enabled &&
            m.roleId === roleId &&
            m.scopeType === 'project' &&
            m.projectId &&
            m.projectId !== '_org'
          ) {
            affectedProjectIds.add(m.projectId);
          }
        }
      }

      const affectedScopes: Array<{ projectId?: string }> = [
        {},
        ...[...affectedProjectIds].map((projectId) => ({ projectId })),
      ];
      return {
        affectedUserIds: [...affectedUserIds],
        affectedProjectIds: [...affectedProjectIds],
        affectedScopes,
      };
    };

    const hasSamePermissions = (a: readonly string[], b: readonly string[]): boolean => {
      if (a.length !== b.length) {
        return false;
      }
      const sa = [...a].sort();
      const sb = [...b].sort();
      return sa.every((perm, idx) => perm === sb[idx]);
    };

    const assertRoleUnchangedInTx = (
      preRole: {
        roleId: string;
        revision: number;
        updatedAt: number;
        scope: RoleScope;
        permissions: readonly string[];
      },
      txRole: {
        roleId: string;
        revision: number;
        updatedAt: number;
        scope: RoleScope;
        permissions: readonly string[];
      } | null,
    ): void => {
      if (!txRole) {
        throw new GatewayAuthError(
          'KB_RUNTIME_RESOURCE_NOT_FOUND',
          `Role "${preRole.roleId}" not found.`,
          { details: { roleId: preRole.roleId } },
        );
      }
      if (
        txRole.revision !== preRole.revision ||
        txRole.updatedAt !== preRole.updatedAt ||
        txRole.scope !== preRole.scope ||
        !hasSamePermissions(txRole.permissions, preRole.permissions)
      ) {
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Role "${preRole.roleId}" changed concurrently during transaction; retry.`,
          { httpStatus: 409, details: { roleId: preRole.roleId } },
        );
      }
    };

    const assertRoleImpactUnchangedInTx = (
      preImpact: { affectedUserIds: string[]; affectedProjectIds: string[] },
      txImpact: { affectedUserIds: string[]; affectedProjectIds: string[] },
      roleId: string,
    ): void => {
      const preProjects = new Set(preImpact.affectedProjectIds);
      const preUsers = new Set(preImpact.affectedUserIds);
      const projectExpanded = txImpact.affectedProjectIds.some((id) => !preProjects.has(id));
      const userExpanded = txImpact.affectedUserIds.some((id) => !preUsers.has(id));
      const boundStateChanged =
        (preImpact.affectedProjectIds.length === 0) !== (txImpact.affectedProjectIds.length === 0);
      if (projectExpanded || userExpanded || boundStateChanged) {
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Role "${roleId}" impact changed concurrently during transaction; retry.`,
          { details: { roleId } },
        );
      }
    };

    app.get('/auth/roles', {
      schema: { tags: ['RBAC'], summary: 'List built-in and custom roles for the tenant' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (principal.kind !== 'human' && principal.kind !== 'local') {
        return sendAuthError(reply, 403, 'human-session');
      }
      if (principal.kind === 'local' && localMode) {
        const manageDecision = await pdp.authorize({
          principal,
          action: PERMISSIONS.IAM_ROLES_MANAGE,
          resource: { type: 'iam', scope: 'organization' },
        });
        const readDecision = manageDecision.allow
          ? manageDecision
          : await pdp.authorize({
              principal,
              action: PERMISSIONS.USERS_READ,
              resource: { type: 'iam', scope: 'organization' },
            });
        if (!readDecision.allow) {
          return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE);
        }
      }
      const list = await roles.listRoles(principal.tenantId);
      return reply.send({ roles: list });
    });

    app.post<{
      Body: {
        slug?: string;
        title?: string;
        description?: string;
        scope?: RoleScope;
        permissions?: string[];
        expectedPolicyRevision?: number;
      };
    }>('/auth/roles', {
      schema: { tags: ['RBAC'], summary: 'Create a custom organization or project role' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply, { mutating: true });
      if (!principal) {
        return;
      }
      if (principal.kind !== 'human' && principal.kind !== 'local') {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE);
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      const precheck = await pdp.authorize({
        principal,
        action: PERMISSIONS.IAM_ROLES_MANAGE,
        resource: { type: 'iam', scope: 'organization' },
      });
      if (!precheck.allow) {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE);
      }

      const body = request.body ?? {};
      const slug = typeof body.slug === 'string' ? body.slug.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const scope = body.scope;
      const permissions = Array.isArray(body.permissions) ? body.permissions : undefined;

      if (!slug || !title || (scope !== 'organization' && scope !== 'project') || !permissions) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'slug, title, scope ("organization" | "project"), and permissions[] are required.',
            correlationId: String(request.id),
          }),
        });
      }

      try {
        if (rbacPluginCatalog) {
          await syncCatalogFromEntityRegistry(principal.tenantId, rbacPluginCatalog, catalog);
        }
        await assertPermissionsValidForRoleScope(
          principal.tenantId,
          scope,
          permissions,
          rbacPluginCatalog,
        );

        const directRole: DirectRoleImpactDescriptor = {
          roleId: slug,
          scope,
          newPermissions: permissions,
        };

        const createActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        const created = await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_ROLES_MANAGE,
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          directRoles: [directRole],
          expectedPolicyRevision: body.expectedPolicyRevision,
          mutate: docs
            ? async (tx) => {
                const role = await roles.createRole(
                  {
                    tenantId: principal.tenantId,
                    slug,
                    title,
                    ...(typeof body.description === 'string'
                      ? { description: body.description }
                      : {}),
                    scope,
                    permissions,
                  },
                  { tx },
                );
                if (securityAudit && createActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.role.created',
                      ...createActor,
                      targetType: 'role',
                      targetId: role.roleId,
                      targetLabel: role.title,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        scope: role.scope,
                        diff: { added: [...new Set(role.permissions)], removed: [] },
                      },
                    },
                    { tx },
                  );
                }
                return role;
              }
            : undefined,
        });

        const finalRole =
          created ??
          (await roles.createRole({
            tenantId: principal.tenantId,
            slug,
            title,
            ...(typeof body.description === 'string' ? { description: body.description } : {}),
            scope,
            permissions,
          }));

        if (!docs && securityAudit && createActor) {
          await securityAudit.append({
            tenantId: principal.tenantId,
            action: 'rbac.role.created',
            ...createActor,
            targetType: 'role',
            targetId: finalRole.roleId,
            targetLabel: finalRole.title,
            outcome: 'allow',
            requestId: String(request.id),
            details: {
              scope: finalRole.scope,
              diff: { added: [...new Set(finalRole.permissions)], removed: [] },
            },
          });
        }

        pdp.clearCaches();
        return reply.code(201).send({ role: finalRole });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });

    app.put<{
      Params: { roleId: string };
      Body: {
        title?: string;
        description?: string;
        permissions?: string[];
        revision?: number;
        expectedPolicyRevision?: number;
      };
    }>('/auth/roles/:roleId', {
      schema: { tags: ['RBAC'], summary: 'Update a mutable built-in or custom role' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply, { mutating: true });
      if (!principal) {
        return;
      }
      if (principal.kind !== 'human' && principal.kind !== 'local') {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE);
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      const { roleId } = request.params;
      if (deps.localMode) {
        const existingRole = await roles.getRole(principal.tenantId, roleId);
        if (existingRole?.builtIn) {
          return sendAuthError(
            reply,
            403,
            PERMISSIONS.IAM_ROLES_MANAGE,
            'Built-in roles are read-only in local mode; create or edit a custom role instead.',
          );
        }
      }
      try {
        if (roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
          await assertOwnerMutationAllowed(principal, null, 'edit-system-owner-role', {
            audit: securityAudit,
            users,
            targetRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
          });
        }

        const existing = await roles.getRole(principal.tenantId, roleId);
        if (!existing) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Role "${roleId}" not found.`,
              correlationId: String(request.id),
            }),
          });
        }

        const body = request.body ?? {};
        const nextPermissions =
          body.permissions !== undefined ? body.permissions : [...existing.permissions];
        if (!Array.isArray(nextPermissions)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'permissions' },
              message: 'permissions must be an array of permission IDs.',
              correlationId: String(request.id),
            }),
          });
        }

        if (rbacPluginCatalog) {
          await syncCatalogFromEntityRegistry(principal.tenantId, rbacPluginCatalog, catalog);
        }
        await assertPermissionsValidForRoleScope(
          principal.tenantId,
          existing.scope,
          nextPermissions,
          rbacPluginCatalog,
        );

        const impact = await computeRoleImpact(principal.tenantId, existing.roleId, existing.scope);
        const directRole: DirectRoleImpactDescriptor = {
          roleId: existing.roleId,
          scope: existing.scope,
          ...(impact.affectedProjectIds.length > 0 ? { projectIds: impact.affectedProjectIds } : {}),
          oldPermissions: existing.permissions,
          newPermissions: nextPermissions,
        };

        const patch = {
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.description !== undefined ? { description: body.description } : {}),
          ...(body.permissions !== undefined ? { permissions: nextPermissions } : {}),
        };

        const updateActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        const updated = await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_ROLES_MANAGE,
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          idpGroupMappings,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          affectedUserIds: impact.affectedUserIds,
          affectedScopes: impact.affectedScopes,
          directRoles: [directRole],
          expectedPolicyRevision: body.expectedPolicyRevision,
          mutate: docs
            ? async (tx) => {
                const txRole = await roles.getRole(principal.tenantId, existing.roleId, { tx });
                assertRoleUnchangedInTx(existing, txRole);
                const txImpact = await computeRoleImpact(
                  principal.tenantId,
                  existing.roleId,
                  existing.scope,
                  tx,
                );
                assertRoleImpactUnchangedInTx(impact, txImpact, existing.roleId);
                const nextRole = await roles.updateRole(principal.tenantId, existing.roleId, patch, { tx });
                if (securityAudit && updateActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.role.updated',
                      ...updateActor,
                      targetType: 'role',
                      targetId: nextRole.roleId,
                      targetLabel: nextRole.title,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        scope: nextRole.scope,
                        diff: computePermissionDiff(existing.permissions, nextRole.permissions),
                      },
                    },
                    { tx },
                  );
                }
                return nextRole;
              }
            : undefined,
        });

        const finalRole =
          updated ?? (await roles.updateRole(principal.tenantId, existing.roleId, patch));

        if (!docs && securityAudit && updateActor) {
          await securityAudit.append({
            tenantId: principal.tenantId,
            action: 'rbac.role.updated',
            ...updateActor,
            targetType: 'role',
            targetId: finalRole.roleId,
            targetLabel: finalRole.title,
            outcome: 'allow',
            requestId: String(request.id),
            details: {
              scope: finalRole.scope,
              diff: computePermissionDiff(existing.permissions, finalRole.permissions),
            },
          });
        }

        pdp.clearCaches();
        return reply.send({ role: finalRole });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });

    app.delete<{ Params: { roleId: string } }>('/auth/roles/:roleId', {
      schema: { tags: ['RBAC'], summary: 'Delete a custom role and detach bindings' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply, { mutating: true });
      if (!principal) {
        return;
      }
      if (principal.kind !== 'human' && principal.kind !== 'local') {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE);
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      const { roleId } = request.params;
      try {
        if (roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
          await assertOwnerMutationAllowed(principal, null, 'edit-system-owner-role', {
            audit: securityAudit,
            users,
            targetRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
          });
        }

        const existing = await roles.getRole(principal.tenantId, roleId);
        if (!existing) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Role "${roleId}" not found.`,
              correlationId: String(request.id),
            }),
          });
        }

        const impact = await computeRoleImpact(principal.tenantId, existing.roleId, existing.scope);
        const directRole: DirectRoleImpactDescriptor = {
          roleId: existing.roleId,
          scope: existing.scope,
          ...(impact.affectedProjectIds.length > 0 ? { projectIds: impact.affectedProjectIds } : {}),
          oldPermissions: existing.permissions,
        };

        const runDetachAndDelete = async (tx?: Parameters<NonNullable<Parameters<typeof assertIamImpactAllowed>[0]['mutate']>>[0]) => {
          const bound = await roleBindings.listBindingsByTenant(principal.tenantId, {
            roleId: existing.roleId,
            ...(tx ? { tx } : {}),
          });
          for (const b of bound) {
            await roleBindings.removeById(principal.tenantId, b.bindingId, {
              ...(tx ? { tx } : {}),
              bumpRevision: false,
            });
          }
          if (idpGroupMappings) {
            const mappings = await idpGroupMappings.listMappings(principal.tenantId, {
              ...(tx ? { tx } : {}),
            });
            for (const m of mappings) {
              if (m.roleId === existing.roleId) {
                await idpGroupMappings.deleteMapping(principal.tenantId, m.mappingId, {
                  ...(tx ? { tx } : {}),
                  bumpRevision: false,
                });
              }
            }
          }
          await roles.deleteRole(principal.tenantId, existing.roleId, {
            ...(tx ? { tx } : {}),
          });
        };

        const deleteActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_ROLES_MANAGE,
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          idpGroupMappings,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          affectedUserIds: impact.affectedUserIds,
          affectedScopes: impact.affectedScopes,
          directRoles: [directRole],
          mutate: docs
            ? async (tx) => {
                const txRole = await roles.getRole(principal.tenantId, existing.roleId, { tx });
                assertRoleUnchangedInTx(existing, txRole);
                const txImpact = await computeRoleImpact(
                  principal.tenantId,
                  existing.roleId,
                  existing.scope,
                  tx,
                );
                assertRoleImpactUnchangedInTx(impact, txImpact, existing.roleId);
                await runDetachAndDelete(tx);
                if (securityAudit && deleteActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.role.deleted',
                      ...deleteActor,
                      targetType: 'role',
                      targetId: existing.roleId,
                      targetLabel: existing.title,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        scope: existing.scope,
                        diff: { added: [], removed: [...existing.permissions] },
                      },
                    },
                    { tx },
                  );
                }
              }
            : undefined,
        });

        if (!docs) {
          await runDetachAndDelete(undefined);
          if (securityAudit && deleteActor) {
            await securityAudit.append({
              tenantId: principal.tenantId,
              action: 'rbac.role.deleted',
              ...deleteActor,
              targetType: 'role',
              targetId: existing.roleId,
              targetLabel: existing.title,
              outcome: 'allow',
              requestId: String(request.id),
              details: {
                scope: existing.scope,
                diff: { added: [], removed: [...existing.permissions] },
              },
            });
          }
        }

        pdp.clearCaches();
        return reply.send({ ok: true });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });
  }

  if (deps.localMode) {
    // Users, IdP mappings, identity linking, and auth provider trust changes are secured-only.
    return;
  }

  // ── IdP Group -> Role Mappings (`/auth/idp-mappings*`, `S-399.5`, `S-399.12`, `S-399.13`) ──
  if (idpGroupMappings && roles) {
    app.get('/auth/idp-mappings', {
      schema: { tags: ['RBAC'], summary: 'List IdP group-to-role mappings for the tenant' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (principal.kind !== 'human' && principal.kind !== 'local') {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_ROLES_MANAGE, 'Delegated credentials cannot read the RBAC catalog.');
      }
      const decision = await pdp.authorize({
        principal,
        action: PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE,
        resource: { type: 'iam', scope: 'organization' },
        minimumAssurance: 'browser-operator',
      });
      if (!decision.allow) {
        return sendAuthError(reply, 403, PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE);
      }
      const mappings = await idpGroupMappings.listMappings(principal.tenantId);
      return reply.send({ mappings });
    });

    app.post<{
      Body: {
        providerNamespaceId?: string;
        providerId?: string;
        externalGroupId?: string;
        externalGroup?: string;
        scopeType?: RoleScope;
        scope?: RoleScope;
        projectId?: string;
        roleId?: string;
        enabled?: boolean;
        requireFreshClaims?: boolean;
        maxGroupClaimAgeMs?: number;
      };
    }>('/auth/idp-mappings', {
      schema: { tags: ['RBAC'], summary: 'Create an IdP group-to-role mapping within caller ceiling' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      try {
        const body = request.body ?? {};
        let providerNamespaceId =
          typeof body.providerNamespaceId === 'string' ? body.providerNamespaceId.trim() : '';
        if (!providerNamespaceId && typeof body.providerId === 'string' && authProviderInstances) {
          const inst = await authProviderInstances.getByProviderId(
            principal.tenantId,
            body.providerId.trim(),
          );
          providerNamespaceId = inst?.providerNamespaceId ?? '';
        }
        const externalGroupId =
          typeof (body.externalGroupId ?? body.externalGroup) === 'string'
            ? (body.externalGroupId ?? body.externalGroup)!.trim()
            : '';
        const scopeType = body.scopeType ?? body.scope;
        const roleId = typeof body.roleId === 'string' ? body.roleId.trim() : '';
        const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : undefined;

        if (
          !providerNamespaceId ||
          !externalGroupId ||
          !roleId ||
          (scopeType !== 'organization' && scopeType !== 'project')
        ) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            'providerNamespaceId, externalGroupId, scopeType, and roleId are required.',
          );
        }

        if (roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
          await assertOwnerMutationAllowed(principal, null, 'edit-system-owner-role', {
            audit: securityAudit,
            users,
            targetRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
          });
        }

        const targetRole = await roles.getRole(principal.tenantId, roleId);
        if (!targetRole) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Role "${roleId}" not found.`,
              correlationId: String(request.id),
            }),
          });
        }

        const actorId = principal.kind === 'human' ? principal.userId : 'admin';
        const createInput = {
          tenantId: principal.tenantId,
          providerNamespaceId,
          externalGroupId,
          scopeType,
          ...(projectId ? { projectId } : {}),
          roleId: targetRole.roleId,
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          ...(body.requireFreshClaims !== undefined
            ? { requireFreshClaims: body.requireFreshClaims }
            : {}),
          ...(body.maxGroupClaimAgeMs !== undefined
            ? { maxGroupClaimAgeMs: body.maxGroupClaimAgeMs }
            : {}),
          updatedBy: actorId,
        };

        const mappingCreateActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        const created = await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE,
          authoritativeScope: scopeType === 'project' && projectId ? { projectId } : {},
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          directRoles: [
            {
              roleId: targetRole.roleId,
              scope: targetRole.scope,
              ...(projectId ? { projectIds: [projectId] } : {}),
              newPermissions: targetRole.permissions,
            },
          ],
          mutate: docs
            ? async (tx) => {
                const mapping = await idpGroupMappings.createMapping(createInput, { tx });
                if (securityAudit && mappingCreateActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.idp_mapping.created',
                      ...mappingCreateActor,
                      ...(projectId ? { projectId } : {}),
                      targetType: 'idp-mapping',
                      targetId: mapping.mappingId,
                      targetLabel: mapping.externalGroupId,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        roleId: mapping.roleId,
                        scopeType: mapping.scopeType,
                        providerNamespaceId: mapping.providerNamespaceId,
                      },
                    },
                    { tx },
                  );
                }
                return mapping;
              }
            : undefined,
        });

        const finalMapping = created ?? (await idpGroupMappings.createMapping(createInput));
        if (!docs && securityAudit && mappingCreateActor) {
          await securityAudit.append({
            tenantId: principal.tenantId,
            action: 'rbac.idp_mapping.created',
            ...mappingCreateActor,
            ...(projectId ? { projectId } : {}),
            targetType: 'idp-mapping',
            targetId: finalMapping.mappingId,
            targetLabel: finalMapping.externalGroupId,
            outcome: 'allow',
            requestId: String(request.id),
            details: {
              roleId: finalMapping.roleId,
              scopeType: finalMapping.scopeType,
              providerNamespaceId: finalMapping.providerNamespaceId,
            },
          });
        }
        pdp.clearCaches();
        return reply.code(201).send({ mapping: finalMapping });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });

    app.put<{
      Params: { mappingId: string };
      Body: {
        roleId?: string;
        enabled?: boolean;
        requireFreshClaims?: boolean;
        maxGroupClaimAgeMs?: number;
      };
    }>('/auth/idp-mappings/:mappingId', {
      schema: { tags: ['RBAC'], summary: 'Update an IdP group-to-role mapping' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      try {
        const existing = await idpGroupMappings.getMapping(
          principal.tenantId,
          request.params.mappingId,
        );
        if (!existing) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: 'IdP mapping not found.',
              correlationId: String(request.id),
            }),
          });
        }

        const nextRoleId = request.body?.roleId ?? existing.roleId;
        if (nextRoleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER) {
          await assertOwnerMutationAllowed(principal, null, 'edit-system-owner-role', {
            audit: securityAudit,
            users,
            targetRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
          });
        }
        const oldRole = await roles.getRole(principal.tenantId, existing.roleId);
        const nextRole = await roles.getRole(principal.tenantId, nextRoleId);
        if (!nextRole) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Role "${nextRoleId}" not found.`,
              correlationId: String(request.id),
            }),
          });
        }

        const actorId = principal.kind === 'human' ? principal.userId : 'admin';
        const patch = {
          ...(request.body ?? {}),
          updatedBy: actorId,
        };
        const projectScope =
          existing.scopeType === 'project' && existing.projectId !== '_org'
            ? existing.projectId
            : undefined;

        const mappingUpdateActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        const updated = await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE,
          authoritativeScope: projectScope ? { projectId: projectScope } : {},
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          directRoles: [
            {
              roleId: nextRole.roleId,
              scope: existing.scopeType,
              ...(projectScope ? { projectIds: [projectScope] } : {}),
              ...(oldRole ? { oldPermissions: oldRole.permissions } : {}),
              newPermissions: nextRole.permissions,
            },
          ],
          mutate: docs
            ? async (tx) => {
                const mapping = await idpGroupMappings.updateMapping(
                  principal.tenantId,
                  existing.mappingId,
                  patch,
                  { tx },
                );
                if (securityAudit && mappingUpdateActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.idp_mapping.updated',
                      ...mappingUpdateActor,
                      ...(projectScope ? { projectId: projectScope } : {}),
                      targetType: 'idp-mapping',
                      targetId: mapping.mappingId,
                      targetLabel: mapping.externalGroupId,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        previousRoleId: existing.roleId,
                        roleId: mapping.roleId,
                        enabled: mapping.enabled,
                      },
                    },
                    { tx },
                  );
                }
                return mapping;
              }
            : undefined,
        });

        const finalMapping =
          updated ??
          (await idpGroupMappings.updateMapping(principal.tenantId, existing.mappingId, patch));
        if (!docs && securityAudit && mappingUpdateActor) {
          await securityAudit.append({
            tenantId: principal.tenantId,
            action: 'rbac.idp_mapping.updated',
            ...mappingUpdateActor,
            ...(projectScope ? { projectId: projectScope } : {}),
            targetType: 'idp-mapping',
            targetId: finalMapping.mappingId,
            targetLabel: finalMapping.externalGroupId,
            outcome: 'allow',
            requestId: String(request.id),
            details: {
              previousRoleId: existing.roleId,
              roleId: finalMapping.roleId,
              enabled: finalMapping.enabled,
            },
          });
        }
        pdp.clearCaches();
        return reply.send({ mapping: finalMapping });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });

    app.delete<{ Params: { mappingId: string } }>('/auth/idp-mappings/:mappingId', {
      schema: { tags: ['RBAC'], summary: 'Delete an IdP group-to-role mapping and detach synced bindings' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      try {
        const existing = await idpGroupMappings.getMapping(
          principal.tenantId,
          request.params.mappingId,
        );
        if (!existing) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: 'IdP mapping not found.',
              correlationId: String(request.id),
            }),
          });
        }
        const oldRole = await roles.getRole(principal.tenantId, existing.roleId);
        const projectScope =
          existing.scopeType === 'project' && existing.projectId !== '_org'
            ? existing.projectId
            : undefined;

        const detachAndDelete = async (
          tx?: Parameters<NonNullable<Parameters<typeof assertIamImpactAllowed>[0]['mutate']>>[0],
        ) => {
          if (roleBindings) {
            const synced = await roleBindings.listBindingsByTenant(principal.tenantId, {
              originType: 'idp-sync',
              originRef: existing.mappingId,
              ...(tx ? { tx } : {}),
            });
            for (const b of synced) {
              await roleBindings.removeById(principal.tenantId, b.bindingId, {
                ...(tx ? { tx } : {}),
                bumpRevision: false,
              });
            }
          }
          await idpGroupMappings.deleteMapping(principal.tenantId, existing.mappingId, {
            ...(tx ? { tx } : {}),
          });
        };

        const mappingDeleteActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_IDP_MAPPINGS_MANAGE,
          authoritativeScope: projectScope ? { projectId: projectScope } : {},
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          ...(oldRole
            ? {
                directRoles: [
                  {
                    roleId: oldRole.roleId,
                    scope: existing.scopeType,
                    ...(projectScope ? { projectIds: [projectScope] } : {}),
                    oldPermissions: oldRole.permissions,
                  },
                ],
              }
            : {}),
          mutate: docs
            ? async (tx) => {
                await detachAndDelete(tx);
                if (securityAudit && mappingDeleteActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.idp_mapping.deleted',
                      ...mappingDeleteActor,
                      ...(projectScope ? { projectId: projectScope } : {}),
                      targetType: 'idp-mapping',
                      targetId: existing.mappingId,
                      targetLabel: existing.externalGroupId,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        roleId: existing.roleId,
                        scopeType: existing.scopeType,
                      },
                    },
                    { tx },
                  );
                }
              }
            : undefined,
        });

        if (!docs) {
          await detachAndDelete(undefined);
          if (securityAudit && mappingDeleteActor) {
            await securityAudit.append({
              tenantId: principal.tenantId,
              action: 'rbac.idp_mapping.deleted',
              ...mappingDeleteActor,
              ...(projectScope ? { projectId: projectScope } : {}),
              targetType: 'idp-mapping',
              targetId: existing.mappingId,
              targetLabel: existing.externalGroupId,
              outcome: 'allow',
              requestId: String(request.id),
              details: {
                roleId: existing.roleId,
                scopeType: existing.scopeType,
              },
            });
          }
        }

        pdp.clearCaches();
        return reply.send({ ok: true });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });
  }

  // ── Multi-Role User Org Assignment (`PUT /auth/users/:id/roles`) ────────────
  if (roles && roleBindings) {
    app.put<{
      Params: { id: string };
      Body: { roleIds?: string[]; expectedPolicyRevision?: number };
    }>('/auth/users/:id/roles', {
      schema: { tags: ['RBAC'], summary: 'Replace manual organization role bindings for a tenant user' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      try {
        const target = await users.getById(request.params.id);
        if (!target || target.tenantId !== principal.tenantId) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: 'User not found.',
              correlationId: String(request.id),
            }),
          });
        }

        const roleIds = request.body?.roleIds;
        if (!Array.isArray(roleIds) || roleIds.some((id) => typeof id !== 'string' || !id.trim())) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            'roleIds must be an array of non-empty role IDs.',
            { details: { field: 'roleIds' } },
          );
        }
        const normalizedRoleIds = [...new Set(roleIds.map((id) => id.trim()))];

        if (target.isOwner && !normalizedRoleIds.includes(BUILTIN_ROLE_IDS.SYSTEM_OWNER)) {
          await assertOwnerMutationAllowed(principal, target, 'remove-system-owner-binding', {
            audit: securityAudit,
            users,
          });
        }
        if (!target.isOwner && normalizedRoleIds.includes(BUILTIN_ROLE_IDS.SYSTEM_OWNER)) {
          await assertOwnerMutationAllowed(principal, target, 'edit-system-owner-role', {
            audit: securityAudit,
            users,
            targetRoleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
          });
        }

        const allOrgBindings = await roleBindings.listBindingsForUser(
          principal.tenantId,
          target.userId,
          { scopeType: 'organization' },
        );
        const currentBindings = allOrgBindings.filter((b) => b.originType === 'manual');
        const legacyMigratedBindings = allOrgBindings.filter(
          (b) =>
            b.originType === 'system' &&
            b.originRef === 'migration:adr-0063' &&
            b.roleId !== BUILTIN_ROLE_IDS.SYSTEM_OWNER,
        );
        const legacyMembershipRows = memberships
          ? (await memberships.listByUser(target.userId)).filter(
              (m) => m.tenantId === principal.tenantId,
            )
          : [];
        const currentRoleIds = new Set<string>([
          ...currentBindings.map((b) => b.roleId),
          ...legacyMigratedBindings.map((b) => b.roleId),
        ]);
        for (const m of legacyMembershipRows) {
          currentRoleIds.add(
            m.groupId === 'tenant-admin'
              ? BUILTIN_ROLE_IDS.ORG_ADMIN
              : BUILTIN_ROLE_IDS.ORG_MEMBER,
          );
        }
        const nextSet = new Set(normalizedRoleIds);

        const directRoles: DirectRoleImpactDescriptor[] = [];
        for (const rid of nextSet) {
          const r = await roles.getRole(principal.tenantId, rid);
          if (!r || r.scope !== 'organization') {
            throw new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Role "${rid}" is not a valid organization role.`,
              { details: { field: 'roleIds' } },
            );
          }
          if (!currentRoleIds.has(rid)) {
            directRoles.push({ roleId: r.roleId, scope: 'organization', newPermissions: r.permissions });
          }
        }
        for (const rid of currentRoleIds) {
          if (!nextSet.has(rid)) {
            const r = await roles.getRole(principal.tenantId, rid);
            if (r) {
              directRoles.push({ roleId: r.roleId, scope: 'organization', oldPermissions: r.permissions });
            }
          }
        }

        const allProjects = projectMemberships
          ? (await projectMemberships.listProjectsAccess(principal.tenantId)).map((p) => p.projectId)
          : [];
        const affectedScopes = [{}, ...allProjects.map((projectId) => ({ projectId }))];
        const grantedBy = principal.kind === 'human' ? principal.userId : 'admin';

        const bindingActor = securityAudit ? await resolveCallerActorMeta(principal) : null;
        await assertIamImpactAllowed({
          callerPrincipal: principal,
          requiredAdminPermission: PERMISSIONS.IAM_USERS_MANAGE,
          pdp,
          docs,
          users,
          roles,
          roleBindings,
          projectMemberships,
          policyRevisions,
          pluginCatalog: rbacPluginCatalog,
          audit: securityAudit,
          targetUser: target,
          ownerOperation: target.isOwner ? 'remove-system-owner-binding' : undefined,
          affectedUserIds: [target.userId],
          affectedScopes,
          directRoles,
          expectedPolicyRevision: request.body?.expectedPolicyRevision,
          mutate: docs
            ? async (tx) => {
                // Prevent demoting the final active org admin when removing `org-admin` / `system:owner`
                const removingAdmin =
                  target.status === 'active' &&
                  (currentRoleIds.has(BUILTIN_ROLE_IDS.ORG_ADMIN) ||
                    currentRoleIds.has(BUILTIN_ROLE_IDS.SYSTEM_OWNER)) &&
                  !nextSet.has(BUILTIN_ROLE_IDS.ORG_ADMIN) &&
                  !nextSet.has(BUILTIN_ROLE_IDS.SYSTEM_OWNER);
                if (removingAdmin) {
                  const orgBindings = await roleBindings.listBindingsByTenant(principal.tenantId, {
                    scopeType: 'organization',
                    tx,
                  });
                  const adminUserIds = new Set(
                    orgBindings
                      .filter(
                        (b) =>
                          b.roleId === BUILTIN_ROLE_IDS.ORG_ADMIN ||
                          b.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER,
                      )
                      .map((b) => b.userId),
                  );
                  let otherActiveAdmins = 0;
                  for (const uid of adminUserIds) {
                    if (uid === target.userId) {
                      continue;
                    }
                    const candidate = await users.getById(uid, tx);
                    if (candidate?.status === 'active') {
                      otherActiveAdmins += 1;
                    }
                  }
                  if (otherActiveAdmins === 0) {
                    throw new GatewayAuthError(
                      'KB_AUTH_LAST_ADMIN',
                      'Cannot demote the last active organization administrator.',
                    );
                  }
                }
                const txLegacyBindings = (
                  await roleBindings.listBindingsForUser(principal.tenantId, target.userId, {
                    scopeType: 'organization',
                    includeLegacyFallback: false,
                    tx,
                  })
                ).filter(
                  (b) =>
                    b.originType === 'system' &&
                    b.originRef === 'migration:adr-0063' &&
                    b.roleId !== BUILTIN_ROLE_IDS.SYSTEM_OWNER,
                );
                for (const legacyBinding of txLegacyBindings) {
                  await roleBindings.removeById(principal.tenantId, legacyBinding.bindingId, {
                    tx,
                    bumpRevision: false,
                  });
                }
                const deletedMemberships = memberships
                  ? await tx.deleteMany<BaseDocument & { userId: string; tenantId: string }>(
                      'memberships',
                      {
                        $and: [
                          { userId: { $eq: target.userId } },
                          { tenantId: { $eq: principal.tenantId } },
                        ],
                      },
                    )
                  : 0;
                await roleBindings.setManualRolesForScope(
                  {
                    tenantId: principal.tenantId,
                    scopeType: 'organization',
                    userId: target.userId,
                    roleIds: normalizedRoleIds,
                    grantedBy,
                  },
                  { tx },
                );
                if (
                  (txLegacyBindings.length > 0 || deletedMemberships > 0) &&
                  policyRevisions
                ) {
                  await policyRevisions.bumpRevision(principal.tenantId, {
                    tx,
                    deferPublish: true,
                  });
                }
                if (securityAudit && bindingActor) {
                  await securityAudit.append(
                    {
                      tenantId: principal.tenantId,
                      action: 'rbac.binding.updated',
                      ...bindingActor,
                      targetType: 'user',
                      targetId: target.userId,
                      targetLabel: target.displayName || target.email || target.userId,
                      outcome: 'allow',
                      requestId: String(request.id),
                      details: {
                        scope: 'organization',
                        diff: computePermissionDiff([...currentRoleIds], normalizedRoleIds),
                      },
                    },
                    { tx },
                  );
                }
              }
            : undefined,
        });

        if (!docs) {
          for (const legacyBinding of legacyMigratedBindings) {
            await roleBindings.removeById(principal.tenantId, legacyBinding.bindingId, {
              bumpRevision: false,
            });
          }
          if (memberships) {
            await memberships.removeMembership(target.userId, principal.tenantId);
          }
          await roleBindings.setManualRolesForScope({
            tenantId: principal.tenantId,
            scopeType: 'organization',
            userId: target.userId,
            roleIds: normalizedRoleIds,
            grantedBy,
          });
          if (
            (legacyMigratedBindings.length > 0 || legacyMembershipRows.length > 0) &&
            policyRevisions
          ) {
            await policyRevisions.bumpRevision(principal.tenantId);
          }
          if (securityAudit && bindingActor) {
            await securityAudit.append({
              tenantId: principal.tenantId,
              action: 'rbac.binding.updated',
              ...bindingActor,
              targetType: 'user',
              targetId: target.userId,
              targetLabel: target.displayName || target.email || target.userId,
              outcome: 'allow',
              requestId: String(request.id),
              details: {
                scope: 'organization',
                diff: computePermissionDiff([...currentRoleIds], normalizedRoleIds),
              },
            });
          }
        }

        pdp.clearCaches();
        return reply.send({ ok: true, roleIds: normalizedRoleIds });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });
  }

  // ── DELETE /auth/users/:id (`S-400.1`) ──────────────────────────────────────
  const handleDeleteUser = async (
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
  ) => {
    const principal = await resolveCallerPrincipal(request, reply);
    if (!principal) {
      return;
    }
    if (!checkCsrf(request, reply)) {
      return;
    }

    try {
      assertMinimumAssurance(principal, 'browser-operator');
      const target = await users.getById(request.params.id);
      if (!target || target.tenantId !== principal.tenantId) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'User not found.',
            correlationId: String(request.id),
          }),
        });
      }

      await assertOwnerMutationAllowed(principal, target, 'delete', {
        audit: securityAudit,
        users,
      });

      const decision = await pdp.authorize({
        principal,
        action: PERMISSIONS.USERS_WRITE,
        resource: { type: 'user', targetUserId: target.userId, scope: 'organization' },
        minimumAssurance: 'browser-operator',
      });
      if (!decision.allow) {
        return sendAuthError(reply, 403, PERMISSIONS.USERS_WRITE);
      }

      if (docs && policyRevisions) {
        await deleteUserAtomically({
          docs,
          users,
          sessions,
          apiTokens,
          policyRevisions,
          tenantId: principal.tenantId,
          userId: target.userId,
          audit: securityAudit,
          actorId: principal.kind === 'human' ? principal.userId : undefined,
          onBeforeCommitTx: roleBindings
            ? async (tx) => {
                await roleBindings.removeAllForUser(principal.tenantId, target.userId, {
                  tx,
                  bumpRevision: false,
                });
              }
            : undefined,
        });
      } else {
        await users.setStatus(target.userId, 'disabled');
        await sessions.revokeAllUserSessions(target.userId);
        await apiTokens.revokeAllForUser(target.userId);
        if (roleBindings) {
          await roleBindings.removeAllForUser(principal.tenantId, target.userId);
        }
        if (policyRevisions) {
          await policyRevisions.bumpRevision(principal.tenantId);
        }
      }
      pdp.clearCaches();
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof GatewayAuthError) {
        return sendGatewayAuthError(request, reply, err);
      }
      throw err;
    }
  };

  app.delete<{ Params: { id: string } }>('/auth/users/:id', {
    schema: { tags: ['RBAC'], summary: 'Disable and detach a non-Owner user account' },
    config: { authScope: 'organization' },
  }, handleDeleteUser);

  app.post<{ Params: { id: string } }>('/auth/users/:id/delete', {
    schema: { tags: ['RBAC'], summary: 'Disable and detach a non-Owner user account' },
    config: { authScope: 'organization' },
  }, handleDeleteUser);

  // ── External Identity Link / Unlink (`/auth/users/:id/identities*`, `S-400.1`, `S-400.8`) ──
  if (userIdentities) {
    app.get<{ Params: { id: string } }>('/auth/users/:id/identities', {
      schema: { tags: ['RBAC'], summary: 'List external identities linked to a user' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      const isSelf = principal.kind === 'human' && principal.userId === request.params.id;
      if (!isSelf) {
        const decision = await pdp.authorize({
          principal,
          action: PERMISSIONS.USERS_READ,
          resource: { type: 'user', targetUserId: request.params.id, scope: 'organization' },
        });
        if (!decision.allow) {
          return sendAuthError(reply, 403, PERMISSIONS.USERS_READ);
        }
      }
      const target = await users.getById(request.params.id);
      if (!target || target.tenantId !== principal.tenantId) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'User not found.',
            correlationId: String(request.id),
          }),
        });
      }
      const list = await userIdentities.listByUser(principal.tenantId, target.userId);
      return reply.send({ identities: list });
    });

    app.post<{
      Params: { id: string };
      Body: {
        linkProofToken?: string;
        providerNamespaceId?: string;
        providerId?: string;
        externalId?: string;
        email?: string;
        username?: string;
      };
    }>('/auth/users/:id/identities', {
      schema: { tags: ['RBAC'], summary: 'Link a verified external identity to the authenticated user account' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      try {
        assertMinimumAssurance(principal, 'browser-operator');
        const target = await users.getById(request.params.id);
        if (!target || target.tenantId !== principal.tenantId) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: 'User not found.',
              correlationId: String(request.id),
            }),
          });
        }

        await assertOwnerMutationAllowed(principal, target, 'external-identity-link', {
          audit: securityAudit,
          users,
        });

        const isSelf = principal.kind === 'human' && principal.userId === target.userId;
        if (!isSelf) {
          throw new GatewayAuthError(
            'KB_AUTH_FORBIDDEN',
            'Only the account owner may link an external identity to their own account.',
          );
        }

        const body = (request.body ?? {}) as Record<string, unknown>;
        for (const forbiddenField of [
          'providerNamespaceId',
          'providerId',
          'externalId',
          'email',
          'username',
        ]) {
          if (body[forbiddenField] !== undefined) {
            throw new GatewayAuthError(
              'KB_RUNTIME_INPUT_INVALID',
              `Raw unverified field "${forbiddenField}" is not accepted; complete the OAuth link flow to obtain a linkProofToken.`,
              { details: { field: forbiddenField } },
            );
          }
        }

        const linkProofToken =
          typeof body.linkProofToken === 'string' ? body.linkProofToken.trim() : '';
        if (!linkProofToken) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            'linkProofToken is required to link an external identity.',
            { details: { field: 'linkProofToken' } },
          );
        }

        if (!kv) {
          throw new GatewayAuthError(
            'KB_AUTH_INVALID_CREDENTIALS',
            'External identity link proof store is unavailable.',
          );
        }

        const proofKey = `${IDENTITY_LINK_PROOF_KV_PREFIX}${hashLinkProofToken(linkProofToken)}`;
        const proof = await kv.get<IdentityLinkProofRecord>(proofKey);
        if (!proof) {
          throw new GatewayAuthError(
            'KB_AUTH_INVALID_CREDENTIALS',
            'External identity link proof is invalid or has already been used.',
          );
        }
        const consumed = await kv.delete(proofKey);
        if (!consumed) {
          throw new GatewayAuthError(
            'KB_AUTH_INVALID_CREDENTIALS',
            'External identity link proof has already been consumed.',
          );
        }
        if (proof.expiresAt <= Date.now()) {
          throw new GatewayAuthError(
            'KB_AUTH_INVALID_CREDENTIALS',
            'External identity link proof has expired.',
          );
        }
        if (
          proof.tenantId !== principal.tenantId ||
          proof.userId !== target.userId ||
          !principal.sessionFamilyId ||
          proof.familyId !== principal.sessionFamilyId
        ) {
          throw new GatewayAuthError(
            'KB_AUTH_FORBIDDEN',
            'External identity link proof does not match the active user session.',
          );
        }

        const existingSubject = await userIdentities.findByExternalSubject(
          principal.tenantId,
          proof.providerNamespaceId,
          proof.externalId,
        );
        if (existingSubject && existingSubject.userId !== target.userId) {
          throw new GatewayAuthError(
            'KB_AUTH_IDENTITY_CONFLICT',
            'External identity is already linked to another user account.',
            { httpStatus: 409 },
          );
        }

        const linked = await userIdentities.create({
          tenantId: principal.tenantId,
          userId: target.userId,
          providerNamespaceId: proof.providerNamespaceId,
          providerId: proof.providerId,
          externalId: proof.externalId,
          ...(proof.externalEmail ? { externalEmail: proof.externalEmail } : {}),
          ...(proof.externalUsername ? { externalUsername: proof.externalUsername } : {}),
        });
        return reply.code(201).send({ identity: linked });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });

    app.delete<{ Params: { id: string; identityId: string } }>(
      '/auth/users/:id/identities/:identityId',
      {
        schema: { tags: ['RBAC'], summary: 'Unlink an external identity from a user account' },
        config: { authScope: 'organization' },
      },
      async (request, reply) => {
        const principal = await resolveCallerPrincipal(request, reply);
        if (!principal) {
          return;
        }
        if (!checkCsrf(request, reply)) {
          return;
        }

        try {
          assertMinimumAssurance(principal, 'browser-operator');
          const existingIdentity = await userIdentities.findById(
            principal.tenantId,
            request.params.identityId,
          );
          if (!existingIdentity) {
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
                message: 'Identity binding not found.',
                correlationId: String(request.id),
              }),
            });
          }

          const target = await users.getById(request.params.id);
          if (!target || target.tenantId !== principal.tenantId) {
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
                message: 'User not found.',
                correlationId: String(request.id),
              }),
            });
          }

          if (existingIdentity.userId !== target.userId) {
            const actualOwner = await users.getById(existingIdentity.userId);
            if (actualOwner?.isOwner === true) {
              await assertOwnerMutationAllowed(principal, actualOwner, 'external-identity-unlink', {
                audit: securityAudit,
                users,
              });
            }
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
                message: 'Identity binding not found.',
                correlationId: String(request.id),
              }),
            });
          }

          await assertOwnerMutationAllowed(principal, target, 'external-identity-unlink', {
            audit: securityAudit,
            users,
          });

          const isSelf = principal.kind === 'human' && principal.userId === target.userId;
          if (!isSelf) {
            const decision = await pdp.authorize({
              principal,
              action: PERMISSIONS.USERS_WRITE,
              resource: { type: 'user', targetUserId: target.userId, scope: 'organization' },
              minimumAssurance: 'browser-operator',
            });
            if (!decision.allow) {
              return sendAuthError(reply, 403, PERMISSIONS.USERS_WRITE);
            }
          }

          const removed = await userIdentities.unlinkIdentity(
            principal.tenantId,
            request.params.identityId,
            { userId: target.userId },
          );
          if (!removed) {
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
                message: 'Identity binding not found.',
                correlationId: String(request.id),
              }),
            });
          }
          if (policyRevisions) {
            await policyRevisions.bumpRevision(principal.tenantId);
          }
          pdp.clearCaches();
          return reply.send({ ok: true });
        } catch (err) {
          if (err instanceof GatewayAuthError) {
            return sendGatewayAuthError(request, reply, err);
          }
          throw err;
        }
      },
    );
  }

  // ── Dynamic Auth Provider Configuration (`PUT /api/v1/admin/auth/providers`, `S-398.10`, `S-399.8`) ──
  if (setProviders && providerDeps) {
    app.put<{ Body: { providers?: ProvidersConfig } }>('/api/v1/admin/auth/providers', {
      schema: { tags: ['RBAC'], summary: 'Verify and activate auth provider configuration (Owner reauthenticated only)' },
      config: { authScope: 'organization' },
    }, async (request, reply) => {
      const principal = await resolveCallerPrincipal(request, reply);
      if (!principal) {
        return;
      }
      if (!checkCsrf(request, reply)) {
        return;
      }

      try {
        await assertOwnerMutationAllowed(principal, null, 'auth-provider-trust', {
          audit: securityAudit,
          users,
        });

        const currentRegistry = getProviders();
        const activation = await activateIdentityProviders(
          request.body?.providers,
          { ...providerDeps, tenantId: principal.tenantId },
          {
            platformRoot,
            callerPrincipal: principal,
            requireOwnerReauthenticated: true,
            users,
            fallbackRegistry: currentRegistry,
            packagePolicy: adapterPackagePolicy,
            authProviderInstances,
            audit: securityAudit,
          },
        );

        if (!activation.ok) {
          if (activation.error instanceof GatewayAuthError) {
            return sendGatewayAuthError(request, reply, activation.error);
          }
          return reply.code(422).send({
            ok: false,
            error: createErrorEnvelope('KB_ADAPTER_MANIFEST_LOAD', {
              message: activation.error.message,
              correlationId: String(request.id),
            }),
          });
        }

        setProviders(activation.registry);
        if (policyRevisions) {
          await policyRevisions.bumpRevision(principal.tenantId);
        }
        pdp.clearCaches();
        return reply.send({
          ok: true,
          providers: activation.registry.listPublicDescriptors({ tenantId: principal.tenantId }),
        });
      } catch (err) {
        if (err instanceof GatewayAuthError) {
          return sendGatewayAuthError(request, reply, err);
        }
        throw err;
      }
    });
  }
}
