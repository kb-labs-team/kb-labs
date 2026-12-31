/**
 * @module @kb-labs/host-app/platform-adapters-routes
 *
 * Host-owned admin platform adapter editor and async host restart routes
 * (ADR-0066 / S-183 / S-419 / S-426 / S-427):
 *
 *   - `GET    /api/v1/admin/platform/adapters`
 *   - `PATCH  /api/v1/admin/platform/adapters`
 *   - `DELETE /api/v1/admin/platform/adapters/staged`
 *   - `POST   /api/v1/admin/platform/restart`
 *   - `GET    /api/v1/admin/platform/restart/:operationId`
 *
 * Security invariants:
 *   - Requires `platform-settings:read` on GET, `platform-settings:write` +
 *     verified human `browser-operator` session + CSRF/Origin on mutations
 *     and restart/status in `secured` mode.
 *   - Rejects `project-admin`, `developer`, `kbl_pat_*`, `kbl_app_*`, proxy
 *     sessions, and tenant-scoped `org-admin` on shared multi-tenant hosts.
 *   - Protects `authProvider` / `gateway.auth.*` (`409 KB_AUTH_OWNER_PROTECTED`
 *     for secondary `org-admin`, audited).
 *   - Never accepts plaintext secrets or returns raw secret values.
 *   - Never mutates live `kb.config.jsonc` until launcher activation.
 */

import { accessSync, constants as fsConstants, existsSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  PERMISSIONS,
  permissionSetAllows,
  type AuthenticatedPrincipal,
} from "@kb-labs/core-contracts";
import {
  ConfigWriteError,
  EDITABLE_ADAPTER_SLOTS,
  discardStagedPlatformConfig,
  getSecretEnvStatus,
  isAuthProtectedAdapterSlot,
  isEditableAdapterSlot,
  isEnvReference,
  isSecretKeyPath,
  readLivePlatformConfigRevision,
  readStagedPlatformConfig,
  redactValue,
  stagePlatformAdapterPatch,
  type SecretEnvStatus,
} from "@kb-labs/core-config";
import {
  adapterManifestProvidesSlot,
  createErrorEnvelope,
  loadAdapterManifest,
  type ActivityService,
  type AdapterManifest,
} from "@kb-labs/core-platform";
import type { HostRoutes, PlatformAdminCapabilities, PlatformAdminMeta } from "@kb-labs/gateway-app";
import {
  GatewayAuthError,
  assertMinimumAssurance,
  extractCallerActorId,
  type SecurityAuditStore,
  type UnifiedPolicyDecisionPoint,
} from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import {
  LauncherControlError,
  LauncherUnavailableError,
  type LauncherControlClient,
} from "./launcher-control-client.js";
import { buildHostPrincipalFromRequest } from "./projects-routes.js";

const COOKIE_ACCESS = "kb_access";
const COOKIE_CSRF = "kb_csrf";

export interface PlatformAdaptersRbacDeps {
  readonly pdp?: UnifiedPolicyDecisionPoint;
  readonly securityAudit?: SecurityAuditStore;
  readonly bootstrapTenantId?: string;
}

export interface DiscoveredAdapterInfo {
  readonly packageName: string;
  readonly manifest: AdapterManifest;
}

export interface PlatformAdaptersRoutesOptions {
  readonly platformRoot: string;
  readonly bootId: string;
  readonly authEnabled: boolean;
  readonly multiTenantHost?: boolean;
  readonly platformConfig?: Record<string, unknown>;
  readonly env?: NodeJS.ProcessEnv;
  readonly launcherClient: LauncherControlClient;
  readonly activity?: ActivityService;
  readonly getRbac?: () => PlatformAdaptersRbacDeps | undefined;
  readonly listInstalledAdapters?: () => Promise<readonly DiscoveredAdapterInfo[]>;
  readonly getActiveConfigRevision?: () => Promise<string>;
}

interface PatchAdapterBody {
  slot?: unknown;
  binding?: unknown;
  options?: unknown;
  unsetOptionKeys?: unknown;
  expectedRevision?: unknown;
  path?: unknown;
}

