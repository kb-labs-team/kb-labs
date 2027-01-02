/**
 * @module @kb-labs/host-app/plugins-routes
 *
 * Host-owned `/api/v1/plugins` API (stage 6, second slice): per-project
 * list/enable/disable, over HTTP, so Studio can manage a project's plugins
 * without a terminal. It calls the exact same marketplace operations as `kb
 * marketplace plugins list|enable|disable` (`cli/commands/src/commands/system/marketplace/src/
 * commands/plugins/*`) through {@link MarketplaceClient} — the host's internal
 * loopback address for the co-located marketplace module (ADR-0043), so there
 * is never a second `.kb/marketplace.lock` writer. Mounted on the gateway as
 * {@link HostRoutes} (`@kb-labs/gateway-app`), after the gateway's global auth
 * hooks — this module adds no authentication of its own.
 *
 * Response shape mirrors the REST API's envelope (`{ ok: true, data }` /
 * `{ ok: false, error }`) so Studio's existing HTTP client and error mapper
 * handle it unchanged; `error` is the unified envelope (ADR-0049).
 *
 * The action lives in the request body rather than the URL path (`POST
 * /plugins/enable` not `POST /plugins/:id/enable`), matching the marketplace's
 * own `/packages/enable` convention: plugin ids carry `@` and `/`, which
 * round-trip badly as URL-encoded path segments.
 */

import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { readLocalPluginReview } from "./local-plugin-review.js";
import { readFile, realpath, stat } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
} from "@kb-labs/core-contracts";
import {
  createErrorEnvelope,
  declaredManifestPath,
  isErrorEnvelope,
  normalizeHttpFailure,
  statusForHttpFailure,
  toErrorEnvelope,
  type ActivityService,
  type ErrorEnvelope,
} from "@kb-labs/core-platform";
import {
  extractCallerActorId,
  type PluginDeclaredCapabilityInput,
  type RbacPluginCatalogStore,
  type UnifiedPolicyDecisionPoint,
} from "@kb-labs/gateway-auth";
import { activityIdentity, type AuthContext } from "@kb-labs/gateway-contracts";
import { projectErrorEnvelope, resolveProjectExecutionContext } from "@kb-labs/core-project-registry";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import type { HostRoutes } from "@kb-labs/gateway-app";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { MarketplaceClientError, type MarketplaceClient } from "./marketplace-client.js";
import { trackMarketplaceInstall } from "./marketplace-install-activity.js";
import {
  createPluginEnableProposalService,
  PluginEnableProposalError,
  type PluginCatalogManifestEntry,
  type PluginEnableProposalService,
} from "./plugin-enable-proposals.js";
import { buildHostPrincipalFromRequest } from "./projects-routes.js";

export interface PluginsRbacDeps {
  readonly pdp?: UnifiedPolicyDecisionPoint;
  readonly rbacPluginCatalog?: RbacPluginCatalogStore;
  readonly getCatalogManifests?: () => ReadonlyArray<PluginCatalogManifestEntry>;
  readonly getProjectCatalogManifests?: () => Promise<ReadonlyArray<PluginCatalogManifestEntry>>;
  readonly bootstrapTenantId?: string;
}

export interface PluginsRoutesOptions {
  platformRoot?: string;
  activity?: ActivityService;
  registry: IProjectRegistry;
  marketplace: MarketplaceClient;
  authEnabled?: boolean;
  getRbac?: () => PluginsRbacDeps | undefined;
  /** Optional shared proposal service (allows Host to reconcile Activity Center answers across runtimes). */
  proposalService?: PluginEnableProposalService;
  /** Optional callback to inspect installed plugin manifests for settings metadata. */
  getCatalogManifests?: () => ReadonlyArray<PluginCatalogManifestEntry>;
  /** Optional callback to refresh the Host catalog before syncing RBAC metadata. */
  refreshCatalog?: () => Promise<void>;
}

interface EnableDisableBody {
  projectId?: unknown;
  packageId?: unknown;
}

interface ProposeEnableBody {
  projectId?: unknown;
  packageId?: unknown;
  reason?: unknown;
}

interface InstallBody {
  projectId?: unknown;
  spec?: unknown;
}

interface InstallRegistryBody {
  projectId?: unknown;
  spec?: unknown;
  allowDowngrade?: unknown;
  replaceLink?: unknown;
  expectedCurrentVersion?: unknown;
  expectedPinRevision?: unknown;
}

/** Resolves a registered project id to its absolute path. */
async function resolveProjectRoot(registry: IProjectRegistry, projectId: string): Promise<string> {
  const context = await resolveProjectExecutionContext(registry, projectId);
  return context.projectRoot;
}

