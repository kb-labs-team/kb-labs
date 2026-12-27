/**
 * @module @kb-labs/host-app/plugin-settings-routes
 *
 * Host-owned `/api/v1/plugins/settings` API (ADR-0065 / S-417 / S-418).
 *
 * - `GET  /api/v1/plugins/settings?projectId=...&pluginId=...&scope=project|user`
 * - `PATCH /api/v1/plugins/settings`
 *
 * Security invariants:
 *   1. Caller always supplies `pluginId` (never `configSection` or file path).
 *      Server resolves `pluginId -> manifest -> configSection` and rejects
 *      colliding `configSection` declarations across installed plugins.
 *   2. Shared project config (`scope: "project"`) requires
 *      `projects:read ∧ plugins:write ∧ plugin:<pluginId>:access` on BOTH
 *      `GET` and `PATCH`. `developer` and `viewer` never view or mutate it.
 *   3. Personal preferences (`scope: "user"`) require a human/user principal,
 *      `projects:read ∧ plugin:<pluginId>:access`, and restrict both reads and
 *      writes strictly to `manifest.settings.userOverridable` scalar paths.
 *   4. Zod-only schemas never leave the server as executable code; Studio gets
 *      `schemaMode: "zod-json-editor"`.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
} from "@kb-labs/core-contracts";
import {
  ConfigWriteError,
  PluginSettingsSchemaLoadError,
  patchProjectPluginSettings,
  patchUserPluginSettings,
  pickUserOverridableSettings,
  resolvePluginSettingsDocument,
  type ConfigLayerName,
} from "@kb-labs/core-config";
import {
  createErrorEnvelope,
  type ErrorEnvelope,
} from "@kb-labs/core-platform";
import type {
  IProjectRegistry,
  ProjectRegistration,
} from "@kb-labs/core-project-registry";
import {
  projectErrorEnvelope,
  resolveProjectExecutionContext,
} from "@kb-labs/core-project-registry";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import type { HostRoutes } from "@kb-labs/gateway-app";
import type { UnifiedPolicyDecisionPoint } from "@kb-labs/gateway-auth";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { buildHostPrincipalFromRequest } from "./projects-routes.js";

export interface PluginSettingsManifestEntry {
  readonly pluginId: string;
  readonly pluginRoot?: string;
  readonly manifest: {
    readonly configSection?: string;
    readonly settings?: {
      readonly schema?: unknown;
      readonly defaults?: Record<string, unknown>;
      readonly userOverridable?: readonly string[];
    };
  };
}

export interface PluginSettingsRoutesOptions {
  readonly platformRoot?: string;
  readonly registry: IProjectRegistry;
  readonly authEnabled?: boolean;
  readonly getManifests: () => ReadonlyArray<PluginSettingsManifestEntry>;
  readonly getRbac?: () => {
    readonly pdp?: UnifiedPolicyDecisionPoint;
    readonly bootstrapTenantId?: string;
  } | undefined;
}

type SettingsScope = "project" | "user";
type SchemaMode = "json-schema" | "json-editor" | "zod-json-editor";

interface SettingsPatchBody {
  projectId?: unknown;
  pluginId?: unknown;
  scope?: unknown;
  expectedRevision?: unknown;
  registrationId?: unknown;
  set?: unknown;
  unset?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requestAuthContext(request: FastifyRequest): AuthContext | undefined {
  return (request as FastifyRequest & { authContext?: AuthContext }).authContext;
}

function parseScope(raw: unknown): SettingsScope | undefined {
  if (raw === undefined || raw === "") {
    return "project";
  }
  if (raw === "project" || raw === "user") {
    return raw;
  }
  return undefined;
}

function isOnlyStringKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.keys(obj).length === 1 && typeof obj[key] === "string";
}

async function projectSchemaForClient(
  rawSchema: unknown,
  pluginRoot: string | undefined,
): Promise<{ schemaMode: SchemaMode; schema: Record<string, unknown> | null }> {
  if (!isRecord(rawSchema)) {
    return { schemaMode: "json-editor", schema: null };
  }
  if (isOnlyStringKey(rawSchema, "zod")) {
    return { schemaMode: "zod-json-editor", schema: null };
  }
  if (isOnlyStringKey(rawSchema, "$ref")) {
    if (!pluginRoot) {
      return { schemaMode: "json-editor", schema: null };
    }
    try {
      const ref = rawSchema.$ref as string;
      const hashIndex = ref.indexOf("#");
      const target = hashIndex === -1 ? ref : ref.slice(0, hashIndex);
      const fragment = hashIndex === -1 ? "" : ref.slice(hashIndex + 1);
      if (!target || /^[a-z][a-z\d+.-]*:/i.test(target)) {
        return { schemaMode: "json-editor", schema: null };
      }
      const root = path.resolve(pluginRoot);
      const resolved = path.resolve(root, target);
      if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
        return { schemaMode: "json-editor", schema: null };
      }
      const parsed: unknown = JSON.parse(await readFile(resolved, "utf8"));
      if (!isRecord(parsed)) {
        return { schemaMode: "json-editor", schema: null };
      }
      if (!fragment) {
        return { schemaMode: "json-schema", schema: parsed };
      }
      if (!fragment.startsWith("/")) {
        return { schemaMode: "json-editor", schema: null };
      }
      const selected = fragment
        .slice(1)
        .split("/")
        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
        .reduce<unknown>((current, seg) => (isRecord(current) ? current[seg] : undefined), parsed);
      return isRecord(selected)
        ? { schemaMode: "json-schema", schema: selected }
        : { schemaMode: "json-editor", schema: null };
    } catch {
      return { schemaMode: "json-editor", schema: null };
    }
  }
  return { schemaMode: "json-schema", schema: rawSchema };
}

function projectUserSchema(
  schema: Record<string, unknown> | null,
  userOverridable: readonly string[],
): Record<string, unknown> | null {
  if (!schema || !isRecord(schema.properties)) {
    return null;
  }
  const properties: Record<string, unknown> = {};
  for (const rawPath of userOverridable) {
    const segments = rawPath.split(".");
    if (segments.some((s) => !s)) {
      continue;
    }
    let src: Record<string, unknown> | undefined = schema;
    let leafSchema: Record<string, unknown> | undefined;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      const props: Record<string, unknown> | undefined = isRecord(src?.properties) ? src.properties : undefined;
      const next: Record<string, unknown> | undefined = props && isRecord(props[seg]) ? (props[seg] as Record<string, unknown>) : undefined;
      if (!next) {
        leafSchema = undefined;
        break;
      }
      if (i === segments.length - 1) {
        leafSchema = next;
      } else {
        src = next;
      }
    }
    if (!leafSchema) {
      continue;
    }
    let target = properties;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i]!;
      if (!isRecord(target[seg])) {
        target[seg] = { type: "object", properties: {} };
      }
      target = (target[seg] as Record<string, unknown>).properties as Record<string, unknown>;
    }
    target[segments[segments.length - 1]!] = leafSchema;
  }
  return { type: "object", properties, additionalProperties: false };
}

function filterProvenanceForUser(
  provenance: Record<string, { layer: ConfigLayerName; file: string }>,
  userOverridable: readonly string[],
): Record<string, { layer: ConfigLayerName; file: string }> {
  const allowed = new Set(userOverridable);
  const out: Record<string, { layer: ConfigLayerName; file: string }> = {};
  for (const [key, value] of Object.entries(provenance)) {
    if (allowed.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

function mapConfigError(error: unknown): ErrorEnvelope {
  if (error instanceof PluginSettingsSchemaLoadError) {
    return createErrorEnvelope("KB_PLUGIN_SETTINGS_SCHEMA_INVALID", {
      details: { plugin: error.plugin },
      cause: error.detail ?? error.message,
    });
  }
  if (error instanceof ConfigWriteError) {
    if (error.code === "KB_PLUGIN_SETTINGS_INVALID") {
      return createErrorEnvelope("KB_PLUGIN_SETTINGS_INVALID", {
        details: { path: (error.details as { path?: string }).path ?? "" },
        cause: error.metadata.cause ?? error.message,
        message: error.message,
      });
    }
    if (error.code === "KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN") {
      return createErrorEnvelope("KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN", {
        details: { path: (error.details as { path?: string }).path ?? "" },
        message: error.message,
      });
    }
    if (error.code === "KB_CONFIG_CONFLICT") {
      return createErrorEnvelope("KB_CONFIG_CONFLICT", {
        message: error.message,
      });
    }
    if (error.code === "KB_CONFIG_SECRET_PLAINTEXT") {
      return createErrorEnvelope("KB_CONFIG_SECRET_PLAINTEXT", {
        details: { path: (error.details as { path?: string }).path ?? "", example: "${ENV_VAR}" },
        message: error.message,
      });
    }
    return createErrorEnvelope("KB_CONFIG_INVALID", {
      details: { path: (error.details as { path?: string }).path ?? "" },
      message: error.message,
    });
  }
  return projectErrorEnvelope(error);
}

function resolveUniqueManifest(
  manifests: ReadonlyArray<PluginSettingsManifestEntry>,
  pluginId: string,
): { ok: true; entry: PluginSettingsManifestEntry; configSection: string } | { ok: false; envelope: ErrorEnvelope } {
  const entry = manifests.find((item) => item.pluginId === pluginId);
  if (!entry) {
    return {
      ok: false,
      envelope: createErrorEnvelope("KB_PLUGIN_NOT_FOUND", {
        details: { plugin: pluginId },
        cause: `Plugin "${pluginId}" is not registered in the platform catalog.`,
      }),
    };
  }
  const configSection = entry.manifest.configSection;
  if (!configSection || !entry.manifest.settings?.schema) {
    return {
      ok: false,
      envelope: createErrorEnvelope("KB_PLUGIN_SETTINGS_SCHEMA_INVALID", {
        details: { plugin: pluginId },
        message: `Plugin "${pluginId}" does not declare settings schema and configSection.`,
      }),
    };
  }
  const collisions = manifests.filter((item) => item.manifest.configSection === configSection);
  if (collisions.length > 1) {
    return {
      ok: false,
      envelope: createErrorEnvelope("KB_CONFIG_INVALID", {
        details: { path: `plugins.${configSection}` },
        message: `Config section "${configSection}" is claimed by multiple installed plugins: ${collisions.map((c) => c.pluginId).join(", ")}.`,
      }),
    };
  }
  return { ok: true, entry, configSection };
}

/**
 * Builds the `/api/v1/plugins/settings` Fastify plugin mounted on the host Gateway.
 */