interface RestartBody {
  interrupt?: unknown;
  targetVersion?: unknown;
  operationId?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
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

function isAuthProtectedTarget(body: PatchAdapterBody): boolean {
  if (typeof body.slot === "string" && isAuthProtectedAdapterSlot(body.slot)) {
    return true;
  }
  if (typeof body.path === "string" && (body.path === "gateway.auth" || body.path.startsWith("gateway.auth.") || body.path.startsWith("platform.adapters.authProvider"))) {
    return true;
  }
  return false;
}

function detectFileWritable(filePath: string): boolean {
  try {
    if (existsSync(filePath)) {
      accessSync(filePath, fsConstants.W_OK);
      return true;
    }
    accessSync(path.dirname(filePath), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function resolvePlatformAdminCapabilities(input: {
  platformRoot: string;
  platformConfig?: Record<string, unknown>;
  launcherClient: LauncherControlClient;
  env?: NodeJS.ProcessEnv;
}): Promise<PlatformAdminCapabilities> {
  const env = input.env ?? process.env;
  const deployment = isRecord(input.platformConfig?.deployment) ? input.platformConfig.deployment : undefined;

  if (env.KB_CONFIG_READ_ONLY === "true" || env.KB_DEPLOYMENT_MANAGED === "external" || deployment?.configWritable === false) {
    return {
      adapters: { writable: false, reason: "external-management" },
      restartMode: "none",
    };
  }
  if (existsSync(path.join(input.platformRoot, ".kb", "kb.config.override.json"))) {
    return {
      adapters: { writable: false, reason: "container-override" },
      restartMode: "none",
    };
  }
  const live = await readLivePlatformConfigRevision(input.platformRoot).catch(() => null);
  if (live && !detectFileWritable(live.filePath)) {
    return {
      adapters: { writable: false, reason: "config-file-read-only" },
      restartMode: "none",
    };
  }
  const launcherAvailable = await input.launcherClient.isAvailable().catch(() => false);
  return {
    adapters: { writable: true },
    restartMode: launcherAvailable ? "launcher" : "manual",
  };
}

export async function buildPlatformAdminMeta(input: {
  platformRoot: string;
  platformConfig?: Record<string, unknown>;
  launcherClient: LauncherControlClient;
  env?: NodeJS.ProcessEnv;
}): Promise<PlatformAdminMeta> {
  const [capabilities, staged, lastOp] = await Promise.all([
    resolvePlatformAdminCapabilities(input),
    readStagedPlatformConfig(input.platformRoot),
    input.launcherClient.readLastRestartOperation().catch(() => null),
  ]);
  return {
    capabilities,
    pendingRestart: staged.pendingRestart,
    lastRestartOperation: lastOp,
  };
}

function requestAuthContext(request: FastifyRequest): AuthContext | undefined {
  return (request as FastifyRequest & { authContext?: AuthContext }).authContext;
}

function verifyBrowserOriginAndCsrf(request: FastifyRequest, reply: FastifyReply): boolean {
  const originHeader = typeof request.headers.origin === "string" ? request.headers.origin : undefined;
  const hostHeader = typeof request.headers.host === "string" ? request.headers.host : undefined;
  const secFetchSite = typeof request.headers["sec-fetch-site"] === "string" ? request.headers["sec-fetch-site"] : undefined;

  let sameOriginOk: boolean;
  if (originHeader) {
    if (!hostHeader) {
      sameOriginOk = false;
    } else {
      try {
        sameOriginOk = originHeader === new URL(`${request.protocol}://${hostHeader}`).origin;
      } catch {
        sameOriginOk = false;
      }
    }
  } else {
    sameOriginOk = secFetchSite === "same-origin";
  }

  if (!sameOriginOk) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: "origin" },
        message: "Cross-origin platform configuration request rejected.",
      }),
    );
    return false;
  }

  const cookieHeader = typeof request.headers.cookie === "string" ? request.headers.cookie : undefined;
  const hasAccessCookie = Boolean(parseCookieValue(cookieHeader, COOKIE_ACCESS));
  if (hasAccessCookie) {
    const csrfCookie = parseCookieValue(cookieHeader, COOKIE_CSRF);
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
  }
  return true;
}