/** Marketplace enable/disable throws a plain `Error` for an unknown package id (500). */
function marketplaceErrorEnvelope(error: MarketplaceClientError, plugin?: string): ErrorEnvelope {
  if (plugin !== undefined && error.status === 404) {
    return createErrorEnvelope("KB_PLUGIN_NOT_FOUND", {
      details: { plugin },
      cause: "The package was not found in the Marketplace Registry.",
    });
  }
  try {
    const body: unknown = JSON.parse(error.body);
    if (error.status === 409 && typeof body === "object" && body !== null) {
      const rec = body as { code?: unknown; message?: unknown; hint?: unknown; error?: { code?: unknown; message?: unknown; hint?: unknown } };
      const rawCode = typeof rec.code === "string" ? rec.code : (typeof rec.error?.code === "string" ? rec.error.code : undefined);
      if (rawCode === "KB_CONFLICT") {
        const message = typeof rec.message === "string"
          ? rec.message
          : (typeof rec.error?.message === "string" ? rec.error.message : "The installed package changed since this view was loaded.");
        const hint = typeof rec.hint === "string"
          ? rec.hint
          : (typeof rec.error?.hint === "string" ? rec.error.hint : "Refresh the package state and retry.");
        return createErrorEnvelope("KB_MARKETPLACE_MUTATION_BUSY", { message, hint });
      }
    }
    if (isErrorEnvelope(body)) {
      return body;
    }
    if (typeof body === "object" && body !== null && "error" in body && isErrorEnvelope(body.error)) {
      return body.error;
    }
  } catch {
    // Unstructured upstream bodies are intentionally not forwarded to clients.
  }
  return toErrorEnvelope(new Error("Marketplace request failed."));
}

const REDACTED_LOG_PATTERN = new RegExp(
  `\\b(?:bearer\\s+|(?:${["token", "password", "secret", "authorization"].join("|")})[:=]\\s*)[^\\s,;]+`,
  "gi",
);

function sanitizeLogValue(value: string): string {
  return value.replace(REDACTED_LOG_PATTERN, (match) => {
    const sep = match.search(/[:=\s]/);
    return sep >= 0 ? `${match.slice(0, sep + 1)}[REDACTED]` : "[REDACTED]";
  }).slice(0, 2000);
}

function sendPluginError(
  request: FastifyRequest,
  reply: FastifyReply,
  envelope: ErrorEnvelope,
  error: unknown,
): FastifyReply {
  const correlationId = String(request.id || "");
  const fallbackStatus =
    error instanceof MarketplaceClientError && error.status >= 400 && error.status < 500
      ? error.status
      : 500;
  const result = normalizeHttpFailure(envelope, { correlationId, statusCode: fallbackStatus });
  const statusCode = statusForHttpFailure(result, fallbackStatus);
  if (statusCode >= 500) {
    const isUpstream = error instanceof MarketplaceClientError;
    request.log.error(
      {
        correlationId: result.error.correlationId ?? correlationId,
        errorCode: result.error.code,
        statusCode,
        method: request.method,
        url: request.routeOptions?.url ?? request.url,
        ...(isUpstream
          ? { upstreamStatus: error.status, errorName: error.name }
          : error instanceof Error
            ? {
                errorName: error.name,
                errorMessage: sanitizeLogValue(error.message),
                ...(error.stack ? { stack: sanitizeLogValue(error.stack) } : {}),
              }
            : { errorMessage: sanitizeLogValue(String(error)) }),
      },
      "Plugins route failed",
    );
  }
  return reply.code(statusCode).send(result);
}

function requestAuthContext(request: FastifyRequest): AuthContext | undefined {
  return (request as FastifyRequest & { authContext?: AuthContext }).authContext;
}

function requireString(
  reply: FastifyReply,
  value: unknown,
  field: string,
): value is string {
  if (typeof value !== "string" || value.trim() === "") {
    sendEnvelope(reply, invalidBody(field, "must be a non-empty string"));
    return false;
  }
  return true;
}

function requireProjectScope(
  reply: FastifyReply,
  value: unknown,
  authEnabled: boolean,
): value is string {
  if (typeof value !== "string" || value.trim() === "") {
    if (authEnabled) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_PROJECT_SCOPE_REQUIRED", {
          message: "projectId is required for plugin operations in secured mode.",
        }),
      );
      return false;
    }
    sendEnvelope(reply, invalidBody("projectId", "must be a non-empty string"));
    return false;
  }
  return true;
}

function installResultContainsAuthProvider(result: unknown): boolean {
  if (!result || typeof result !== "object") {
    return false;
  }
  const installed = (result as { installed?: unknown }).installed;
  if (!Array.isArray(installed)) {
    return false;
  }
  return installed.some((entry) => {
    if (!entry || typeof entry !== "object") {
      return false;
    }
    const rec = entry as { primaryKind?: unknown; provides?: unknown };
    return (
      rec.primaryKind === "authProvider" ||
      (Array.isArray(rec.provides) && rec.provides.includes("authProvider"))
    );
  });
}

