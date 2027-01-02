/**
 * @module @kb-labs/host-app/projects-routes
 *
 * Host-owned `/api/v1/projects` API (stage 6, first slice): the same
 * add/list/show/remove operations as `kb project *`, over HTTP, so Studio can
 * drive the registry without a terminal. Mounted on the gateway as
 * {@link HostRoutes} (`@kb-labs/gateway-app`), after the gateway's global auth
 * hooks — this module adds no authentication of its own.
 *
 * Trust note: any request the gateway already authenticates (a machine Bearer
 * token, or — when `host.auth` is on — a user session) may add any filesystem
 * path readable by the host process to the registry. That is the same trust
 * boundary `kb project add` has always had (a local shell can register any
 * path); this endpoint does not add a path allow-list on top of it, and it
 * must not be treated as safe to expose beyond the existing host.auth model.
 *
 * Response shape mirrors the REST API's envelope (`{ ok: true, data }` /
 * `{ ok: false, error }`) so Studio's existing HTTP client and error mapper
 * handle it unchanged; `error` is the unified envelope (ADR-0049).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
  type ProjectEntry,
  type ProjectRuntimeInfo,
  type ProjectRuntimeState,
  type ProjectSummary,
  type ProjectView,
} from "@kb-labs/core-contracts";
import {
  addProject,
  assertCloudSyncAllowed,
  isAllowedCloudMetadataSyncPath,
  isProjectExecutionResidency,
  isProjectRegistryError,
  projectErrorEnvelope,
  showProject,
  toProjectSummary,
} from "@kb-labs/core-project-registry";
import { createErrorEnvelope, ErrorEnvelopeError, type IDocumentDatabase } from "@kb-labs/core-platform";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import type { HostRoutes } from "@kb-labs/gateway-app";
import {
  GatewayAuthError,
  assertIamImpactAllowed,
  assertOwnerMutationAllowed,
  extractCallerActorId,
  type AutomationGrantsStore,
  type AutomationTriggerKind,
  type DirectRoleImpactDescriptor,
  type PolicyRevisionsStore,
  type ProjectMembershipsStore,
  type ProjectVisibility,
  type RbacPluginCatalogStore,
  type RoleBindingsStore,
  type RoleRecord,
  type RolesStore,
  type SecurityAuditStore,
  type SessionsStore,
  type UnifiedPolicyDecisionPoint,
  type User,
  type UsersStore,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";

const COOKIE_ACCESS = "kb_access";
const COOKIE_CSRF = "kb_csrf";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { pickNativeFolder } from "./native-folder-picker.js";
import { verifyTenantProjectOwnership } from "./project-ownership.js";
import type { ProjectRuntimeManager } from "./project-runtime/manager.js";
import { ProjectRuntimeError } from "./project-runtime/errors.js";

export interface HostRbacDeps {
  readonly pdp: UnifiedPolicyDecisionPoint;
  readonly docs?: IDocumentDatabase;
  readonly users: UsersStore;
  readonly sessions?: SessionsStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly projectMemberships: ProjectMembershipsStore;
  readonly automationGrants?: AutomationGrantsStore;
  readonly rbacPluginCatalog?: RbacPluginCatalogStore;
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly securityAudit?: SecurityAuditStore;
  readonly bootstrapTenantId: string;
}

export interface ProjectsRoutesOptions {
  registry: IProjectRegistry;
  manager: ProjectRuntimeManager;
  /** Injectable for tests; production opens a native chooser on the Host machine. */
  pickFolder?: () => Promise<string | null>;
  authEnabled?: boolean;
  multiTenantHost?: boolean;
  getRbac?: () => HostRbacDeps | undefined;
}

export function buildHostPrincipalFromRequest(
  request: FastifyRequest,
  fallbackTenantId = "default",
): AuthenticatedPrincipal {
  const reqWithAuth = request as FastifyRequest & {
    principal?: AuthenticatedPrincipal;
    authContext?: AuthContext;
  };
  if (reqWithAuth.principal) {
    return reqWithAuth.principal;
  }
  const auth = reqWithAuth.authContext;
  if (auth?.source === "api-token") {
    return {
      kind: "pat",
      tokenId: auth.tokenId ?? auth.userId,
      ownerUserId: auth.userId,
      tenantId: auth.namespaceId,
      allowedProjectIds: auth.patAllowedProjectIds ?? null,
      allowedPermissions: auth.patAllowedPermissions ?? null,
      assurance: "none",
    };
  }
  const isSecured =
    process.env.KB_SECURED_MODE === "true" ||
    process.env.KB_TOPOLOGY === "secured";
  const isLocalGatewayPrincipal =
    !isSecured &&
    (!auth ||
      (auth.type === "machine" &&
        auth.userId === "local-admin" &&
        auth.namespaceId === "local" &&
        !auth.tokenId));
  if (isLocalGatewayPrincipal) {
    return {
      kind: "local",
      principalId: "local-admin",
      userId: "local-admin",
      tenantId: auth?.namespaceId ?? fallbackTenantId,
      assurance: "owner-reauthenticated",
    };
  }
  if (!auth) {
    return {
      kind: "machine",
      machineId: "",
      tenantId: fallbackTenantId,
      allowedPermissions: [],
    };
  }
  if (auth.source === "proxy-session") {
    return {
      kind: "proxy-session",
      userId: auth.userId,
      providerNamespaceId: `${auth.namespaceId}:proxy`,
      tenantId: auth.namespaceId,
      assurance: "none",
    };
  }
  if (auth.type === "machine") {
    return {
      kind: "machine",
      machineId: auth.userId,
      tenantId: auth.namespaceId,
      ...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
      ...(auth.projectId ? { projectId: auth.projectId } : {}),
      allowedPermissions: auth.permissions,
    };
  }
  return {
    kind: "human",
    userId: auth.userId,
    ...(auth.tokenId ? { tokenId: auth.tokenId } : {}),
    tenantId: auth.namespaceId,
    source:
      auth.source === "browser-session"
        ? "browser-session"
        : auth.source === "recovery-session"
          ? "recovery-session"
          : "cli-session",
    assurance:
      auth.assurance ??
      (auth.source === "browser-session" ? "browser-operator" : "human-session"),
  };
}

function parseCookieHeaderValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) {
      continue;
    }
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function checkCookieCsrfIfPresent(request: FastifyRequest, reply: FastifyReply): boolean {
  const cookieHeader = typeof request.headers.cookie === "string" ? request.headers.cookie : undefined;
  const hasAccessCookie = Boolean(parseCookieHeaderValue(cookieHeader, COOKIE_ACCESS));
  if (!hasAccessCookie) {
    return true;
  }
  const csrfCookie = parseCookieHeaderValue(cookieHeader, COOKIE_CSRF);
  const csrfHeader = request.headers["x-csrf-token"];
  const csrfValue = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
  if (!csrfCookie || !csrfValue || csrfCookie !== csrfValue) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: "csrf" },
        message: "CSRF token missing or mismatched.",
      }),
    );
    return false;
  }
  return true;
}