function isDelegatedOrNonHumanSource(source: AuthContext["source"]): boolean {
  return (
    source === "api-token"
    || source === "platform-app"
    || source === "host-runner"
    || source === "automation"
    || source === "proxy-session"
  );
}

export async function authorizePlatformAdminRead(
  request: FastifyRequest,
  reply: FastifyReply,
  options: PlatformAdaptersRoutesOptions,
  strictInstallationOnly = false,
): Promise<AuthenticatedPrincipal | null> {
  const auth = requestAuthContext(request);
  const rbac = options.getRbac?.();
  if (!auth) {
    if (!options.authEnabled) {
      return buildHostPrincipalFromRequest(request, "local");
    }
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_REQUIRED", {
        details: { gatewayUrl: request.url },
        message: "Authentication required.",
      }),
    );
    return null;
  }

  if (strictInstallationOnly && isDelegatedOrNonHumanSource(auth.source)) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
        message: `Credential source "${auth.source}" cannot access platform restart operations.`,
      }),
    );
    return null;
  }

  if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_READ)) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: PERMISSIONS.PLATFORM_SETTINGS_READ },
        message: `Missing permission ${PERMISSIONS.PLATFORM_SETTINGS_READ}.`,
      }),
    );
    return null;
  }

  const principal = buildHostPrincipalFromRequest(request, rbac?.bootstrapTenantId ?? "local");
  if (strictInstallationOnly && options.authEnabled) {
    const isForeignTenant = Boolean(rbac?.bootstrapTenantId && principal.tenantId !== rbac.bootstrapTenantId);
    const isOwner = principal.kind === "human" && Boolean(principal.isOwner);
    if ((options.multiTenantHost || isForeignTenant) && !isOwner) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
          message: "Installation-level restart operations require host owner authority on multi-tenant hosts.",
        }),
      );
      return null;
    }
  }
  return principal;
}

export async function authorizePlatformAdminMutation(
  request: FastifyRequest,
  reply: FastifyReply,
  options: PlatformAdaptersRoutesOptions,
  requiredPermission: typeof PERMISSIONS.PLATFORM_SETTINGS_WRITE | typeof PERMISSIONS.PLATFORM_UPDATES_MANAGE = PERMISSIONS.PLATFORM_SETTINGS_WRITE,
): Promise<AuthenticatedPrincipal | null> {
  const auth = requestAuthContext(request);
  const rbac = options.getRbac?.();
  if (!auth) {
    if (!options.authEnabled) {
      return buildHostPrincipalFromRequest(request, "local");
    }
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_REQUIRED", {
        details: { gatewayUrl: request.url },
        message: "Authentication required.",
      }),
    );
    return null;
  }

  if (isDelegatedOrNonHumanSource(auth.source) || (options.authEnabled && auth.type === "machine")) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: requiredPermission },
        message: `Credential source "${auth.source ?? auth.type}" cannot mutate platform configuration.`,
      }),
    );
    return null;
  }

  if (!verifyBrowserOriginAndCsrf(request, reply)) {
    return null;
  }

  const principal = buildHostPrincipalFromRequest(request, rbac?.bootstrapTenantId ?? "local");
  if (options.authEnabled) {
    try {
      assertMinimumAssurance(principal, "browser-operator", {
        excludeRecoverySession: requiredPermission === PERMISSIONS.PLATFORM_UPDATES_MANAGE,
      });
    } catch (error) {
      if (error instanceof GatewayAuthError) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "browser-operator" },
            message: error.message,
          }),
        );
        return null;
      }
      throw error;
    }
  }

  if (rbac?.pdp) {
    const decision = await rbac.pdp.authorize({
      principal,
      action: requiredPermission,
      resource: { type: "platform", scope: "organization" },
      ...(requiredPermission === PERMISSIONS.PLATFORM_UPDATES_MANAGE
        ? { context: { operatorOnly: true } }
        : {}),
      ...(options.authEnabled ? { minimumAssurance: "browser-operator" as const } : {}),
    });
    if (!decision.allow) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: requiredPermission },
          message: `Missing permission ${requiredPermission}.`,
        }),
      );
      return null;
    }
  } else if (!permissionSetAllows(auth.permissions, requiredPermission)) {
    sendEnvelope(
      reply,
      createErrorEnvelope("KB_AUTH_FORBIDDEN", {
        details: { permission: requiredPermission },
        message: `Missing permission ${requiredPermission}.`,
      }),
    );
    return null;
  }

  if (options.authEnabled) {
    const isForeignTenant = Boolean(rbac?.bootstrapTenantId && principal.tenantId !== rbac.bootstrapTenantId);
    const isOwner = principal.kind === "human" && Boolean(principal.isOwner);
    if ((options.multiTenantHost || isForeignTenant) && !isOwner) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
          message: "Tenant-scoped administrators cannot modify installation-wide adapters or restart the host.",
        }),
      );
      return null;
    }
  }

  return principal;
}

