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

import { realpath } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createErrorEnvelope, isErrorEnvelope, toErrorEnvelope, type ActivityService, type ErrorEnvelope } from "@kb-labs/core-platform";
import { activityIdentity } from "@kb-labs/gateway-contracts";
import { projectErrorEnvelope, resolveProjectExecutionContext } from "@kb-labs/core-project-registry";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import type { HostRoutes } from "@kb-labs/gateway-app";
import { invalidBody, sendData, sendEnvelope } from "./envelope.js";
import { MarketplaceClientError, type MarketplaceClient } from "./marketplace-client.js";
import { trackMarketplaceInstall } from "./marketplace-install-activity.js";

export interface PluginsRoutesOptions {
  platformRoot?: string;
  activity?: ActivityService;
  registry: IProjectRegistry;
  marketplace: MarketplaceClient;
}

interface EnableDisableBody {
  projectId?: unknown;
  packageId?: unknown;
}

interface InstallBody {
  projectId?: unknown;
  spec?: unknown;
}

interface InstallRegistryBody {
  projectId?: unknown;
  spec?: unknown;
}

/** Resolves a registered project id to its absolute path. */
async function resolveProjectRoot(registry: IProjectRegistry, projectId: string): Promise<string> {
  const context = await resolveProjectExecutionContext(registry, projectId);
  return context.projectRoot;
}

/** Marketplace enable/disable throws a plain `Error` for an unknown package id (500). */
function marketplaceErrorEnvelope(error: MarketplaceClientError, plugin: string): ErrorEnvelope {
  if (error.status === 404) {
    return createErrorEnvelope("KB_PLUGIN_NOT_FOUND", {
      details: { plugin },
      cause: "The package was not found in the Marketplace Registry.",
    });
  }
  try {
    const body: unknown = JSON.parse(error.body);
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

/**
 * Builds the `/api/v1/plugins` Fastify plugin. The gateway mounts it as
 * {@link HostRoutes} via `GatewayEmbedOptions.hostRoutes`.
 */
export function createPluginsRoutes(options: PluginsRoutesOptions): HostRoutes {
  const { registry, marketplace, activity } = options;

  function installContext(request: FastifyRequest & { authContext?: Parameters<typeof activityIdentity>[0] }, projectId: string) {
    if (!request.authContext) { return undefined; }
    return activityIdentity(request.authContext, projectId);
  }

  async function setEnabled(
    request: FastifyRequest<{ Body: EnableDisableBody }>,
    reply: FastifyReply,
    enabled: boolean,
  ) {
    const { projectId, packageId } = request.body ?? {};
    if (!requireString(reply, projectId, "projectId") || !requireString(reply, packageId, "packageId")) {
      return reply;
    }
    try {
      const projectRoot = await resolveProjectRoot(registry, projectId);
      await marketplace.setEnabled({ packageId, scope: "project", projectRoot }, enabled);
      return sendData(reply, { id: packageId, enabled, scope: "project" });
    } catch (error) {
      if (error instanceof MarketplaceClientError) {
        return sendEnvelope(reply, marketplaceErrorEnvelope(error, packageId));
      }
      return sendEnvelope(reply, projectErrorEnvelope(error));
    }
  }

  return async function pluginsRoutes(app: FastifyInstance) {
    app.get<{ Querystring: { projectId?: string } }>(
      "/api/v1/plugins",
      async (request, reply) => {
        const { projectId } = request.query;
        if (!requireString(reply, projectId, "projectId")) {
          return reply;
        }
        try {
          const projectRoot = await resolveProjectRoot(registry, projectId);
          // A development checkout can own both roles. Its shared lock belongs
          // to the platform (S-179.36). Never promote a project write to it.
          const shared = options.platformRoot && await realpath(options.platformRoot) === projectRoot;
          const data = await marketplace.listPackages(shared
            ? { kind: "plugin", scope: "platform" }
            : { kind: "plugin", scope: "project", projectRoot });
          return sendData(reply, data.entries);
        } catch (error) {
          if (error instanceof MarketplaceClientError) {
            return sendEnvelope(reply, toErrorEnvelope(error));
          }
          return sendEnvelope(reply, projectErrorEnvelope(error));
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

    app.post<{ Body: InstallBody }>("/api/v1/plugins/install", async (request, reply) => {
      const { projectId, spec } = request.body ?? {};
      if (!requireString(reply, projectId, "projectId") || !requireString(reply, spec, "spec")) {
        return reply;
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const result = await trackMarketplaceInstall(activity, installContext(request, projectId), spec,
          () => marketplace.installPackages({ specs: [spec], scope: "project", projectRoot }));
        return sendData(reply, result, 201);
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendEnvelope(reply, marketplaceErrorEnvelope(error, spec));
        }
        return sendEnvelope(reply, projectErrorEnvelope(error));
      }
    });

    app.post<{ Body: InstallRegistryBody }>("/api/v1/plugins/install-from-registry", async (request, reply) => {
      const { projectId, spec } = request.body ?? {};
      if (!requireString(reply, projectId, "projectId") || !requireString(reply, spec, "spec")) {
        return reply;
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        const result = await trackMarketplaceInstall(activity, installContext(request, projectId), spec,
          () => marketplace.installRegistryPackage({ spec, scope: "project", projectRoot }));
        return sendData(reply, result, 201);
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendEnvelope(reply, marketplaceErrorEnvelope(error, spec));
        }
        return sendEnvelope(reply, projectErrorEnvelope(error));
      }
    });

    app.post<{ Body: EnableDisableBody }>("/api/v1/plugins/uninstall", async (request, reply) => {
      const { projectId, packageId } = request.body ?? {};
      if (!requireString(reply, projectId, "projectId") || !requireString(reply, packageId, "packageId")) {
        return reply;
      }
      try {
        const projectRoot = await resolveProjectRoot(registry, projectId);
        await marketplace.uninstallPackages({ packageIds: [packageId], scope: "project", projectRoot });
        return sendData(reply, { id: packageId, removed: true });
      } catch (error) {
        if (error instanceof MarketplaceClientError) {
          return sendEnvelope(reply, marketplaceErrorEnvelope(error, packageId));
        }
        return sendEnvelope(reply, projectErrorEnvelope(error));
      }
    });
  };
}