function sendHostGatewayAuthError(reply: FastifyReply, error: GatewayAuthError): FastifyReply {
  switch (error.code) {
    case "KB_AUTH_FORBIDDEN": {
      const permission =
        typeof error.details?.permission === "string"
          ? error.details.permission
          : typeof error.details?.minimumAssurance === "string"
            ? error.details.minimumAssurance
            : "rbac";
      return reply.code(error.httpStatus).send({
        ok: false,
        error: createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission },
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
        }),
      });
    }
    case "KB_AUTH_OWNER_PROTECTED":
    case "KB_AUTH_PRIVILEGE_ESCALATION":
    case "KB_AUTH_PROJECT_SCOPE_REQUIRED":
    case "KB_AUTH_RECOVERY_INVALID":
    case "KB_AUTH_IDENTITY_CONFLICT":
      return reply.code(error.httpStatus).send({
        ok: false,
        error: createErrorEnvelope(error.code, {
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
        }),
      });
    default: {
      const field = typeof error.details?.field === "string" ? error.details.field : undefined;
      return reply.code(error.httpStatus).send({
        ok: false,
        error: createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
          ...(field ? { details: { field } } : {}),
          message: error.message,
          ...(error.hint ? { hint: error.hint } : {}),
        }),
      });
    }
  }
}

/** `stopped` for a registered project the manager has no entry for. */
function runtimeInfoFor(
  manager: ProjectRuntimeManager,
  projectId: string,
): ProjectRuntimeInfo {
  const runtime = manager
    .status()
    .runtimes.find((candidate) => candidate.projectId === projectId);
  if (!runtime) {
    return { state: "stopped", restarts: 0, keptRunningSchedules: 0 };
  }
  return {
    state: runtime.state as ProjectRuntimeState,
    lastUsedAt: runtime.lastUsedAt,
    restarts: runtime.restarts,
    keptRunningSchedules: runtime.keptRunningSchedules,
  };
}

function toSummaryWithResidency(view: ProjectView): ProjectSummary {
  const summary = toProjectSummary(view);
  return view.project.executionResidency !== undefined
    ? { ...summary, executionResidency: view.project.executionResidency }
    : summary;
}

function toEntry(
  manager: ProjectRuntimeManager,
  summary: ProjectSummary,
): ProjectEntry {
  return { ...summary, runtime: runtimeInfoFor(manager, summary.id) };
}

interface AddProjectBody {
  path?: unknown;
  name?: unknown;
}

interface CreateProjectBody {
  parentPath?: unknown;
  folderName?: unknown;
  name?: unknown;
}

const PROJECT_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function isSafeFolderName(value: string): boolean {
  return value.length > 0 &&
    value !== "." && value !== ".." &&
    Buffer.byteLength(value, "utf8") <= 255 &&
    !/[\\/\u0000-\u001f\u007f-\u009f<>:"|?*]/u.test(value) &&
    !/[ .]$/u.test(value) &&
    !WINDOWS_RESERVED_NAME.test(value);
}

function invalidCreateInput(field: string, message: string) {
  return createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
    message,
    hint: "Correct the project fields and retry.",
    details: { field },
  });
}

function destinationExists() {
  return createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
    message: "The project destination already exists.",
    hint: "Choose a new folder name or connect the existing folder instead.",
    details: { field: "folderName" },
  });
}

function createdDirectoryRecovery(projectPath: string, registered: boolean) {
  return createErrorEnvelope("KB_RUNTIME_COMMAND_FAILED", {
    templateValues: { binary: "kb-host" },
    message: registered
      ? `The project directory ${JSON.stringify(projectPath)} was created and registered, but Studio could not load its entry.`
      : `The project directory ${JSON.stringify(projectPath)} was created, but registration did not finish.`,
    hint: registered
      ? "Refresh Projects; the project may already be listed. Do not retry Create with this folder."
      : "The directory was preserved. Use Connect existing with this path to finish registration, or inspect it before retrying.",
  });
}

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isMissingOrInvalidParentError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error &&
    ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(error.code));
}

/**
 * Builds the `/api/v1/projects` Fastify plugin. The gateway mounts it as
 * {@link HostRoutes} via `GatewayEmbedOptions.hostRoutes`.
 */