function sendConfigWriteError(reply: FastifyReply, error: ConfigWriteError) {
  const details: Record<string, unknown> = { ...(error.details as Record<string, unknown>) };
  const hint = error.metadata.hint;
  return sendEnvelope(
    reply,
    createErrorEnvelope(error.code, {
      details: details as never,
      message: error.message,
      ...(hint ? { hint } : {}),
    } as never),
  );
}

function hasExplicitAdapterSlot(doc: Record<string, unknown> | null | undefined, slot: string): boolean {
  const platform = isRecord(doc?.platform) ? doc.platform : undefined;
  const adapters = isRecord(platform?.adapters) ? platform.adapters : undefined;
  return Boolean(adapters && Object.prototype.hasOwnProperty.call(adapters, slot));
}

function resolveEffectiveSlotData(
  overrideDoc: Record<string, unknown> | null | undefined,
  fallback: { binding: string | string[] | null; options: Record<string, unknown> },
  slot: string,
): {
  binding: string | string[] | null;
  options: Record<string, unknown>;
} {
  const override = extractSlotData(overrideDoc ?? null, slot);
  const hasExplicitBinding = hasExplicitAdapterSlot(overrideDoc, slot);
  const binding = hasExplicitBinding ? override.binding : fallback.binding;
  const bindingMatchesFallback =
    JSON.stringify(binding) === JSON.stringify(fallback.binding);
  // S-419.2: never bleed old provider options onto a different provider binding.
  const options = bindingMatchesFallback
    ? { ...fallback.options, ...override.options }
    : override.options;
  return { binding, options };
}

function extractSlotData(doc: Record<string, unknown> | null, slot: string): {
  binding: string | string[] | null;
  options: Record<string, unknown>;
} {
  const platform = isRecord(doc?.platform) ? doc.platform : undefined;
  const adapters = isRecord(platform?.adapters) ? platform.adapters : undefined;
  const rawBinding = adapters?.[slot];
  const binding =
    typeof rawBinding === "string" || Array.isArray(rawBinding)
      ? (rawBinding as string | string[])
      : null;
  const adapterOptions = isRecord(platform?.adapterOptions) ? platform.adapterOptions : undefined;
  const slotOptions = isRecord(adapterOptions?.[slot]) ? adapterOptions[slot] : {};
  return { binding, options: slotOptions };
}

function buildSecretFieldStatuses(
  schema: AdapterManifest["configSchema"] | undefined,
  activeOptions: Record<string, unknown>,
  stagedOptions: Record<string, unknown>,
  bindingSwitched: boolean,
  env: NodeJS.ProcessEnv,
): Record<string, SecretEnvStatus> {
  const result: Record<string, SecretEnvStatus> = {};
  if (!schema) {
    return result;
  }
  for (const [key, field] of Object.entries(schema)) {
    const fieldRecord = field as { secret?: boolean; env?: string };
    if (!fieldRecord.secret && !isSecretKeyPath([key])) {
      continue;
    }
    const rawValue = bindingSwitched ? stagedOptions[key] : (stagedOptions[key] ?? activeOptions[key]);
    const refMatch = typeof rawValue === "string" ? /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(rawValue.trim()) : null;
    const envVar = refMatch?.[1] ?? fieldRecord.env;
    if (envVar) {
      result[key] = getSecretEnvStatus(envVar, env);
    }
  }
  return result;
}

