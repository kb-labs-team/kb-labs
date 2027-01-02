/**
 * @module @kb-labs/host-app/project-ownership
 *
 * Authoritative project-to-tenant ownership verification (`ADR-0077`, `S-508.4`).
 *
 * Explicit rules by deployment mode:
 * - Local mode (`!authEnabled`): tenant must be `'local'` and project must not be deleted.
 * - Single-tenant secured (`authEnabled && !multiTenantHost`): tenant must match
 *   `bootstrapTenantId`, RBAC membership store must be ready, and project must not be
 *   marked deleted. Existing single-tenant registry records without a per-project
 *   access document are permitted once bound to `bootstrapTenantId`.
 * - Multi-tenant secured (`authEnabled && multiTenantHost`): RBAC membership store must
 *   be ready, project must not be deleted, and ownership must be affirmatively established
 *   either by explicit `project.tenantId === tenantId` or a non-null `projectAccess` record.
 */

export interface ProjectOwnershipRecord {
  readonly project: {
    readonly id: string;
    readonly tenantId?: unknown;
  };
}

export interface ProjectAccessOwnershipRecord {
  readonly deleted?: boolean;
}

export interface ProjectOwnershipContext {
  readonly authEnabled: boolean;
  readonly multiTenantHost: boolean;
  readonly bootstrapTenantId?: string;
  readonly getProjectById: (projectId: string) => Promise<ProjectOwnershipRecord | null | undefined>;
  readonly getProjectAccess?: (
    tenantId: string,
    projectId: string,
  ) => Promise<ProjectAccessOwnershipRecord | null | undefined>;
}

export async function verifyTenantProjectOwnership(
  ctx: ProjectOwnershipContext,
  tenantId: string,
  projectId: string,
): Promise<boolean> {
  const normalizedTenant = typeof tenantId === "string" ? tenantId.trim() : "";
  const normalizedProject = typeof projectId === "string" ? projectId.trim() : "";
  if (!normalizedTenant || !normalizedProject) {
    return false;
  }

  const found = await ctx.getProjectById(normalizedProject);
  if (!found) {
    return false;
  }

  const rawExplicitTenant = found.project.tenantId;
  const explicitTenant =
    typeof rawExplicitTenant === "string" && rawExplicitTenant.trim().length > 0
      ? rawExplicitTenant.trim()
      : undefined;
  if (explicitTenant !== undefined && explicitTenant !== normalizedTenant) {
    return false;
  }

  if (!ctx.authEnabled) {
    if (normalizedTenant !== "local") {
      return false;
    }
    if (ctx.getProjectAccess) {
      const access = await ctx.getProjectAccess(normalizedTenant, normalizedProject);
      if (access?.deleted === true) {
        return false;
      }
    }
    return true;
  }

  if (!ctx.multiTenantHost) {
    const bootstrapTenant = ctx.bootstrapTenantId?.trim();
    if (!bootstrapTenant || normalizedTenant !== bootstrapTenant) {
      return false;
    }
    if (!ctx.getProjectAccess) {
      return false;
    }
    const access = await ctx.getProjectAccess(normalizedTenant, normalizedProject);
    if (access?.deleted === true) {
      return false;
    }
    return true;
  }

  // Multi-tenant secured: fail closed unless ownership is affirmatively established.
  if (!ctx.getProjectAccess) {
    return false;
  }
  const access = await ctx.getProjectAccess(normalizedTenant, normalizedProject);
  if (access?.deleted === true) {
    return false;
  }
  if (explicitTenant === normalizedTenant) {
    return true;
  }
  return Boolean(access);
}