export function createProjectsRoutes(
  options: ProjectsRoutesOptions,
): HostRoutes {
  const { registry, manager } = options;
  const pickFolder = options.pickFolder ?? pickNativeFolder;
  const authEnabled = options.authEnabled === true;

  const requestAuth = (request: FastifyRequest): AuthContext | undefined =>
    (request as FastifyRequest & { authContext?: AuthContext }).authContext;

  const hasVerifiedRequestIdentity = (request: FastifyRequest): boolean => {
    const req = request as FastifyRequest & {
      principal?: AuthenticatedPrincipal;
      authContext?: AuthContext;
    };
    return Boolean(req.principal || req.authContext);
  };

  async function canReadProject(request: FastifyRequest, projectId: string): Promise<boolean> {
    const rbac = options.getRbac?.();
    const rawAuth = requestAuth(request);
    if (!authEnabled && !rbac) {
      return true;
    }
    if (authEnabled && !hasVerifiedRequestIdentity(request)) {
      return false;
    }
    const tenantId = rawAuth?.namespaceId ?? rbac?.bootstrapTenantId ?? "default";
    const principal = buildHostPrincipalFromRequest(request, tenantId);
    if (rbac) {
      const decision = await rbac.pdp.authorize({
        principal,
        action: PERMISSIONS.PROJECTS_READ,
        resource: { type: "project", projectId, scope: "project" },
      });
      return decision.allow;
    }
    return rawAuth ? permissionSetAllows(rawAuth.permissions, PERMISSIONS.PROJECTS_READ) : false;
  }

  async function requireAnyProjectPermission(
    request: FastifyRequest,
    reply: FastifyReply,
    permissions: readonly string[],
    projectId?: string,
  ): Promise<boolean> {
    const rbac = options.getRbac?.();
    const rawAuth = requestAuth(request);
    if (!authEnabled && !rbac) {
      return true;
    }
    if (authEnabled && !hasVerifiedRequestIdentity(request)) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_REQUIRED", {
          details: { gatewayUrl: request.url },
          message: "Authentication required.",
        }),
      );
      return false;
    }
    const tenantId = rawAuth?.namespaceId ?? rbac?.bootstrapTenantId ?? "default";
    const principal = buildHostPrincipalFromRequest(request, tenantId);
    if (rbac) {
      for (const permission of permissions) {
        const decision = await rbac.pdp.authorize({
          principal,
          action: permission,
          resource: projectId
            ? { type: "project", projectId, scope: "project" }
            : { type: "project", scope: "organization" },
        });
        if (decision.allow) {
          return true;
        }
      }
      const primary = permissions[0] ?? PERMISSIONS.PROJECTS_WRITE;
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: primary },
          message: projectId
            ? `Caller lacks "${permissions.join('" or "')}" on project "${projectId}".`
            : `Caller lacks "${permissions.join('" or "')}".`,
        }),
      );
      return false;
    }
    if (rawAuth && permissions.some((permission) => permissionSetAllows(rawAuth.permissions, permission))) {
      return true;
    }
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: permissions[0] ?? PERMISSIONS.PROJECTS_WRITE },
      }),
    );
    return false;
  }

  async function requireProjectPermission(
    request: FastifyRequest,
    reply: FastifyReply,
    permission: string,
    projectId?: string,
  ): Promise<boolean> {
    return requireAnyProjectPermission(request, reply, [permission], projectId);
  }

  async function resolveTenantUser(
    rbac: HostRbacDeps,
    tenantId: string,
    identifier: string,
  ): Promise<User | null> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      return null;
    }
    const byId = await rbac.users.getById(trimmed);
    if (byId && byId.tenantId === tenantId) {
      return byId;
    }
    const lower = trimmed.toLowerCase();
    const tenantUsers = await rbac.users.listByTenant(tenantId);
    return (
      tenantUsers.find(
        (u) =>
          u.userId === trimmed ||
          u.email?.toLowerCase() === lower ||
          u.username?.toLowerCase() === lower,
      ) ?? null
    );
  }

  async function resolveProjectRoleRecord(
    rbac: HostRbacDeps,
    tenantId: string,
    roleIdOrSlug: string,
  ): Promise<RoleRecord> {
    const trimmed = roleIdOrSlug.trim();
    const direct = await rbac.roles.getRole(tenantId, trimmed);
    const role =
      direct ??
      (await rbac.roles.listRoles(tenantId)).find(
        (r) => r.roleId === trimmed || r.slug === trimmed,
      ) ??
      null;
    if (!role) {
      throw new GatewayAuthError(
        "KB_RUNTIME_INPUT_INVALID",
        `Unknown project role "${roleIdOrSlug}".`,
        { details: { field: "roleIds" } },
      );
    }
    if (role.scope !== "project") {
      throw new GatewayAuthError(
        "KB_RUNTIME_INPUT_INVALID",
        `Role "${role.roleId}" is organization-scoped and cannot be bound at project scope.`,
        { details: { field: "roleIds" } },
      );
    }
    return role;
  }

  async function buildProjectAccessSnapshot(
    rbac: HostRbacDeps,
    tenantId: string,
    projectId: string,
  ) {
    await rbac.roles.ensureBuiltInRoles(tenantId);
    const [projectAccess, tenantSettings, policyRevision, allRoles, memberships, allBindings, tenantUsers] =
      await Promise.all([
        rbac.projectMemberships.getProjectAccess(tenantId, projectId),
        rbac.projectMemberships.getTenantSettings(tenantId),
        rbac.policyRevisions ? rbac.policyRevisions.getRevision(tenantId) : Promise.resolve(0),
        rbac.roles.listRoles(tenantId),
        rbac.projectMemberships.listProjectMemberships(tenantId, projectId),
        rbac.roleBindings.listBindingsByTenant(tenantId),
        rbac.users.listByTenant(tenantId),
      ]);

    const projectRoles = allRoles.filter((r) => r.scope === "project");
    const roleById = new Map(projectRoles.map((r) => [r.roleId, r]));
    const userById = new Map(tenantUsers.map((u) => [u.userId, u]));
    const membershipByUser = new Map(memberships.map((m) => [m.userId, m]));

    const manualRolesByUser = new Map<string, string[]>();
    const idpRolesByUser = new Map<string, string[]>();
    for (const b of allBindings) {
      if (b.scopeType !== "project" || b.projectId !== projectId) {
        continue;
      }
      const slugOrId = roleById.get(b.roleId)?.slug ?? b.roleId;
      if (b.originType === "idp-sync") {
        const list = idpRolesByUser.get(b.userId) ?? [];
        if (!list.includes(slugOrId)) {
          list.push(slugOrId);
        }
        idpRolesByUser.set(b.userId, list);
      } else {
        const list = manualRolesByUser.get(b.userId) ?? [];
        if (!list.includes(slugOrId)) {
          list.push(slugOrId);
        }
        manualRolesByUser.set(b.userId, list);
      }
    }

    const memberUserIds = new Set<string>([
      ...membershipByUser.keys(),
      ...manualRolesByUser.keys(),
      ...idpRolesByUser.keys(),
    ]);

    const members = [...memberUserIds].map((uid) => {
      const u = userById.get(uid);
      const m = membershipByUser.get(uid);
      const manualRoles = manualRolesByUser.get(uid) ?? [];
      const idpRoles = idpRolesByUser.get(uid) ?? [];
      return {
        userId: uid,
        ...(u?.email ? { email: u.email } : {}),
        ...(u?.username ? { username: u.username } : {}),
        ...(u?.displayName ? { displayName: u.displayName } : {}),
        ...(u?.isOwner ? { isOwner: true } : {}),
        mode: m?.mode ?? ("inherit" as const),
        blockIdpSync: Boolean(m?.blockIdpSync),
        roleIds: manualRoles,
        ...(idpRoles.length > 0 ? { idpRoleIds: idpRoles } : {}),
      };
    });

    return {
      projectId,
      visibility: (projectAccess?.visibility ?? "organization") as ProjectVisibility,
      defaultProjectRoleId: tenantSettings.defaultProjectRoleId,
      policyRevision,
      roles: projectRoles,
      members,
    };
  }

  interface MemberMutationPatch {
    readonly rawUserId: string;
    readonly mode: "inherit" | "explicit";
    readonly roleIds: readonly string[];
    readonly blockIdpSync: boolean;
  }

  async function applyProjectAccessMutation(
    request: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
    payload: {
      readonly visibility?: ProjectVisibility;
      readonly patches: readonly MemberMutationPatch[];
      readonly expectedPolicyRevision?: number;
    },
  ) {
    if (!checkCookieCsrfIfPresent(request, reply)) {
      return reply;
    }
    const rbac = options.getRbac?.();
    if (!rbac) {
      return sendEnvelope(
        reply,
        createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
          message: "Project RBAC stores are not initialized on this host.",
        }),
      );
    }

    try {
      await showProject(registry, projectId);
    } catch (error) {
      return sendEnvelope(reply, projectErrorEnvelope(error));
    }

    if (authEnabled && !hasVerifiedRequestIdentity(request)) {
      return sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_REQUIRED", {
          details: { gatewayUrl: request.url },
          message: "Authentication required.",
        }),
      );
    }
    const rawAuth = requestAuth(request);
    const tenantId = rawAuth?.namespaceId ?? rbac.bootstrapTenantId;
    const callerPrincipal = buildHostPrincipalFromRequest(request, tenantId);
    const actorId = extractCallerActorId(callerPrincipal);

    try {
      await rbac.roles.ensureBuiltInRoles(tenantId);
      const currentProjectAccess = await rbac.projectMemberships.getProjectAccess(tenantId, projectId);
      const currentVisibility: ProjectVisibility = currentProjectAccess?.visibility ?? "organization";
      const visibilityChanging =
        payload.visibility !== undefined && payload.visibility !== currentVisibility;

      const resolvedPatches: Array<{
        user: User;
        mode: "inherit" | "explicit";
        roles: RoleRecord[];
        blockIdpSync: boolean;
      }> = [];

      for (const patch of payload.patches) {
        const user = await resolveTenantUser(rbac, tenantId, patch.rawUserId);
        if (!user) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: `User "${patch.rawUserId}" was not found in this organization.`,
            }),
          });
        }
        if (user.isOwner) {
          await assertOwnerMutationAllowed(callerPrincipal, user, "iam-mutation", {
            audit: rbac.securityAudit,
            users: rbac.users,
          });
        }
        const resolvedRoles: RoleRecord[] = [];
        const seenRoleIds = new Set<string>();
        for (const r of patch.roleIds) {
          const role = await resolveProjectRoleRecord(rbac, tenantId, r);
          if (!seenRoleIds.has(role.roleId)) {
            seenRoleIds.add(role.roleId);
            resolvedRoles.push(role);
          }
        }
        resolvedPatches.push({
          user,
          mode: patch.mode,
          roles: resolvedRoles,
          blockIdpSync: patch.blockIdpSync,
        });
      }

      const directRoles: DirectRoleImpactDescriptor[] = [];
      const affectedUserIdSet = new Set<string>();

      const allTenantBindings = await rbac.roleBindings.listBindingsByTenant(tenantId);
      for (const rp of resolvedPatches) {
        affectedUserIdSet.add(rp.user.userId);
        const existingManualRoleIds = [
          ...new Set(
            allTenantBindings
              .filter(
                (b) =>
                  b.userId === rp.user.userId &&
                  b.scopeType === "project" &&
                  b.projectId === projectId &&
                  (b.originType === "manual" || b.originType === "system"),
              )
              .map((b) => b.roleId),
          ),
        ];
        const nextRoleIds = new Set(rp.roles.map((r) => r.roleId));
        for (const r of rp.roles) {
          if (!existingManualRoleIds.includes(r.roleId)) {
            directRoles.push({
              roleId: r.roleId,
              scope: "project",
              projectIds: [projectId],
              newPermissions: r.permissions,
            });
          }
        }
        for (const oldRoleId of existingManualRoleIds) {
          if (!nextRoleIds.has(oldRoleId)) {
            const oldRole = await rbac.roles.getRole(tenantId, oldRoleId);
            if (oldRole) {
              directRoles.push({
                roleId: oldRole.roleId,
                scope: "project",
                projectIds: [projectId],
                oldPermissions: oldRole.permissions,
              });
            }
          }
        }
      }

      if (visibilityChanging) {
        const tenantSettings = await rbac.projectMemberships.getTenantSettings(tenantId);
        const allRoles = await rbac.roles.listRoles(tenantId);
        const defaultRole =
          (await rbac.roles.getRole(tenantId, tenantSettings.defaultProjectRoleId)) ??
          allRoles.find(
            (r) =>
              r.roleId === tenantSettings.defaultProjectRoleId ||
              r.slug === tenantSettings.defaultProjectRoleId,
          );
        if (defaultRole) {
          directRoles.push({
            roleId: defaultRole.roleId,
            scope: "project",
            projectIds: [projectId],
            ...(payload.visibility === "organization"
              ? { newPermissions: defaultRole.permissions }
              : { oldPermissions: defaultRole.permissions }),
          });
        }
        const tenantUsers = await rbac.users.listByTenant(tenantId);
        for (const u of tenantUsers) {
          if (u.status === "active" && !u.isOwner) {
            affectedUserIdSet.add(u.userId);
          }
        }
      }

      const runWrites = async (
        tx?: Parameters<NonNullable<Parameters<typeof assertIamImpactAllowed>[0]["mutate"]>>[0],
      ) => {
        if (payload.visibility !== undefined && visibilityChanging) {
          await rbac.projectMemberships.setProjectVisibility(
            tenantId,
            projectId,
            payload.visibility,
            { ...(tx ? { tx } : {}), bumpRevision: false },
          );
        }
        for (const rp of resolvedPatches) {
          await rbac.projectMemberships.setMembership(
            {
              tenantId,
              projectId,
              userId: rp.user.userId,
              mode: rp.mode,
              blockIdpSync: rp.blockIdpSync,
              updatedBy: actorId,
            },
            { ...(tx ? { tx } : {}), bumpRevision: false },
          );
          await rbac.roleBindings.setManualRolesForScope(
            {
              tenantId,
              scopeType: "project",
              projectId,
              userId: rp.user.userId,
              roleIds: rp.roles.map((r) => r.roleId),
              grantedBy: actorId,
            },
            { ...(tx ? { tx } : {}), bumpRevision: false },
          );
        }
        if (rbac.policyRevisions && (visibilityChanging || resolvedPatches.length > 0)) {
          await rbac.policyRevisions.bumpRevision(tenantId, {
            ...(tx ? { tx } : {}),
            deferPublish: Boolean(tx),
          });
        }
        if (rbac.securityAudit && (visibilityChanging || resolvedPatches.length > 0)) {
          const actorType =
            callerPrincipal.kind === "local"
              ? "local"
              : callerPrincipal.kind === "human" ||
                  callerPrincipal.kind === "proxy-session" ||
                  callerPrincipal.kind === "pat"
                ? "user"
                : callerPrincipal.kind === "automation"
                  ? "automation"
                  : "machine";
          if (visibilityChanging && payload.visibility !== undefined) {
            await rbac.securityAudit.append(
              {
                tenantId,
                projectId,
                action: "rbac.project_membership.updated",
                actorId,
                actorType,
                targetType: "project",
                targetId: projectId,
                outcome: "allow",
                requestId: String(request.id),
                source: "host",
                details: { visibility: payload.visibility },
              },
              tx ? { tx } : {},
            );
          }
          for (const rp of resolvedPatches) {
            await rbac.securityAudit.append(
              {
                tenantId,
                projectId,
                action: "rbac.project_membership.updated",
                actorId,
                actorType,
                targetType: "project-membership",
                targetId: rp.user.userId,
                targetLabel: rp.user.displayName || rp.user.email || rp.user.userId,
                outcome: "allow",
                requestId: String(request.id),
                source: "host",
                details: {
                  mode: rp.mode,
                  roleIds: rp.roles.map((r) => r.roleId),
                  blockIdpSync: rp.blockIdpSync,
                },
              },
              tx ? { tx } : {},
            );
          }
        }
      };

      await assertIamImpactAllowed({
        callerPrincipal,
        requiredAdminPermission: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
        authoritativeScope: { projectId },
        pdp: rbac.pdp,
        docs: rbac.docs,
        users: rbac.users,
        roles: rbac.roles,
        roleBindings: rbac.roleBindings,
        projectMemberships: rbac.projectMemberships,
        policyRevisions: rbac.policyRevisions,
        pluginCatalog: rbac.rbacPluginCatalog,
        audit: rbac.securityAudit,
        affectedUserIds: [...affectedUserIdSet],
        affectedScopes: [{ projectId }],
        directRoles,
        expectedPolicyRevision: payload.expectedPolicyRevision,
        mutate: rbac.docs ? async (tx) => runWrites(tx) : undefined,
      });

      if (!rbac.docs) {
        await runWrites();
      }

      rbac.pdp.clearCaches();
      const snapshot = await buildProjectAccessSnapshot(rbac, tenantId, projectId);
      return sendData(reply, snapshot);
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        return sendHostGatewayAuthError(reply, error);
      }
      throw error;
    }
  }

  return async function projectsRoutes(app: FastifyInstance) {
    app.post("/api/v1/projects/pick-folder", async (request, reply) => {
      if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_WRITE))) {
        return reply;
      }
      try {
        return sendData(reply, { path: await pickFolder() });
      } catch {
        return sendEnvelope(reply, createErrorEnvelope("KB_HOST_FOLDER_PICKER_UNAVAILABLE"));
      }
    });

    app.get("/api/v1/projects", async (request, reply) => {
      const { projects } = await registry.list();
      const visible: ProjectSummary[] = [];
      for (const view of projects) {
        const summary = toSummaryWithResidency(view);
        if (await canReadProject(request, summary.id)) {
          visible.push(summary);
        }
      }
      return sendData(reply, visible.map((summary) => toEntry(manager, summary)));
    });

    app.get<{ Params: { id: string } }>(
      "/api/v1/projects/:id",
      async (request, reply) => {
        try {
          const summary = toSummaryWithResidency(await registry.get(request.params.id));
          if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_READ, summary.id))) {
            return reply;
          }
          return sendData(reply, toEntry(manager, summary));
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.patch<{ Params: { projectId: string }; Body: { executionResidency?: unknown } }>(
      "/api/v1/projects/:projectId/execution-residency",
      async (request, reply) => {
        if (!checkCookieCsrfIfPresent(request, reply)) {
          return reply;
        }
        const { projectId } = request.params;
        if (
          !(await requireAnyProjectPermission(
            request,
            reply,
            [PERMISSIONS.PROJECTS_WRITE, PERMISSIONS.PLATFORM_SETTINGS_WRITE],
            projectId,
          ))
        ) {
          return reply;
        }
        const executionResidency = request.body?.executionResidency;
        if (executionResidency !== null && !isProjectExecutionResidency(executionResidency)) {
          return sendEnvelope(
            reply,
            invalidBody("executionResidency", 'must be "local-only", "prefer-local", "prefer-cloud", or null'),
          );
        }
        if (typeof registry.setExecutionResidency !== "function") {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_CONFIG_CONFLICT", {
              templateValues: { path: "projects.json" },
              message: "The active project registry does not support updating execution residency.",
            }),
          );
        }
        try {
          await registry.setExecutionResidency(projectId, executionResidency);
          return sendData(reply, { projectId, executionResidency });
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Params: { projectId: string }; Body: { paths?: unknown } }>(
      "/api/v1/projects/:projectId/cloud-sync/filter",
      async (request, reply) => {
        const { projectId } = request.params;
        if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_READ, projectId))) {
          return reply;
        }
        const rawPaths = request.body?.paths;
        if (
          !Array.isArray(rawPaths) ||
          rawPaths.some((entry) => typeof entry !== "string")
        ) {
          return sendEnvelope(
            reply,
            invalidBody("paths", "must be an array of strings"),
          );
        }
        try {
          const { project } = await registry.getById(projectId);
          assertCloudSyncAllowed(project);
          const allowedPaths: string[] = [];
          const excludedPaths: string[] = [];
          for (const candidate of rawPaths as string[]) {
            if (isAllowedCloudMetadataSyncPath(candidate)) {
              allowedPaths.push(candidate);
            } else {
              excludedPaths.push(candidate);
            }
          }
          return sendData(reply, { projectId, allowedPaths, excludedPaths });
        } catch (error) {
          if (error instanceof ErrorEnvelopeError) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope("KB_CONFIG_CONFLICT", {
                details: { path: `projects/${projectId}/executionResidency` },
                message: error.envelope.message,
              }),
            });
          }
          if (isProjectRegistryError(error)) {
            return sendEnvelope(reply, projectErrorEnvelope(error));
          }
          throw error;
        }
      },
    );

    // ── Project Access & Membership Policy (`S-401.2`, `S-401.3`, `S-401.5`, `S-401.7`) ──
    if (options.authEnabled !== false) {
    app.get<{ Params: { projectId: string } }>(
      "/api/v1/projects/:projectId/access",
      async (request, reply) => {
        const { projectId } = request.params;
        try {
          await showProject(registry, projectId);
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
        const rbac = options.getRbac?.();
        if (!rbac) {
          return sendData(reply, {
            projectId,
            visibility: "organization",
            members: [],
          });
        }
        if (authEnabled && !hasVerifiedRequestIdentity(request)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const rawAuth = requestAuth(request);
        const tenantId = rawAuth?.namespaceId ?? rbac.bootstrapTenantId;
        const principal = buildHostPrincipalFromRequest(request, tenantId);
        const [canRead, canManage] = await Promise.all([
          rbac.pdp.authorize({
            principal,
            action: PERMISSIONS.PROJECTS_READ,
            resource: { type: "project", projectId, scope: "project" },
          }),
          rbac.pdp.authorize({
            principal,
            action: PERMISSIONS.PROJECT_MEMBERS_MANAGE,
            resource: { type: "project", projectId, scope: "project" },
          }),
        ]);
        if (!canRead.allow && !canManage.allow) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: PERMISSIONS.PROJECTS_READ },
              message: `Caller lacks access to project "${projectId}".`,
            }),
          );
        }
        const snapshot = await buildProjectAccessSnapshot(rbac, tenantId, projectId);
        return sendData(reply, snapshot);
      },
    );

    interface PutProjectAccessBody {
      visibility?: unknown;
      userId?: unknown;
      email?: unknown;
      mode?: unknown;
      roleIds?: unknown;
      blockIdpSync?: unknown;
      members?: unknown;
      expectedPolicyRevision?: unknown;
    }

    const handlePutProjectAccess = async (
      request: FastifyRequest<{ Params: { projectId: string }; Body: PutProjectAccessBody }>,
      reply: FastifyReply,
    ) => {
      const body = request.body ?? {};
      let visibility: ProjectVisibility | undefined;
      if (body.visibility !== undefined) {
        if (body.visibility !== "organization" && body.visibility !== "private") {
          return sendEnvelope(reply, invalidBody("visibility", 'must be "organization" or "private"'));
        }
        visibility = body.visibility;
      }

      const patches: MemberMutationPatch[] = [];
      const singleTarget =
        typeof body.userId === "string" && body.userId.trim() !== ""
          ? body.userId.trim()
          : typeof body.email === "string" && body.email.trim() !== ""
            ? body.email.trim()
            : undefined;

      if (singleTarget !== undefined) {
        const mode =
          body.mode === "inherit" || body.mode === "explicit"
            ? body.mode
            : "explicit";
        const roleIds = Array.isArray(body.roleIds)
          ? body.roleIds.map((r) => String(r))
          : [];
        const blockIdpSync =
          typeof body.blockIdpSync === "boolean"
            ? body.blockIdpSync
            : mode === "explicit" && roleIds.length === 0;
        patches.push({
          rawUserId: singleTarget,
          mode,
          roleIds,
          blockIdpSync,
        });
      } else if (Array.isArray(body.members)) {
        for (const item of body.members) {
          if (!item || typeof item !== "object") {
            continue;
          }
          const rec = item as Record<string, unknown>;
          const uid = typeof rec.userId === "string" ? rec.userId.trim() : "";
          if (!uid) {
            continue;
          }
          const mode = rec.mode === "inherit" ? "inherit" : "explicit";
          const roleIds = Array.isArray(rec.roleIds)
            ? rec.roleIds.map((r) => String(r))
            : [];
          const blockIdpSync =
            typeof rec.blockIdpSync === "boolean"
              ? rec.blockIdpSync
              : mode === "explicit" && roleIds.length === 0;
          patches.push({
            rawUserId: uid,
            mode,
            roleIds,
            blockIdpSync,
          });
        }
      }

      const expectedPolicyRevision =
        typeof body.expectedPolicyRevision === "number" ? body.expectedPolicyRevision : undefined;

      return applyProjectAccessMutation(request, reply, request.params.projectId, {
        visibility,
        patches,
        expectedPolicyRevision,
      });
    };

    app.put<{ Params: { projectId: string }; Body: PutProjectAccessBody }>(
      "/api/v1/projects/:projectId/access",
      handlePutProjectAccess,
    );

    app.put<{ Params: { projectId: string }; Body: PutProjectAccessBody }>(
      "/api/v1/projects/:projectId/access/members",
      handlePutProjectAccess,
    );

    app.post<{
      Params: { projectId: string; userId: string };
      Body: { expectedPolicyRevision?: number };
    }>("/api/v1/projects/:projectId/access/members/:userId/exclude", async (request, reply) => {
      return applyProjectAccessMutation(request, reply, request.params.projectId, {
        patches: [
          {
            rawUserId: request.params.userId,
            mode: "explicit",
            roleIds: [],
            blockIdpSync: true,
          },
        ],
        expectedPolicyRevision: request.body?.expectedPolicyRevision,
      });
    });

    app.post<{
      Params: { projectId: string };
      Body: { userId?: string; expectedPolicyRevision?: number };
    }>("/api/v1/projects/:projectId/access/exclude", async (request, reply) => {
      const targetUserId = request.body?.userId?.trim();
      if (!targetUserId) {
        return sendEnvelope(reply, invalidBody("userId", "must be a non-empty string"));
      }
      return applyProjectAccessMutation(request, reply, request.params.projectId, {
        patches: [
          {
            rawUserId: targetUserId,
            mode: "explicit",
            roleIds: [],
            blockIdpSync: true,
          },
        ],
        expectedPolicyRevision: request.body?.expectedPolicyRevision,
      });
    });

    app.post<{
      Params: { projectId: string; userId: string };
      Body: { expectedPolicyRevision?: number };
    }>(
      "/api/v1/projects/:projectId/access/members/:userId/restore-inheritance",
      async (request, reply) => {
        return applyProjectAccessMutation(request, reply, request.params.projectId, {
          patches: [
            {
              rawUserId: request.params.userId,
              mode: "inherit",
              roleIds: [],
              blockIdpSync: false,
            },
          ],
          expectedPolicyRevision: request.body?.expectedPolicyRevision,
        });
      },
    );

    app.post<{
      Params: { projectId: string };
      Body: { userId?: string; expectedPolicyRevision?: number };
    }>(
      "/api/v1/projects/:projectId/access/restore-inheritance",
      async (request, reply) => {
        const targetUserId = request.body?.userId?.trim();
        if (!targetUserId) {
          return sendEnvelope(reply, invalidBody("userId", "must be a non-empty string"));
        }
        return applyProjectAccessMutation(request, reply, request.params.projectId, {
          patches: [
            {
              rawUserId: targetUserId,
              mode: "inherit",
              roleIds: [],
              blockIdpSync: false,
            },
          ],
          expectedPolicyRevision: request.body?.expectedPolicyRevision,
        });
      },
    );
    }

    // ── Project Automation Grants (`S-400.11`, `S-402.7`, `S-403.7`) ──
    app.get<{ Params: { projectId: string } }>(
      "/api/v1/projects/:projectId/automations/grants",
      async (request, reply) => {
        const { projectId } = request.params;
        try {
          await showProject(registry, projectId);
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
        const rbac = options.getRbac?.();
        if (!rbac?.automationGrants) {
          return sendData(reply, { projectId, grants: [] });
        }
        if (authEnabled && !hasVerifiedRequestIdentity(request)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const rawAuth = requestAuth(request);
        const tenantId = rawAuth?.namespaceId ?? rbac.bootstrapTenantId;
        const principal = buildHostPrincipalFromRequest(request, tenantId);
        const [canReadWf, canManageAuto] = await Promise.all([
          rbac.pdp.authorize({
            principal,
            action: PERMISSIONS.WORKFLOWS_READ,
            resource: { type: "project", projectId, scope: "project" },
          }),
          rbac.pdp.authorize({
            principal,
            action: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
            resource: { type: "project", projectId, scope: "project" },
          }),
        ]);
        if (!canReadWf.allow && !canManageAuto.allow) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE },
            }),
          );
        }
        const grants = await rbac.automationGrants.listByProject(tenantId, projectId);
        return sendData(reply, { projectId, grants });
      },
    );

    app.put<{
      Params: { projectId: string };
      Body: {
        grantId?: string;
        automationId?: string;
        trigger?: AutomationTriggerKind;
        allowedPluginIds?: string[];
        allowedPermissions?: string[];
        expectedPolicyRevision?: number;
      };
    }>("/api/v1/projects/:projectId/automations/grants", async (request, reply) => {
      if (!checkCookieCsrfIfPresent(request, reply)) {
        return reply;
      }
      const { projectId } = request.params;
      try {
        await showProject(registry, projectId);
      } catch (error) {
        return sendEnvelope(reply, projectErrorEnvelope(error));
      }
      const rbac = options.getRbac?.();
      if (!rbac?.automationGrants) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
            message: "Automation grants store is not initialized.",
          }),
        );
      }
      const body = request.body ?? {};
      const automationId = typeof body.automationId === "string" ? body.automationId.trim() : "";
      const trigger = body.trigger;
      if (!automationId || (trigger !== "cron" && trigger !== "webhook")) {
        return sendEnvelope(
          reply,
          invalidBody("automationId", 'automationId and trigger ("cron" | "webhook") are required'),
        );
      }
      const allowedPluginIds = Array.isArray(body.allowedPluginIds)
        ? body.allowedPluginIds.map((id) => String(id))
        : [];
      const allowedPermissions = Array.isArray(body.allowedPermissions)
        ? body.allowedPermissions.map((p) => String(p))
        : [];

      if (authEnabled && !hasVerifiedRequestIdentity(request)) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_REQUIRED", {
            details: { gatewayUrl: request.url },
            message: "Authentication required.",
          }),
        );
      }
      const rawAuth = requestAuth(request);
      const tenantId = rawAuth?.namespaceId ?? rbac.bootstrapTenantId;
      const callerPrincipal = buildHostPrincipalFromRequest(request, tenantId);
      const configuredByUserId = extractCallerActorId(callerPrincipal);

      try {
        const impliedPluginPerms = allowedPluginIds.map((id) => pluginAccessPermissionId(id));
        const existingGrant = await rbac.automationGrants.findByAutomation(
          tenantId,
          projectId,
          automationId,
          trigger,
        );
        if (body.grantId) {
          const byId = await rbac.automationGrants.getGrant(tenantId, body.grantId);
          if (
            (byId &&
              (byId.projectId !== projectId ||
                byId.automationId !== automationId ||
                byId.trigger !== trigger)) ||
            (existingGrant && existingGrant.grantId !== body.grantId)
          ) {
            throw new GatewayAuthError(
              "KB_AUTH_FORBIDDEN",
              "grantId does not match the automation trigger record.",
              { httpStatus: 409 },
            );
          }
        }
        const existingSet = existingGrant
          ? {
              projectId,
              permissions: [
                ...existingGrant.allowedPermissions,
                ...existingGrant.allowedPluginIds.map((id) => pluginAccessPermissionId(id)),
              ],
              allowedPluginIds: existingGrant.allowedPluginIds,
            }
          : null;
        const saved = await assertIamImpactAllowed({
          callerPrincipal,
          requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
          authoritativeScope: { projectId },
          pdp: rbac.pdp,
          docs: rbac.docs,
          users: rbac.users,
          roles: rbac.roles,
          roleBindings: rbac.roleBindings,
          projectMemberships: rbac.projectMemberships,
          policyRevisions: rbac.policyRevisions,
          pluginCatalog: rbac.rbacPluginCatalog,
          audit: rbac.securityAudit,
          existingAutomationGrant: existingSet,
          ...(existingSet ? { removedScopedPermissionSets: [existingSet] } : {}),
          proposedScopedPermissionSets: [
            {
              projectId,
              permissions: [...allowedPermissions, ...impliedPluginPerms],
              allowedPluginIds,
            },
          ],
          expectedPolicyRevision: body.expectedPolicyRevision,
          mutate: rbac.docs
            ? async (tx) => {
                const txExisting = await rbac.automationGrants!.findByAutomation(
                  tenantId,
                  projectId,
                  automationId,
                  trigger,
                  tx,
                );
                if (body.grantId) {
                  const txById = await rbac.automationGrants!.getGrant(tenantId, body.grantId, tx);
                  if (
                    (txById &&
                      (txById.projectId !== projectId ||
                        txById.automationId !== automationId ||
                        txById.trigger !== trigger)) ||
                    (txExisting && txExisting.grantId !== body.grantId)
                  ) {
                    throw new GatewayAuthError(
                      "KB_AUTH_FORBIDDEN",
                      "grantId does not match the automation trigger record.",
                      { httpStatus: 409 },
                    );
                  }
                }
                const sameGrant =
                  (!existingGrant && !txExisting) ||
                  (Boolean(existingGrant && txExisting) &&
                    existingGrant!.grantId === txExisting!.grantId &&
                    existingGrant!.revision === txExisting!.revision);
                if (!sameGrant) {
                  throw new GatewayAuthError(
                    "KB_AUTH_FORBIDDEN",
                    "Automation grant changed concurrently; retry with the latest policy revision.",
                    { httpStatus: 409 },
                  );
                }
                return rbac.automationGrants!.upsertGrant(
                  {
                    ...(body.grantId ? { grantId: body.grantId } : {}),
                    tenantId,
                    projectId,
                    automationId,
                    trigger,
                    allowedPluginIds,
                    allowedPermissions,
                    configuredByUserId,
                  },
                  { tx },
                );
              }
            : undefined,
        });

        const grant =
          saved ??
          (await rbac.automationGrants.upsertGrant({
            ...(body.grantId ? { grantId: body.grantId } : {}),
            tenantId,
            projectId,
            automationId,
            trigger,
            allowedPluginIds,
            allowedPermissions,
            configuredByUserId,
          }));
        rbac.pdp.clearCaches();
        return sendData(reply, { grant });
      } catch (error) {
        if (error instanceof GatewayAuthError) {
          return sendHostGatewayAuthError(reply, error);
        }
        throw error;
      }
    });

    app.delete<{ Params: { projectId: string; grantId: string } }>(
      "/api/v1/projects/:projectId/automations/grants/:grantId",
      async (request, reply) => {
        if (!checkCookieCsrfIfPresent(request, reply)) {
          return reply;
        }
        const { projectId, grantId } = request.params;
        try {
          await showProject(registry, projectId);
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
        const rbac = options.getRbac?.();
        if (!rbac?.automationGrants) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              message: "Automation grant not found.",
            }),
          });
        }
        if (authEnabled && !hasVerifiedRequestIdentity(request)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_REQUIRED", {
              details: { gatewayUrl: request.url },
              message: "Authentication required.",
            }),
          );
        }
        const rawAuth = requestAuth(request);
        const tenantId = rawAuth?.namespaceId ?? rbac.bootstrapTenantId;
        const callerPrincipal = buildHostPrincipalFromRequest(request, tenantId);
        try {
          const existing = await rbac.automationGrants.getGrant(tenantId, grantId);
          if (!existing || existing.projectId !== projectId) {
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
                message: "Automation grant not found.",
              }),
            });
          }
          const existingSet = {
            projectId,
            permissions: [
              ...existing.allowedPermissions,
              ...existing.allowedPluginIds.map((id) => pluginAccessPermissionId(id)),
            ],
            allowedPluginIds: existing.allowedPluginIds,
          };
          await assertIamImpactAllowed({
            callerPrincipal,
            requiredAdminPermission: PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE,
            authoritativeScope: { projectId },
            pdp: rbac.pdp,
            docs: rbac.docs,
            users: rbac.users,
            roles: rbac.roles,
            roleBindings: rbac.roleBindings,
            projectMemberships: rbac.projectMemberships,
            policyRevisions: rbac.policyRevisions,
            pluginCatalog: rbac.rbacPluginCatalog,
            audit: rbac.securityAudit,
            existingAutomationGrant: existingSet,
            removedScopedPermissionSets: [existingSet],
            mutate: rbac.docs
              ? async (tx) => rbac.automationGrants!.deleteGrant(tenantId, grantId, { tx })
              : undefined,
          });
          if (!rbac.docs) {
            await rbac.automationGrants.deleteGrant(tenantId, grantId);
          }
          rbac.pdp.clearCaches();
          return sendData(reply, { deleted: true, grantId });
        } catch (error) {
          if (error instanceof GatewayAuthError) {
            return sendHostGatewayAuthError(reply, error);
          }
          throw error;
        }
      },
    );

    app.post<{ Body: AddProjectBody }>(
      "/api/v1/projects",
      async (request, reply) => {
        if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_WRITE))) {
          return reply;
        }
        const { path, name } = request.body ?? {};
        if (typeof path !== "string" || path.trim() === "") {
          return sendEnvelope(reply, invalidBody("path", "must be a non-empty string"));
        }
        if (name !== undefined && typeof name !== "string") {
          return sendEnvelope(reply, invalidBody("name", "must be a string"));
        }
        try {
          const outcome = await addProject(registry, { path, name });
          const rbac = options.getRbac?.();
          if (rbac) {
            const tenantId = requestAuth(request)?.namespaceId?.trim() || (authEnabled ? rbac.bootstrapTenantId : "local");
            if (!outcome.alreadyExisted) {
              if (tenantId) {
                const existingAccess = await rbac.projectMemberships.getProjectAccess(tenantId, outcome.project.id);
                if (!existingAccess || existingAccess.deleted === true) {
                  await rbac.projectMemberships.setProjectVisibility(tenantId, outcome.project.id, "organization");
                  if (existingAccess?.deleted === true) {
                    rbac.pdp.clearCaches();
                  }
                }
              }
            } else if (authEnabled && tenantId) {
              // Repeated registration of an existing project path MUST NOT grant ownership to a foreign tenant.
              const ownedByCaller = await verifyTenantProjectOwnership(
                {
                  authEnabled: true,
                  multiTenantHost: Boolean(options.multiTenantHost),
                  bootstrapTenantId: rbac.bootstrapTenantId,
                  getProjectById: async () => ({ project: outcome.project }),
                  getProjectAccess: (tId, pId) => rbac.projectMemberships.getProjectAccess(tId, pId),
                },
                tenantId,
                outcome.project.id,
              );
              if (!ownedByCaller) {
                return sendEnvelope(
                  reply,
                  createErrorEnvelope("KB_AUTH_FORBIDDEN", {
                    details: { permission: PERMISSIONS.PROJECTS_WRITE },
                    message: "Project path is already registered to another organization.",
                  }),
                );
              }
            }
          }
          // `status === "planned"` cannot happen: this route never passes `dryRun`.
          const summary = await showProject(registry, outcome.project.id);
          return sendData(reply, { ...toEntry(manager, summary), alreadyExisted: outcome.alreadyExisted }, outcome.alreadyExisted ? 200 : 201);
        } catch (error) {
          return sendEnvelope(reply, projectErrorEnvelope(error));
        }
      },
    );

    app.post<{ Params: { id: string }; Body: { name?: unknown } }>(
      "/api/v1/project-management/:id/rename",
      async (request, reply) => {
        const { name } = request.body ?? {};
        if (typeof name !== "string") {
          return sendEnvelope(reply, invalidBody("name", "must be a string"));
        }
        try {
          const { project } = await registry.getById(request.params.id);
          if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_WRITE, project.id))) {
            return reply;
          }
          await registry.rename(request.params.id, name);
          const summary = await showProject(registry, request.params.id);
          return sendData(reply, toEntry(manager, summary));
        } catch (error) {
          if (isProjectRegistryError(error)) {
            return sendEnvelope(reply, projectErrorEnvelope(error));
          }
          throw error;
        }
      },
    );

    for (const action of ["start", "restart"] as const) {
      app.post<{ Params: { id: string } }>(
        `/api/v1/project-management/:id/${action}`,
        async (request, reply) => {
          try {
            const { project } = await registry.getById(request.params.id);
            if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_WRITE, project.id))) {
              return reply;
            }
            const runtimeProject = {
              id: project.id,
              root: project.path,
              ...(project.registrationId !== undefined ? { registrationId: project.registrationId } : {}),
              ...(project.executionResidency !== undefined
                ? { executionResidency: project.executionResidency }
                : {}),
            };
            if (action === "start") {
              await manager.startProject(runtimeProject);
            } else {
              await manager.restartProject(runtimeProject);
            }
            const summary = await showProject(registry, project.id);
            return sendData(reply, toEntry(manager, summary));
          } catch (error) {
            if (isProjectRegistryError(error)) {
              return sendEnvelope(reply, projectErrorEnvelope(error));
            }
            if (error instanceof ProjectRuntimeError) {
              return sendEnvelope(reply, error.envelope);
            }
            throw error;
          }
        },
      );
    }

    app.post<{ Body: CreateProjectBody }>(
      "/api/v1/projects/create",
      async (request, reply) => {
        if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_WRITE))) {
          return reply;
        }
        const { parentPath, folderName, name } = request.body ?? {};
        if (typeof parentPath !== "string" || parentPath.trim() === "" || !isAbsolute(parentPath)) {
          return sendEnvelope(reply, invalidCreateInput("parentPath", "The parent path must be an absolute path."));
        }
        if (typeof folderName !== "string" || !isSafeFolderName(folderName)) {
          return sendEnvelope(reply, invalidCreateInput(
            "folderName",
            "The folder name must be one valid path component without separators, control characters, reserved device names, or a trailing dot or space (maximum 255 UTF-8 bytes).",
          ));
        }
        if (name !== undefined && (typeof name !== "string" || !PROJECT_ALIAS_PATTERN.test(name))) {
          return sendEnvelope(reply, invalidCreateInput(
            "name",
            "The project name must be a 1–64 character alias starting with a letter or number and containing only letters, numbers, dot, underscore or hyphen.",
          ));
        }

        let canonicalParent: string;
        try {
          canonicalParent = await realpath(parentPath);
          const parentStat = await stat(canonicalParent);
          if (!parentStat.isDirectory()) {
            return sendEnvelope(reply, invalidCreateInput("parentPath", "The parent path must be an existing directory."));
          }
          await access(canonicalParent, fsConstants.W_OK | fsConstants.X_OK);
        } catch (error) {
          if (isMissingOrInvalidParentError(error)) {
            return sendEnvelope(reply, invalidCreateInput(
              "parentPath",
              "The parent path must be an existing directory writable by the Host.",
            ));
          }
          throw error;
        }

        const projectPath = join(canonicalParent, folderName);
        try {
          // Non-recursive mkdir is the exclusive create: never reuses or overwrites a path.
          await mkdir(projectPath, { mode: 0o755 });
        } catch (error) {
          if (isAlreadyExistsError(error)) {
            return sendEnvelope(reply, destinationExists());
          }
          if (isMissingOrInvalidParentError(error)) {
            return sendEnvelope(reply, invalidCreateInput(
              "parentPath",
              "The parent path must be an existing directory writable by the Host.",
            ));
          }
          throw error;
        }

        let outcome;
        try {
          outcome = await addProject(registry, { path: projectPath, name: name as string | undefined });
        } catch (error) {
          if (isProjectRegistryError(error)) {
            if (error.code === "KB_PROJECT_ALREADY_REGISTERED") {
              try {
                const existing = await showProject(registry, projectPath);
                return sendEnvelope(reply, createErrorEnvelope("KB_PROJECT_ALREADY_REGISTERED", {
                  details: { path: projectPath },
                  message: `The created directory ${JSON.stringify(projectPath)} is already registered as ${JSON.stringify(existing.name)}.`,
                  hint: "The directory was preserved. Use Connect existing with its current project name, or choose another folder.",
                }));
              } catch {
                // Continue below with the original typed error and an explicit recovery path.
              }
            }
            const envelope = projectErrorEnvelope(error);
            return sendEnvelope(reply, {
              ...envelope,
              message: `${envelope.message} The newly created directory ${JSON.stringify(projectPath)} remains on disk.`,
              hint: `${envelope.hint} Use Connect existing with this path to finish setup, or inspect it before retrying.`,
            });
          }
          return sendEnvelope(reply, createdDirectoryRecovery(projectPath, false));
        }

        try {
          const rbac = options.getRbac?.();
          if (rbac && !outcome.alreadyExisted) {
            const tenantId = requestAuth(request)?.namespaceId?.trim() || (authEnabled ? rbac.bootstrapTenantId : "local");
            if (tenantId) {
              const existingAccess = await rbac.projectMemberships.getProjectAccess(tenantId, outcome.project.id);
              if (!existingAccess || existingAccess.deleted === true) {
                await rbac.projectMemberships.setProjectVisibility(tenantId, outcome.project.id, "organization");
                if (existingAccess?.deleted === true) {
                  rbac.pdp.clearCaches();
                }
              }
            }
          }
          const summary = await showProject(registry, outcome.project.id);
          return sendData(reply, toEntry(manager, summary), 201);
        } catch {
          // Registration has committed; preserve both the path and its record for a safe retry.
          return sendEnvelope(reply, createdDirectoryRecovery(projectPath, true));
        }
      },
    );

    app.delete<{ Params: { id: string } }>(
      "/api/v1/projects/:id",
      async (request, reply) => {
        try {
          const { project } = await registry.getById(request.params.id);
          if (!(await requireProjectPermission(request, reply, PERMISSIONS.PROJECTS_WRITE, project.id))) {
            return reply;
          }
          const removed = await registry.remove(request.params.id);
          const rbac = options.getRbac?.();
          if (rbac) {
            const rawAuth = requestAuth(request);
            const tenantId = rawAuth?.namespaceId ?? rbac.bootstrapTenantId;
            await rbac.projectMemberships.markProjectDeleted(tenantId, removed.id);
            rbac.pdp.clearCaches();
          }
          return sendData(reply, { id: removed.id });
        } catch (error) {
          if (isProjectRegistryError(error)) {
            return sendEnvelope(reply, projectErrorEnvelope(error));
          }
          throw error;
        }
      },
    );
  };
}