function redactSlotOptions(
  slotOptions: Record<string, unknown>,
  schema: AdapterManifest["configSchema"] | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(slotOptions)) {
    const fieldMeta = schema?.[key] as { secret?: boolean } | undefined;
    if (fieldMeta?.secret || isSecretKeyPath([key])) {
      if (typeof value === "string" && isEnvReference(value)) {
        out[key] = value.trim();
      } else if (value !== undefined && value !== null && value !== "") {
        out[key] = "***REDACTED***";
      }
      continue;
    }
    out[key] = redactValue([key], value);
  }
  return out;
}

async function resolveSchemaForBinding(
  platformRoot: string,
  binding: string | string[] | null,
  installed: readonly DiscoveredAdapterInfo[],
): Promise<AdapterManifest["configSchema"] | undefined> {
  const spec = typeof binding === "string" ? binding : Array.isArray(binding) ? binding[0] : undefined;
  if (!spec) {
    return undefined;
  }
  const fromCatalog = installed.find((entry) => entry.packageName === spec);
  if (fromCatalog?.manifest.configSchema) {
    return fromCatalog.manifest.configSchema;
  }
  const loaded = await loadAdapterManifest({ spec, platformRoot }).catch(() => null);
  return loaded?.kind === "adapter" ? loaded.manifest.configSchema : undefined;
}

async function recordAudit(
  rbac: PlatformAdaptersRbacDeps | undefined,
  _activity: ActivityService | undefined,
  principal: AuthenticatedPrincipal,
  action: string,
  outcome: "allow" | "deny",
  metadata: Record<string, unknown>,
): Promise<void> {
  const actorId = extractCallerActorId(principal);
  if (rbac?.securityAudit) {
    await rbac.securityAudit.append({
      tenantId: principal.tenantId,
      actorId,
      action,
      outcome,
      details: metadata,
    }).catch(() => {});
  }
}