/** Read inert static manifests for enabled plugins in a single project root. */
export async function readProjectPluginCatalogManifests(
  projectRoot: string,
): Promise<PluginCatalogManifestEntry[]> {
  const lockPath = join(projectRoot, ".kb", "marketplace.lock");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(lockPath, "utf8"));
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !("plugins" in parsed)) {
    return [];
  }
  const plugins = (parsed as { plugins?: unknown }).plugins;
  if (!plugins || typeof plugins !== "object") {
    return [];
  }
  const entries: PluginCatalogManifestEntry[] = [];
  for (const [lockId, rawEntry] of Object.entries(plugins as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== "object") {
      continue;
    }
    const entry = rawEntry as {
      enabled?: unknown;
      link?: unknown;
      resolvedPath?: unknown;
    };
    if (entry.enabled === false) {
      continue;
    }
    const rawDir =
      typeof entry.link === "string" && entry.link.trim()
        ? entry.link.trim()
        : typeof entry.resolvedPath === "string" && entry.resolvedPath.trim()
          ? entry.resolvedPath.trim()
          : undefined;
    if (!rawDir) {
      continue;
    }
    const pluginDir = isAbsolute(rawDir) ? rawDir : resolve(projectRoot, rawDir);
    try {
      const pkg = JSON.parse(await readFile(join(pluginDir, "package.json"), "utf8")) as Record<string, unknown>;
      const manifestField = declaredManifestPath(pkg);
      const manifestFile = manifestField
        ? ([".js", ".mjs", ".cjs"].includes(extname(manifestField))
            ? join(dirname(resolve(pluginDir, manifestField)), "manifest.json")
            : resolve(pluginDir, manifestField))
        : join(pluginDir, "dist", "manifest.json");
      const rawManifest = JSON.parse(await readFile(manifestFile, "utf8")) as Record<string, unknown>;
      if (!rawManifest || typeof rawManifest !== "object") {
        continue;
      }
      const pluginId = typeof rawManifest.id === "string" && rawManifest.id.trim()
        ? rawManifest.id.trim()
        : lockId;
      entries.push({
        pluginId,
        manifest: rawManifest as PluginCatalogManifestEntry["manifest"],
      });
    } catch {
      // Skip unreadable or non-JSON project plugin manifests.
    }
  }
  return entries;
}

/** Collect installed/trusted plugin manifests across all registered projects. */
export async function collectRegisteredProjectPluginManifests(
  registry: IProjectRegistry,
): Promise<PluginCatalogManifestEntry[]> {
  try {
    const { projects } = await registry.list();
    const collected: PluginCatalogManifestEntry[] = [];
    for (const view of projects) {
      const projectPath = view?.project?.path;
      if (!projectPath) {
        continue;
      }
      collected.push(...(await readProjectPluginCatalogManifests(projectPath)));
    }
    return collected;
  } catch {
    return [];
  }
}

export async function syncHostPluginRbacCatalog(
  getRbac: (() => PluginsRbacDeps | undefined) | undefined,
  tenantId: string,
  options?: { throwOnError?: boolean },
): Promise<void> {
  const rbac = getRbac?.();
  if (!rbac?.rbacPluginCatalog || !rbac.getCatalogManifests) {
    return;
  }
  try {
    const platformManifests = rbac.getCatalogManifests();
    const projectManifests = rbac.getProjectCatalogManifests
      ? await rbac.getProjectCatalogManifests()
      : [];
    const byPluginId = new Map<
      string,
      {
        pluginId: string;
        title?: string;
        version?: string;
        permissionsById: Map<string, PluginDeclaredCapabilityInput>;
      }
    >();
    for (const entry of [...platformManifests, ...projectManifests]) {
      let current = byPluginId.get(entry.pluginId);
      if (!current) {
        current = {
          pluginId: entry.pluginId,
          ...(entry.manifest.display?.name ? { title: entry.manifest.display.name } : {}),
          ...(entry.manifest.version ? { version: entry.manifest.version } : {}),
          permissionsById: new Map(),
        };
        byPluginId.set(entry.pluginId, current);
      } else {
        if (!current.title && entry.manifest.display?.name) {
          current.title = entry.manifest.display.name;
        }
        if (!current.version && entry.manifest.version) {
          current.version = entry.manifest.version;
        }
      }
      for (const decl of entry.manifest.rbac?.permissions ?? []) {
        if (decl && typeof decl.id === "string" && typeof decl.title === "string") {
          current.permissionsById.set(decl.id, {
            id: decl.id,
            title: decl.title,
            ...(typeof decl.description === "string" ? { description: decl.description } : {}),
            ...(decl.defaultGrant !== undefined ? { defaultGrant: decl.defaultGrant } : {}),
          });
        }
      }
    }
    const plugins = [...byPluginId.values()].map((item) => ({
      pluginId: item.pluginId,
      ...(item.title ? { title: item.title } : {}),
      ...(item.version ? { version: item.version } : {}),
      rbacPermissions: [...item.permissionsById.values()],
    }));
    // Always sync authoritative plugin list (including empty) so removed plugins clear stale rows.
    await rbac.rbacPluginCatalog.syncInstalledPlugins(tenantId, plugins);
    rbac.pdp?.clearCaches();
  } catch (error) {
    if (options?.throwOnError) {
      throw error;
    }
    // Non-fatal catalog sync
  }
}