export function createPluginSettingsRoutes(options: PluginSettingsRoutesOptions): HostRoutes {
  const { registry } = options;
  const authEnabled = options.authEnabled === true;

  async function authorize(
    request: FastifyRequest,
    reply: FastifyReply,
    projectId: string,
    pluginId: string,
    scope: SettingsScope,
  ): Promise<
    | { allowed: true; tenantId: string; userId?: string; principal?: AuthenticatedPrincipal }
    | { allowed: false }
  > {
    const rawAuth = requestAuthContext(request);
    const hasPrincipal = Boolean(
      (request as FastifyRequest & { principal?: AuthenticatedPrincipal }).principal,
    );
    const rbac = options.getRbac?.();
    const tenantId = rawAuth?.namespaceId ?? rbac?.bootstrapTenantId ?? (authEnabled ? "default" : "local");
    const isPatCaller = rawAuth?.source === "api-token";

    if (!authEnabled && !isPatCaller && !rbac?.pdp) {
      return { allowed: true, tenantId, userId: rawAuth?.userId ?? "local-admin" };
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

    const principal = buildHostPrincipalFromRequest(request, tenantId);
    const pluginAccessPerm = pluginAccessPermissionId(pluginId);

    const checkPerm = async (
      action: string,
      resourceType: "project" | "plugin",
    ): Promise<boolean> => {
      if (rbac?.pdp) {
        const decision = await rbac.pdp.authorize({
          principal,
          action,
          resource: {
            type: resourceType,
            projectId,
            scope: "project",
            ...(resourceType === "plugin" ? { pluginId } : {}),
          },
        });
        return decision.allow;
      }
      if (!rawAuth) {
        return false;
      }
      return permissionSetAllows(rawAuth.permissions, action, pluginId);
    };

    if (!(await checkPerm(PERMISSIONS.PROJECTS_READ, "project"))) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: PERMISSIONS.PROJECTS_READ },
          message: `Caller cannot access project "${projectId}".`,
        }),
      );
      return { allowed: false };
    }

    if (!(await checkPerm(pluginAccessPerm, "plugin"))) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: pluginAccessPerm },
          message: `Caller lacks "${pluginAccessPerm}" on project "${projectId}".`,
        }),
      );
      return { allowed: false };
    }

    if (scope === "project") {
      if (!(await checkPerm(PERMISSIONS.PLUGINS_WRITE, "plugin"))) {
        sendEnvelope(
          reply,
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: PERMISSIONS.PLUGINS_WRITE },
            message: `Caller lacks "${PERMISSIONS.PLUGINS_WRITE}" on project "${projectId}".`,
          }),
        );
        return { allowed: false };
      }
      return { allowed: true, tenantId, userId: rawAuth?.userId, principal };
    }

    // scope === "user": must be an authenticated human/user principal, never app/machine/automation.
    const isNonUserPrincipal =
      principal.kind === "platform-app" ||
      principal.kind === "automation" ||
      principal.kind === "machine";
    const resolvedUserId =
      rawAuth?.userId ??
      (principal.kind === "local" ? "local-admin" : undefined);

    if (isNonUserPrincipal || !resolvedUserId) {
      sendEnvelope(
        reply,
        createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: "authenticated-user" },
          message: "User-scoped plugin preferences require an authenticated user identity.",
        }),
      );
      return { allowed: false };
    }

    return { allowed: true, tenantId, userId: resolvedUserId, principal };
  }

  async function buildResponsePayload(input: {
    projectId: string;
    pluginId: string;
    configSection: string;
    entry: PluginSettingsManifestEntry;
    scope: SettingsScope;
    tenantId: string;
    userId?: string;
    registrationId?: string;
  }) {
    const userOverridable = input.entry.manifest.settings?.userOverridable ?? [];
    const doc = await resolvePluginSettingsDocument({
      platformRoot: options.platformRoot,
      projectId: input.projectId,
      storeRoot: registry.root,
      configSection: input.configSection,
      manifestPath: input.entry.pluginRoot ? `${input.entry.pluginRoot}#manifest` : `${input.pluginId}#manifest`,
      defaults: input.entry.manifest.settings?.defaults,
      settingsSchema: input.entry.manifest.settings?.schema,
      userOverridable,
      userId: input.scope === "user" ? input.userId : undefined,
      tenantId: input.tenantId,
      scope: input.scope,
    });
    const projected = await projectSchemaForClient(input.entry.manifest.settings?.schema, input.entry.pluginRoot);

    if (input.scope === "user") {
      return {
        pluginId: input.pluginId,
        configSection: input.configSection,
        projectId: input.projectId,
        scope: "user" as const,
        schemaMode: projected.schemaMode,
        schema: projectUserSchema(projected.schema, userOverridable),
        userOverridable: [...userOverridable],
        defaults: pickUserOverridableSettings(doc.defaults, userOverridable),
        effective: pickUserOverridableSettings(doc.effective, userOverridable),
        ownLayer: doc.ownLayer,
        provenance: filterProvenanceForUser(doc.provenance, userOverridable),
        expectedRevision: doc.expectedRevision,
        fileRevision: doc.fileRevision,
        hasOverlayOverride: doc.hasOverlayOverride,
        ...(input.registrationId ? { registrationId: input.registrationId } : {}),
      };
    }

    return {
      pluginId: input.pluginId,
      configSection: input.configSection,
      projectId: input.projectId,
      scope: "project" as const,
      schemaMode: projected.schemaMode,
      schema: projected.schema,
      userOverridable: [...userOverridable],
      defaults: doc.defaults,
      effective: doc.effective,
      ownLayer: doc.ownLayer,
      provenance: doc.provenance,
      expectedRevision: doc.expectedRevision,
      fileRevision: doc.fileRevision,
      hasOverlayOverride: doc.hasOverlayOverride,
      ...(input.registrationId ? { registrationId: input.registrationId } : {}),
    };
  }

  return async function pluginSettingsRoutes(app: FastifyInstance) {
    app.get<{ Querystring: { projectId?: string; pluginId?: string; scope?: string } }>(
      "/api/v1/plugins/settings",
      async (request, reply) => {
        const projectId = request.query?.projectId?.trim();
        const pluginId = request.query?.pluginId?.trim();
        const scope = parseScope(request.query?.scope);

        if (!projectId) {
          return sendEnvelope(reply, invalidBody("projectId", "must be a non-empty string"));
        }
        if (!pluginId) {
          return sendEnvelope(reply, invalidBody("pluginId", "must be a non-empty string"));
        }
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'project' or 'user'"));
        }

        const authz = await authorize(request, reply, projectId, pluginId, scope);
        if (!authz.allowed) {
          return reply;
        }

        const manifestResult = resolveUniqueManifest(options.getManifests(), pluginId);
        if (!manifestResult.ok) {
          return sendEnvelope(reply, manifestResult.envelope);
        }

        const userOverridable = manifestResult.entry.manifest.settings?.userOverridable ?? [];
        if (scope === "user" && userOverridable.length === 0) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN", {
              details: { path: `plugins.${manifestResult.configSection}` },
              message: `Plugin "${pluginId}" does not declare any userOverridable settings.`,
            }),
          );
        }

        try {
          const context = await resolveProjectExecutionContext(registry, projectId);
          const regOps = registry as Partial<Pick<import("@kb-labs/core-project-registry").ProjectRegistry, "openRegistration" | "withActiveRegistration">>;
          const registration: ProjectRegistration | undefined = regOps.openRegistration
            ? await regOps.openRegistration(projectId, context.projectRoot)
            : undefined;
          const payload = await buildResponsePayload({
            projectId,
            pluginId,
            configSection: manifestResult.configSection,
            entry: manifestResult.entry,
            scope,
            tenantId: authz.tenantId,
            userId: authz.userId,
            registrationId: registration?.registrationId,
          });
          return sendData(reply, payload);
        } catch (error) {
          return sendEnvelope(reply, mapConfigError(error));
        }
      },
    );

    app.patch<{ Body: SettingsPatchBody }>(
      "/api/v1/plugins/settings",
      async (request, reply) => {
        const body = request.body ?? {};
        const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
        const pluginId = typeof body.pluginId === "string" ? body.pluginId.trim() : "";
        const scope = parseScope(body.scope);

        if (!projectId) {
          return sendEnvelope(reply, invalidBody("projectId", "must be a non-empty string"));
        }
        if (!pluginId) {
          return sendEnvelope(reply, invalidBody("pluginId", "must be a non-empty string"));
        }
        if (!scope) {
          return sendEnvelope(reply, invalidBody("scope", "must be 'project' or 'user'"));
        }
        if (body.set !== undefined && !isRecord(body.set)) {
          return sendEnvelope(reply, invalidBody("set", "must be an object mapping relative paths to values"));
        }
        if (
          body.unset !== undefined &&
          (!Array.isArray(body.unset) || body.unset.some((item) => typeof item !== "string" || item.trim() === ""))
        ) {
          return sendEnvelope(reply, invalidBody("unset", "must be an array of non-empty strings"));
        }
        if (body.expectedRevision !== undefined && typeof body.expectedRevision !== "string") {
          return sendEnvelope(reply, invalidBody("expectedRevision", "must be a string"));
        }
        if (body.registrationId !== undefined && typeof body.registrationId !== "string") {
          return sendEnvelope(reply, invalidBody("registrationId", "must be a string"));
        }

        const authz = await authorize(request, reply, projectId, pluginId, scope);
        if (!authz.allowed) {
          return reply;
        }

        const manifestResult = resolveUniqueManifest(options.getManifests(), pluginId);
        if (!manifestResult.ok) {
          return sendEnvelope(reply, manifestResult.envelope);
        }

        const { entry, configSection } = manifestResult;
        const userOverridable = entry.manifest.settings?.userOverridable ?? [];
        const setRecord = (body.set as Record<string, unknown> | undefined) ?? {};
        const unsetList = (body.unset as string[] | undefined) ?? [];

        if (scope === "user" && userOverridable.length === 0) {
          return sendEnvelope(
            reply,
            createErrorEnvelope("KB_PLUGIN_SETTINGS_USER_OVERRIDE_FORBIDDEN", {
              details: { path: `plugins.${configSection}` },
              message: `Plugin "${pluginId}" does not declare any userOverridable settings.`,
            }),
          );
        }

        // Guard against paths attempting to escape `plugins.<configSection>`
        for (const rawPath of [...Object.keys(setRecord), ...unsetList]) {
          if (
            rawPath.startsWith("platform.") ||
            rawPath.startsWith("plugins.") ||
            rawPath.startsWith("adapters.") ||
            rawPath.startsWith("adapterOptions.")
          ) {
            return sendEnvelope(
              reply,
              createErrorEnvelope("KB_CONFIG_INVALID", {
                details: { path: rawPath },
                message: `Setting path "${rawPath}" must be relative to plugin "${pluginId}".`,
              }),
            );
          }
        }

        const executePatch = async (activeRegistrationId?: string) => {
          const current = await resolvePluginSettingsDocument({
            platformRoot: options.platformRoot,
            projectId,
            storeRoot: registry.root,
            configSection,
            manifestPath: entry.pluginRoot ? `${entry.pluginRoot}#manifest` : `${pluginId}#manifest`,
            defaults: entry.manifest.settings?.defaults,
            settingsSchema: entry.manifest.settings?.schema,
            userOverridable,
            userId: scope === "user" ? authz.userId : undefined,
            tenantId: authz.tenantId,
            scope,
          });

          if (body.expectedRevision !== undefined && body.expectedRevision !== current.expectedRevision) {
            throw new ConfigWriteError(
              "KB_CONFIG_CONFLICT",
              `Plugin settings for "${pluginId}" changed since they were loaded.`,
              { path: `plugins.${configSection}` },
            );
          }

          if (scope === "user") {
            await patchUserPluginSettings({
              projectId,
              userId: authz.userId!,
              tenantId: authz.tenantId,
              root: registry.root,
              configSection,
              expectedRevision: current.fileRevision,
              set: setRecord,
              unset: unsetList,
              settingsSchema: entry.manifest.settings?.schema,
              settingsPackageRoot: entry.pluginRoot,
              baseSettings: current.baseEffective,
              userOverridable,
            });
          } else {
            const lowerLayersBase = await resolvePluginSettingsDocument({
              platformRoot: options.platformRoot,
              storeRoot: registry.root,
              configSection,
              manifestPath: entry.pluginRoot ? `${entry.pluginRoot}#manifest` : `${pluginId}#manifest`,
              defaults: entry.manifest.settings?.defaults,
              settingsSchema: entry.manifest.settings?.schema,
              scope: "project",
            });
            await patchProjectPluginSettings({
              projectId,
              root: registry.root,
              configSection,
              expectedRevision: current.fileRevision,
              set: setRecord,
              unset: unsetList,
              settingsSchema: entry.manifest.settings?.schema,
              settingsPackageRoot: entry.pluginRoot,
              baseSettings: lowerLayersBase.baseEffective,
            });
          }

          return buildResponsePayload({
            projectId,
            pluginId,
            configSection,
            entry,
            scope,
            tenantId: authz.tenantId,
            userId: authz.userId,
            registrationId: activeRegistrationId,
          });
        };

        try {
          let payload;
          const context = await resolveProjectExecutionContext(registry, projectId);
          const regOps = registry as Partial<Pick<import("@kb-labs/core-project-registry").ProjectRegistry, "openRegistration" | "withActiveRegistration">>;
          if (regOps.openRegistration && regOps.withActiveRegistration) {
            const registration = await regOps.openRegistration(projectId, context.projectRoot);
            if (body.registrationId && registration.registrationId !== body.registrationId) {
              throw new ConfigWriteError(
                "KB_CONFIG_CONFLICT",
                `Project "${projectId}" was removed and re-registered since settings were opened.`,
                { path: projectId },
              );
            }
            payload = await regOps.withActiveRegistration(registration, () =>
              executePatch(registration.registrationId),
            );
          } else {
            payload = await executePatch();
          }
          return sendData(reply, payload);
        } catch (error) {
          return sendEnvelope(reply, mapConfigError(error));
        }
      },
    );
  };
}