export function createPlatformAdaptersRoutes(options: PlatformAdaptersRoutesOptions): HostRoutes {
  const env = options.env ?? process.env;

  return async (app: FastifyInstance): Promise<void> => {
    app.get("/api/v1/admin/platform/adapters", async (request, reply) => {
      const principal = await authorizePlatformAdminRead(request, reply, options);
      if (!principal) {
        return;
      }
      const installed: readonly DiscoveredAdapterInfo[] = options.listInstalledAdapters
        ? await options.listInstalledAdapters().catch(() => [] as DiscoveredAdapterInfo[])
        : [];
      const [live, staged, capabilities, lastRestartOperation] = await Promise.all([
        readLivePlatformConfigRevision(options.platformRoot),
        readStagedPlatformConfig(options.platformRoot),
        resolvePlatformAdminCapabilities(options),
        options.launcherClient.readLastRestartOperation().catch(() => null),
      ]);

      const slots = await Promise.all(
        EDITABLE_ADAPTER_SLOTS.map(async (slot) => {
          const fallback = extractSlotData(options.platformConfig ?? null, slot);
          const active = resolveEffectiveSlotData(live.document, fallback, slot);
          const stagedData = staged.exists
            ? resolveEffectiveSlotData(staged.document, active, slot)
            : active;
          const activeSchema = await resolveSchemaForBinding(options.platformRoot, stagedData.binding ?? active.binding, installed);
          const providers = installed
            .filter((entry) => adapterManifestProvidesSlot(entry.manifest, slot))
            .map((entry) => ({
              packageName: entry.packageName,
              id: entry.manifest.id,
              name: entry.manifest.name,
              description: entry.manifest.description,
              configSchema: entry.manifest.configSchema ?? {},
            }));
            const bindingSwitched = JSON.stringify(stagedData.binding) !== JSON.stringify(active.binding);
          return {
            slot,
            activeBinding: active.binding,
            stagedBinding: stagedData.binding,
            activeOptions: redactSlotOptions(active.options, activeSchema),
            stagedOptions: redactSlotOptions(stagedData.options, activeSchema),
            configSchema: activeSchema ?? {},
            secretFields: buildSecretFieldStatuses(activeSchema, active.options, stagedData.options, bindingSwitched, env),
            installedProviders: providers,
          };
        }),
      );

      const activeConfigRevision = options.getActiveConfigRevision
        ? await options.getActiveConfigRevision()
        : live.revision;

      return sendData(reply, {
        schema: "kb.platform.adapters/1",
        bootId: options.bootId,
        activeConfigRevision,
        revision: staged.exists && staged.meta ? staged.meta.stagedRevision : live.revision,
        capabilities,
        pendingRestart: staged.pendingRestart,
        lastRestartOperation,
        slots,
      });
    });

    app.patch<{ Body: PatchAdapterBody }>("/api/v1/admin/platform/adapters", async (request, reply) => {
      const principal = await authorizePlatformAdminMutation(request, reply, options);
      if (!principal) {
        return;
      }
      const body = isRecord(request.body) ? request.body : {};
      const rbac = options.getRbac?.();

      // S-419.5: authProvider and gateway.auth.* are strictly protected from the general adapter editor.
      if (isAuthProtectedTarget(body)) {
        const isOwner = principal.kind === "human" && Boolean(principal.isOwner);
        await recordAudit(rbac, options.activity, principal, "platform.adapters.auth_protected_denied", "deny", {
          slot: typeof body.slot === "string" ? body.slot : undefined,
          path: typeof body.path === "string" ? body.path : undefined,
        });
        if (options.authEnabled && !isOwner) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_OWNER_PROTECTED", {
              message: "Authentication provider settings are protected and require host owner authority.",
              hint: "Use the dedicated Auth Providers administration screen as the platform owner.",
            }),
          );
        }
        if (options.authEnabled && principal.kind === "human" && principal.assurance !== "owner-reauthenticated") {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              details: { permission: "owner-reauthenticated" },
              message: "Fresh owner step-up re-authentication is required for authentication provider settings.",
            }),
          );
        }
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_CONFIG_READ_ONLY", {
            message: "Authentication providers cannot be modified from the general adapter editor.",
            hint: "Use the dedicated Auth Providers screen.",
          }),
        );
      }

      const capabilities = await resolvePlatformAdminCapabilities(options);
      if (!capabilities.adapters.writable) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_CONFIG_READ_ONLY", {
            message: "Platform adapter configuration is managed externally and is read-only.",
            hint: "Update the deployment's external configuration source and redeploy.",
          }),
        );
      }

      const slot = typeof body.slot === "string" ? body.slot.trim() : "";
      if (!slot || !isEditableAdapterSlot(slot)) {
        return sendEnvelope(reply, invalidBody("slot", "must be an editable adapter slot"));
      }
      if (body.binding !== undefined && body.binding !== null && typeof body.binding !== "string") {
        return sendEnvelope(reply, invalidBody("binding", "must be a package name string or null"));
      }
      if (body.options !== undefined && !isRecord(body.options)) {
        return sendEnvelope(reply, invalidBody("options", "must be an object"));
      }
      const unsetOptionKeys = Array.isArray(body.unsetOptionKeys)
        ? body.unsetOptionKeys.filter((item): item is string => typeof item === "string")
        : undefined;
      const expectedRevision = typeof body.expectedRevision === "string" ? body.expectedRevision : undefined;

      // Resolve declared manifest configSchema (if available) for secret:true & type checks.
      const installed = options.listInstalledAdapters ? await options.listInstalledAdapters().catch(() => []) : [];
      const stagedBefore = await readStagedPlatformConfig(options.platformRoot);
      const liveBefore = await readLivePlatformConfigRevision(options.platformRoot);
      const fallbackSlot = extractSlotData(options.platformConfig ?? null, slot);
      const liveSlot = resolveEffectiveSlotData(liveBefore.document, fallbackSlot, slot);
      const effectiveBinding =
        body.binding !== undefined
          ? (body.binding as string | null)
          : (stagedBefore.exists
              ? resolveEffectiveSlotData(stagedBefore.document, liveSlot, slot)
              : liveSlot
            ).binding;
      const manifestSchema = await resolveSchemaForBinding(options.platformRoot, effectiveBinding, installed);

      const actorId = extractCallerActorId(principal);

      try {
        const result = await stagePlatformAdapterPatch({
          platformRoot: options.platformRoot,
          slot,
          ...(body.binding !== undefined ? { binding: body.binding as string | null } : {}),
          ...(body.options !== undefined ? { options: body.options } : {}),
          ...(unsetOptionKeys ? { unsetOptionKeys } : {}),
          ...(expectedRevision !== undefined ? { expectedRevision } : {}),
          ...(actorId ? { updatedBy: actorId } : {}),
          env,
          manifestSchema: manifestSchema as Parameters<typeof stagePlatformAdapterPatch>[0]["manifestSchema"],
        });

        await recordAudit(rbac, options.activity, principal, "platform.adapters.stage", "allow", {
          slot,
          bindingChanged: body.binding !== undefined,
          optionKeys: body.options ? Object.keys(body.options).sort() : [],
          stagedRevision: result.revision,
          pendingRestart: result.pendingRestart.required,
        });

        return sendData(reply, {
          slot,
          revision: result.revision,
          activeConfigRevision: result.activeRevision,
          changed: result.changed,
          pendingRestart: result.pendingRestart,
          changedPaths: result.changedPaths,
        });
      } catch (error) {
        if (error instanceof ConfigWriteError) {
          return sendConfigWriteError(reply, error);
        }
        throw error;
      }
    });

    app.delete("/api/v1/admin/platform/adapters/staged", async (request, reply) => {
      const principal = await authorizePlatformAdminMutation(request, reply, options);
      if (!principal) {
        return;
      }
      const capabilities = await resolvePlatformAdminCapabilities(options);
      if (!capabilities.adapters.writable) {
        return sendEnvelope(
          reply,
          createErrorEnvelope("KB_CONFIG_READ_ONLY", {
            message: "Platform adapter configuration is read-only.",
          }),
        );
      }
      await discardStagedPlatformConfig(options.platformRoot);
      const live = await readLivePlatformConfigRevision(options.platformRoot);
      await recordAudit(options.getRbac?.(), options.activity, principal, "platform.adapters.discard_staged", "allow", {
        activeRevision: live.revision,
      });
      return sendData(reply, {
        revision: live.revision,
        pendingRestart: { required: false, changedPaths: [] },
      });
    });

    app.post<{ Body: RestartBody }>("/api/v1/admin/platform/restart", async (request, reply) => {
      const body = isRecord(request.body) ? request.body : {};
      // Resolve pending platform update server-side so callers cannot downgrade authorization
      // by omitting targetVersion (ADR-0073 §4).
      const lastUpdateOp = await options.launcherClient.readLastUpdateOperation?.().catch(() => null);
      const pendingUpdateOp = lastUpdateOp && lastUpdateOp.phase === "pendingRestart" ? lastUpdateOp : null;
      const clientTargetVersion =
        typeof body.targetVersion === "string" && body.targetVersion.trim().length > 0
          ? body.targetVersion.trim()
          : undefined;
      const effectiveTargetVersion = pendingUpdateOp?.installedVersion ?? pendingUpdateOp?.targetVersion ?? clientTargetVersion;
      const isPlatformUpdateRestart = Boolean(pendingUpdateOp || clientTargetVersion);

      const principal = await authorizePlatformAdminMutation(
        request,
        reply,
        options,
        isPlatformUpdateRestart ? PERMISSIONS.PLATFORM_UPDATES_MANAGE : PERMISSIONS.PLATFORM_SETTINGS_WRITE,
      );
      if (!principal) {
        return;
      }

      const interrupt = body.interrupt === true;
      const suppliedOperationId =
        typeof body.operationId === "string" && body.operationId.trim().length > 0
          ? body.operationId.trim()
          : undefined;
      if (pendingUpdateOp && suppliedOperationId !== pendingUpdateOp.operationId) {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope("KB_UPDATE_CONFLICT", {
            message: interrupt
              ? "Interrupt confirmation must reference the active pending update operation."
              : "Restart must reference the active pending update operation.",
            hint: "Refresh Administration → Updates and retry restarting the current operation.",
          }),
        });
      }

      const capabilities = await resolvePlatformAdminCapabilities(options);
      if (capabilities.restartMode !== "launcher") {
        return sendEnvelope(
          reply,
          createErrorEnvelope(
            isPlatformUpdateRestart ? "KB_UPDATE_SELF_UPDATE_UNSUPPORTED" : "KB_RESTART_UNAVAILABLE",
            {
              message:
                capabilities.restartMode === "manual"
                  ? "Automatic restart is unavailable because no kb-create launcher control channel is active."
                  : "Host restart is managed externally and cannot be triggered from Studio.",
              hint:
                capabilities.restartMode === "manual"
                  ? "Restart the host process manually using your service runner or `kb-create restart`."
                  : "Apply configuration changes through your external deployment pipeline.",
            },
          ),
        );
      }

      const staged = await readStagedPlatformConfig(options.platformRoot);
      const actorId = extractCallerActorId(principal);

      try {
        const prepared = await options.launcherClient.prepareRestart({
          interrupt,
          priorBootId: options.bootId,
          ...(staged.meta?.stagedRevision ? { targetConfigRevision: staged.meta.stagedRevision } : {}),
          ...(effectiveTargetVersion ? { targetVersion: effectiveTargetVersion } : {}),
          ...(pendingUpdateOp ? { updateOperationId: pendingUpdateOp.operationId } : {}),
          ...(actorId ? { requestedBy: actorId } : {}),
        });
        const op = prepared.operation;

        await recordAudit(options.getRbac?.(), options.activity, principal, "platform.host.restart", "allow", {
          operationId: op.operationId,
          interrupt,
          deduplicated: prepared.deduplicated,
          targetConfigRevision: op.targetConfigRevision,
        });

        // Two-phase async handoff (ADR-0066): flush 202 Accepted to browser BEFORE
        // instructing the launcher to send SIGTERM to this host process.
        if (!prepared.deduplicated || op.status === "prepared") {
          reply.raw.once("finish", () => {
            void options.launcherClient.commitRestart(op.operationId).catch(() => {});
          });
        }

        return reply.code(202).send({
          ok: true,
          data: {
            operationId: op.operationId,
            status: op.status,
            priorBootId: op.priorBootId ?? options.bootId,
            targetConfigRevision: op.targetConfigRevision,
            deduplicated: prepared.deduplicated,
          },
        });
      } catch (error) {
        if (error instanceof LauncherUnavailableError) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RESTART_UNAVAILABLE", {
              message: error.message,
              ...(error.hint ? { hint: error.hint } : {}),
            }),
          );
        }
        if (error instanceof LauncherControlError) {
          if (error.code === "KB_RESTART_WORK_IN_FLIGHT" || error.code === "KB_HOST_ACTIVE_WORK") {
            const items = Array.isArray(error.details?.items)
              ? (error.details.items as Array<{ kind: string; id: string; owningService: string }>)
              : [];
            const interruptCommand =
              typeof error.details?.interruptCommand === "string"
                ? error.details.interruptCommand
                : "kb-create restart --interrupt";
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope(error.code, {
                details: { interruptCommand, items },
                message: error.message,
                ...(error.hint ? { hint: error.hint } : {}),
              }),
            });
          }
          if (error.status === 409) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope("KB_CONFIG_CONFLICT", {
                details: { path: "platform.restart" },
                message: error.message,
              }),
            });
          }
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_RESTART_UNAVAILABLE", {
              message: error.message,
              ...(error.hint ? { hint: error.hint } : {}),
            }),
          );
        }
        throw error;
      }
    });

    app.get<{ Params: { operationId: string } }>(
      "/api/v1/admin/platform/restart/:operationId",
      async (request, reply) => {
        const principal = await authorizePlatformAdminRead(request, reply, options, true);
        if (!principal) {
          return;
        }
        const operationId = request.params.operationId.trim();
        if (!operationId) {
          return sendEnvelope(reply, invalidBody("operationId", "is required"));
        }
        try {
          const operation = await options.launcherClient.getRestartOperation(operationId);
          if (!operation) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_RUNTIME_RESOURCE_NOT_FOUND", {
                message: `Restart operation "${operationId}" was not found.`,
              }),
            );
          }
          return sendData(reply, operation);
        } catch (error) {
          if (error instanceof LauncherControlError) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_RESTART_UNAVAILABLE", {
                message: error.message,
                ...(error.hint ? { hint: error.hint } : {}),
              }),
            );
          }
          throw error;
        }
      },
    );
  };
}