/**
 * Builds the `/api/v1/plugins` Fastify plugin. The gateway mounts it as
 * {@link HostRoutes} via `GatewayEmbedOptions.hostRoutes`.
 */
export function createPluginsRoutes(options: PluginsRoutesOptions): HostRoutes {
  const { registry, marketplace, activity } = options;
  const authEnabled = options.authEnabled === true;
  const proposalService = options.proposalService ?? createPluginEnableProposalService({
    activity,
    marketplace,
    authEnabled,
    getRbac: options.getRbac,
    getCatalogManifests: () => options.getRbac?.()?.getCatalogManifests?.() ?? [],
    onPluginEnabled: (tenantId) => syncHostPluginRbacCatalog(options.getRbac, tenantId),
  });

  function installContext(request: FastifyRequest & { authContext?: Parameters<typeof activityIdentity>[0] }, projectId: string) {
    if (!request.authContext) { return undefined; }
    return activityIdentity(request.authContext, projectId);
  }

  async function syncRbacCatalogIfAvailable(tenantId: string): Promise<void> {
    if (options.refreshCatalog) {
      try {
        await options.refreshCatalog();
      } catch {
        // Non-fatal catalog refresh
      }
    }
    await syncHostPluginRbacCatalog(options.getRbac, tenantId);
  }

  async function authorizeProjectPlugins(
    request: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
    requiredPermission: string,
  ): Promise<{ allowed: true; auth?: AuthContext; principal?: AuthenticatedPrincipal } | { allowed: false }> {
    const rawAuth = requestAuthContext(request);
    const hasPrincipal = Boolean(
      (request as FastifyRequest & { principal?: AuthenticatedPrincipal }).principal,
    );
    const rbac = options.getRbac?.();
    if (!authEnabled && !rbac?.pdp) {
      return { allowed: true, auth: rawAuth };
    }
    if (authEnabled && !rawAuth && !hasPrincipal) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_REQUIRED", {
          details: { gatewayUrl: request.url },
          message: "Authenticated project identity is required.",
        }),
      );
      return { allowed: false };
    }
    const tenantId = rawAuth?.namespaceId ?? rbac?.bootstrapTenantId ?? "default";
    const principal = buildHostPrincipalFromRequest(request, tenantId);
    if (rbac?.pdp) {
      const projectsReadDecision = await rbac.pdp.authorize({
        principal,
        action: PERMISSIONS.PROJECTS_READ,
        resource: { type: "project", projectId, scope: "project" },
      });
      if (!projectsReadDecision.allow) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: PERMISSIONS.PROJECTS_READ },
            message: `Caller cannot access project "${projectId}".`,
          }),
        );
        return { allowed: false };
      }
      const decision = await rbac.pdp.authorize({
        principal,
        action: requiredPermission,
        resource: { type: "plugin", projectId, scope: "project" },
      });
      if (!decision.allow) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: requiredPermission },
            message: `Caller lacks "${requiredPermission}" on project "${projectId}".`,
          }),
        );
        return { allowed: false };
      }
      const scoped = await rbac.pdp.enumerateScopedPermissions(principal, { projectId });
      const scopedAuth: AuthContext | undefined = rawAuth
        ? {
            ...rawAuth,
            projectId,
            permissions: [...scoped.permissions],
            policyRevision: scoped.policyRevision,
            ...(scoped.authorityValidUntil !== undefined
              ? { authorityValidUntil: scoped.authorityValidUntil }
              : {}),
          }
        : undefined;
      return { allowed: true, auth: scopedAuth, principal };
    }
    if (!rawAuth) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_REQUIRED", {
          details: { gatewayUrl: request.url },
          message: "Authenticated project identity is required.",
        }),
      );
      return { allowed: false };
    }
    if (!permissionSetAllows(rawAuth.permissions, requiredPermission)) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: requiredPermission },
          message: `Caller lacks "${requiredPermission}" on project "${projectId}".`,
        }),
      );
      return { allowed: false };
    }
    return { allowed: true, auth: rawAuth, principal };
  }

  function isCallerOwnerReauthenticated(
    auth: AuthContext | undefined,
    principal: AuthenticatedPrincipal | undefined,
  ): boolean {
    if (principal?.kind === "pat" || auth?.source === "api-token") {
      return false;
    }
    if (!authEnabled) {
      return true;
    }
    if (principal?.kind === "local") {
      return true;
    }
    if (principal?.kind === "human" && principal.assurance === "owner-reauthenticated") {
      return true;
    }
    return auth?.assurance === "owner-reauthenticated";
  }

  async function setEnabled(
    request: FastifyRequest<{ Body: EnableDisableBody }>,
    reply: FastifyReply,
    enabled: boolean,
  ) {
    const { projectId, packageId } = request.body ?? {};
    if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, packageId, "packageId")) {
      return reply;
    }
    const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
    if (!authz.allowed) {
      return reply;
    }
    try {
      const projectRoot = await resolveProjectRoot(registry, projectId);
      const auth = authz.auth;
      const params = { packageId, scope: "project" as const, projectId, projectRoot };
      await (auth ? marketplace.setEnabled(params, enabled, auth) : marketplace.setEnabled(params, enabled));
      await syncRbacCatalogIfAvailable(auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default");
      return sendData(reply, { id: packageId, enabled, scope: "project" });
    } catch (error) {
      if (error instanceof MarketplaceClientError) {
        return sendPluginError(request, reply, marketplaceErrorEnvelope(error, packageId), error);
      }
      return sendPluginError(request, reply, projectErrorEnvelope(error), error);
    }
  }

  return async function pluginsRoutes(app: FastifyInstance) {
    app.get<{ Querystring: { projectId?: string } }>(
      "/api/v1/plugins",
      async (request, reply) => {
        const { projectId } = request.query;
        if (!requireProjectScope(reply, projectId, authEnabled)) {
          return reply;
        }
        const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_READ);
        if (!authz.allowed) {
          return reply;
        }
        try {
          const projectRoot = await resolveProjectRoot(registry, projectId);
          // A development checkout can own both roles. Its shared lock belongs
          // to the platform (S-179.36). Never promote a project write to it.
          const shared = options.platformRoot && await realpath(options.platformRoot) === projectRoot;
          const params = shared
            ? { kind: "plugin", scope: "platform" as const }
            : { kind: "plugin", scope: "project" as const, projectRoot };
          const auth = authz.auth;
          const data = await (auth
            ? marketplace.listPackages(params, auth)
            : marketplace.listPackages(params));
          const catalogManifests = options.getCatalogManifests?.() ?? options.getRbac?.()?.getCatalogManifests?.() ?? [];
          const manifestById = new Map(catalogManifests.map((m) => [m.pluginId, m.manifest]));
          const callerPerms = auth?.permissions;
          const entries = (Array.isArray(data.entries) ? data.entries : []).map((entry) => {
            const pkg = entry as { id?: string };
            const manifest = pkg.id ? (manifestById.get(pkg.id) as {
              configSection?: string;
              settings?: { schema?: unknown; userOverridable?: readonly string[] };
              studio?: {
                pages?: ReadonlyArray<{ id: string }>;
                settings?: { pageId: string; query?: Record<string, string> };
              };
            } | undefined) : undefined;
            if (!manifest || !pkg.id) {
              return entry;
            }
            const hasAccess = !authEnabled || (callerPerms ? permissionSetAllows(callerPerms, pluginAccessPermissionId(pkg.id), pkg.id) : false);
            const canEditProject = !authEnabled || (hasAccess && Boolean(callerPerms && permissionSetAllows(callerPerms, PERMISSIONS.PLUGINS_WRITE, pkg.id)));
            const hasUserOverridable = Boolean(manifest.settings?.userOverridable?.length);
            const canEditUser = hasAccess && hasUserOverridable;
            const customRef = manifest.studio?.settings;
            const hasValidCustomPage = Boolean(
              customRef?.pageId && manifest.studio?.pages?.some((p) => p.id === customRef.pageId),
            );
            const hasSchema = Boolean(manifest.configSection && manifest.settings?.schema);
            if (!hasValidCustomPage && !hasSchema) {
              return entry;
            }
            return {
              ...entry,
              settingsMeta: {
                mode: hasValidCustomPage ? "custom" : "schema",
                ...(hasValidCustomPage && customRef ? { pageId: customRef.pageId, ...(customRef.query ? { query: customRef.query } : {}) } : {}),
                ...(hasSchema ? { configSection: manifest.configSection, hasUserOverridable } : {}),
                canEditProject,
                canEditUser,
              },
            };
          });
          return sendData(reply, entries);
        } catch (error) {
          if (error instanceof MarketplaceClientError) {
            return sendPluginError(request, reply, marketplaceErrorEnvelope(error), error);
          }
          return sendPluginError(request, reply, projectErrorEnvelope(error), error);
        }
      },
    );

    app.post<{ Body: EnableDisableBody }>(
      "/api/v1/plugins/enable",
      (request, reply) => setEnabled(request, reply, true),
    );

    app.post<{ Body: EnableDisableBody }>(
      "/api/v1/plugins/disable",
      (request, reply) => setEnabled(request, reply, false),
    );

    app.post<{ Body: ProposeEnableBody }>(
      "/api/v1/plugins/propose-enable",
      async (request, reply) => {
        const { projectId, packageId, reason } = request.body ?? {};
        if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, packageId, "packageId")) {
          return reply;
        }
        const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_READ);
        if (!authz.allowed) {
          return reply;
        }
        try {
          const projectRoot = await resolveProjectRoot(registry, projectId);
          const sharedPlatformScope = Boolean(
            options.platformRoot && (await realpath(options.platformRoot)) === projectRoot,
          );
          const auth = authz.auth;
          const tenantId = auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default";
          const requestedByActorId = (
            authz.principal
              ? extractCallerActorId(authz.principal)
              : auth?.source === "api-token"
                ? (auth.tokenId?.trim() && auth.userId.trim()
                    ? `pat:${auth.tokenId.trim()}:${auth.userId.trim()}`
                    : "")
                : auth?.userId?.trim() ?? (!authEnabled ? "local-admin" : "")
          ).trim();
          if (!requestedByActorId) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_AUTH_REQUIRED", {
                details: { gatewayUrl: request.url },
                message: "Authenticated caller identity is required.",
              }),
            );
          }
          // Explicitly pass only verified fields; never forward caller-supplied permissions/capabilities/summary.
          const proposal = await proposalService.proposePluginEnable({
            projectId,
            projectRoot,
            packageId,
            tenantId,
            requestedByActorId,
            reason: typeof reason === "string" ? reason : undefined,
            auth,
            sharedPlatformScope,
          });
          return sendData(
            reply,
            {
              proposalId: proposal.proposalId,
              activityId: proposal.activityId,
              interactionId: proposal.interactionId,
              packageId: proposal.packageId,
              status: proposal.status,
              summary: proposal.summary,
            },
            201,
          );
        } catch (error) {
          if (error instanceof PluginEnableProposalError) {
            return reply.code(error.statusCode).send({ ok: false, error: error.envelope });
          }
          if (error instanceof MarketplaceClientError) {
            return sendPluginError(request, reply, marketplaceErrorEnvelope(error, packageId), error);
          }
          return sendPluginError(request, reply, projectErrorEnvelope(error), error);
        }
      },
    );

    app.post<{ Body: InstallBody & { kind?: unknown } }>("/api/v1/plugins/install", async (request, reply) => {
      const { projectId, spec, kind } = request.body ?? {};
      if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, spec, "spec")) {
        return reply;
      }
      const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
      if (!authz.allowed) {
        return reply;
      }
      if (kind === "authProvider" && !isCallerOwnerReauthenticated(authz.auth, authz.principal)) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "owner-reauthenticated" },
            message: "Installing or replacing an authProvider adapter requires an owner-reauthenticated session.",
          }),
        );
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const auth = authz.auth;
        const bodyObj = (request.body ?? {}) as Record<string, unknown>;
        const params = {
          specs: [spec],
          scope: "project" as const,
          projectId,
          projectRoot,
          ...(bodyObj.currentPermissions !== undefined ? { currentPermissions: bodyObj.currentPermissions } : {}),
          ...(bodyObj.nextPermissions !== undefined ? { nextPermissions: bodyObj.nextPermissions } : {}),
          ...(bodyObj.permissionApproval && typeof bodyObj.permissionApproval === "object"
            ? { permissionApproval: bodyObj.permissionApproval as { approved: boolean; permissionsFingerprint: string; targetDigest?: string; canonicalId?: string; scope?: string; projectId?: string } }
            : {}),
        };
        const result = await trackMarketplaceInstall(activity, installContext(request, projectId), spec,
          () => (auth ? marketplace.installPackages(params, auth) : marketplace.installPackages(params)));
        if (installResultContainsAuthProvider(result) && !isCallerOwnerReauthenticated(auth, authz.principal)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "owner-reauthenticated" },
              message: "Installing or replacing an authProvider adapter requires an owner-reauthenticated session.",
            }),
          );
        }
        await syncRbacCatalogIfAvailable(auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default");
        return sendData(reply, result, 201);
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendPluginError(request, reply, marketplaceErrorEnvelope(error, spec), error);
        }
        return sendPluginError(request, reply, projectErrorEnvelope(error), error);
      }
    });

    app.get<{ Querystring: { projectId?: string; slug?: string } }>(
      "/api/v1/plugins/local-review", async (request, reply) => {
        if (authEnabled || process.env.KB_SECURED_MODE === "true" || process.env.KB_TOPOLOGY === "secured") {
          return sendEnvelope(reply, createErrorEnvelope("KB_AUTH_FORBIDDEN", { details: { permission: "local topology" } }));
        }
        const { projectId, slug } = request.query;
        if (!requireProjectScope(reply, projectId, authEnabled)) {return reply;}
        if (!slug || !/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) {
          return sendEnvelope(reply, invalidBody("slug", "expected a local plugin folder name"));
        }
        const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
        if (!authz.allowed) {return reply;}
        try {
          const projectRoot = await resolveProjectRoot(registry, projectId);
          const shared = options.platformRoot && await realpath(options.platformRoot) === projectRoot;
          const review = !shared && await readLocalPluginReview(projectRoot, slug);
          if (!review) {
            return sendEnvelope(reply, createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
              details: { route: "/api/v1/plugins/local-review" },
              message: "No built local Studio plugin was found in the selected project.",
            }));
          }
          const { entries } = await marketplace.listPackages({ scope: "project", projectRoot }, authz.auth);
          const existing = entries.find(entry => entry.id === review.id);
          if (existing && (existing.source !== "local" || !existing.link || !existing.enabled ||
            resolve(projectRoot, existing.link) !== review.path)) {
            return sendEnvelope(reply, invalidBody("slug", "another project package already uses this identity"));
          }
          reply.header("Cache-Control", "no-store");
          return sendData(reply, { ...review, linked: Boolean(existing) });
        } catch (error) {
          return sendPluginError(request, reply, projectErrorEnvelope(error), error);
        }
      },
    );

    app.post<{ Body: { projectId?: unknown; path?: unknown } }>("/api/v1/plugins/link", async (request, reply) => {
      if (process.env.KB_SECURED_MODE === "true" || process.env.KB_TOPOLOGY === "secured") {
        return sendPluginError(
          request,
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "local topology" },
            message: "Linking local folders is only available in local topology.",
            hint: "Publish the package to a signed Registry and install it from there.",
          }),
          undefined,
        );
      }
      const { projectId, path: pkgPath } = request.body ?? {};
      if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, pkgPath, "path")) {
        return reply;
      }
      const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
      if (!authz.allowed) {
        return reply;
      }
      let resolvedPkgPath: string;
      try {
        resolvedPkgPath = await realpath(pkgPath.trim());
        const stats = await stat(resolvedPkgPath);
        if (!stats.isDirectory()) {
          return sendPluginError(
            request,
            reply,
            createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
              details: { field: "path" },
              message: `Local package path "${pkgPath}" is not a directory.`,
            }),
            undefined,
          );
        }
      } catch (fsErr) {
        return sendPluginError(
          request,
          reply,
          createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
            details: { route: "/api/v1/plugins/link" },
            message: `Local package path "${pkgPath}" was not found or is inaccessible.`,
          }),
          fsErr,
        );
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const auth = authz.auth;
        const params = { path: resolvedPkgPath, scope: "project" as const, projectId, projectRoot, external: true };
        const result = auth
          ? await marketplace.linkPackage(params, auth)
          : await marketplace.linkPackage(params);
        await syncRbacCatalogIfAvailable(auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default");
        return sendData(reply, result, 201);
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          if (error.status === 404) {
            return sendPluginError(
              request,
              reply,
              createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
                details: { route: "/api/v1/plugins/link" },
                message: `Local package path "${pkgPath}" was not found or is missing package.json.`,
              }),
              error,
            );
          }
          return sendPluginError(request, reply, marketplaceErrorEnvelope(error, pkgPath), error);
        }
        return sendPluginError(request, reply, projectErrorEnvelope(error), error);
      }
    });

    app.post<{ Body: Record<string, unknown> }>("/api/v1/plugins/plan", async (request, reply) => {
      const bodyObj = (request.body ?? {}) as Record<string, unknown>;
      const { projectId, canonicalId } = bodyObj;
      if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, canonicalId, "canonicalId")) {
        return reply;
      }
      const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_READ);
      if (!authz.allowed) {
        return reply;
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const auth = authz.auth;
        const params = {
          canonicalId,
          ...(typeof bodyObj.kind === "string" ? { kind: bodyObj.kind } : {}),
          scope: "project" as const,
          projectId,
          projectRoot,
          ...(typeof bodyObj.source === "string" ? { source: bodyObj.source } : {}),
          ...(typeof bodyObj.targetVersion === "string" ? { targetVersion: bodyObj.targetVersion } : {}),
          ...(typeof bodyObj.targetDigest === "string" ? { targetDigest: bodyObj.targetDigest } : {}),
          ...(bodyObj.currentPermissions !== undefined ? { currentPermissions: bodyObj.currentPermissions } : {}),
          ...(bodyObj.nextPermissions !== undefined ? { nextPermissions: bodyObj.nextPermissions } : {}),
        };
        const result = await (auth ? marketplace.planPackage(params, auth) : marketplace.planPackage(params));
        const payload = (result && typeof result === "object" && "data" in result)
          ? (result as { data: unknown }).data
          : result;
        return sendData(reply, payload);
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendPluginError(request, reply, marketplaceErrorEnvelope(error, canonicalId), error);
        }
        return sendPluginError(request, reply, projectErrorEnvelope(error), error);
      }
    });

    app.post<{ Body: InstallRegistryBody & { kind?: unknown } }>("/api/v1/plugins/install-from-registry", async (request, reply) => {
      const { projectId, spec, kind } = request.body ?? {};
      if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, spec, "spec")) {
        return reply;
      }
      const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
      if (!authz.allowed) {
        return reply;
      }
      if (kind === "authProvider" && !isCallerOwnerReauthenticated(authz.auth, authz.principal)) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "owner-reauthenticated" },
            message: "Installing or replacing an authProvider adapter requires an owner-reauthenticated session.",
          }),
        );
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const auth = authz.auth;
        const bodyObj = (request.body ?? {}) as Record<string, unknown>;
        const params = {
          spec,
          scope: "project" as const,
          projectId,
          projectRoot,
          ...(bodyObj.allowDowngrade === true ? { allowDowngrade: true } : {}),
          ...(bodyObj.replaceLink === true ? { replaceLink: true } : {}),
          ...(typeof bodyObj.expectedCurrentVersion === "string" && bodyObj.expectedCurrentVersion.length > 0
            ? { expectedCurrentVersion: bodyObj.expectedCurrentVersion }
            : {}),
          ...(typeof bodyObj.expectedPinRevision === "string" && bodyObj.expectedPinRevision.length > 0
            ? { expectedPinRevision: bodyObj.expectedPinRevision }
            : {}),
          ...(bodyObj.currentPermissions !== undefined ? { currentPermissions: bodyObj.currentPermissions } : {}),
          ...(bodyObj.nextPermissions !== undefined ? { nextPermissions: bodyObj.nextPermissions } : {}),
          ...(bodyObj.permissionApproval && typeof bodyObj.permissionApproval === "object"
            ? { permissionApproval: bodyObj.permissionApproval as { approved: boolean; permissionsFingerprint: string; targetDigest?: string; canonicalId?: string; scope?: string; projectId?: string } }
            : {}),
        };
        const result = await trackMarketplaceInstall(activity, installContext(request, projectId), spec,
          () => (auth ? marketplace.installRegistryPackage(params, auth) : marketplace.installRegistryPackage(params)));
        if (installResultContainsAuthProvider(result) && !isCallerOwnerReauthenticated(auth, authz.principal)) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "owner-reauthenticated" },
              message: "Installing or replacing an authProvider adapter requires an owner-reauthenticated session.",
            }),
          );
        }
        await syncRbacCatalogIfAvailable(auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default");
        return sendData(reply, result, 201);
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendPluginError(request, reply, marketplaceErrorEnvelope(error, spec), error);
        }
        return sendPluginError(request, reply, projectErrorEnvelope(error), error);
      }
    });

    app.post<{ Body: { projectId?: unknown; packageId?: unknown; packageIds?: unknown } }>(
      "/api/v1/plugins/update",
      async (request, reply) => {
        const { projectId, packageId, packageIds } = request.body ?? {};
        if (!requireProjectScope(reply, projectId, authEnabled)) {
          return reply;
        }
        let targetIds: string[] | undefined;
        if (packageIds !== undefined) {
          if (!Array.isArray(packageIds) || packageIds.some((id) => typeof id !== "string" || id.trim().length === 0)) {
            return sendEnvelope(reply, invalidBody("packageIds", "must be an array of non-empty strings"));
          }
          targetIds = packageIds;
        } else if (packageId !== undefined) {
          if (!requireString(reply, packageId, "packageId")) {
            return reply;
          }
          targetIds = [packageId];
        }
        const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
        if (!authz.allowed) {
          return reply;
        }
        try {
          const projectRoot = await resolveProjectRoot(registry, projectId);
          const auth = authz.auth;
          const params = {
            ...(targetIds !== undefined ? { packageIds: targetIds } : {}),
            scope: "project" as const,
            projectId,
            projectRoot,
          };
          const result = await (auth
            ? marketplace.updatePackages(params, auth)
            : marketplace.updatePackages(params));
          await syncRbacCatalogIfAvailable(auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default");
          return sendData(reply, result);
        } catch (error) {
          if (error instanceof MarketplaceClientError) {
            return sendPluginError(request, reply, marketplaceErrorEnvelope(error, targetIds?.[0]), error);
          }
          return sendPluginError(request, reply, projectErrorEnvelope(error), error);
        }
      },
    );

    app.post<{ Body: EnableDisableBody }>("/api/v1/plugins/uninstall", async (request, reply) => {
      const { projectId, packageId } = request.body ?? {};
      if (!requireProjectScope(reply, projectId, authEnabled) || !requireString(reply, packageId, "packageId")) {
        return reply;
      }
      const authz = await authorizeProjectPlugins(request, reply, projectId, PERMISSIONS.PLUGINS_WRITE);
      if (!authz.allowed) {
        return reply;
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const auth = authz.auth;
        const params = { packageIds: [packageId], scope: "project" as const, projectId, projectRoot };
        await (auth ? marketplace.uninstallPackages(params, auth) : marketplace.uninstallPackages(params));
        await syncRbacCatalogIfAvailable(auth?.namespaceId ?? options.getRbac?.()?.bootstrapTenantId ?? "default");
        return sendData(reply, { id: packageId, removed: true });
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendPluginError(request, reply, marketplaceErrorEnvelope(error, packageId), error);
        }
        return sendPluginError(request, reply, projectErrorEnvelope(error), error);
      }
    });
  };
}
