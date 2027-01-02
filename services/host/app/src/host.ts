/**
 * @module @kb-labs/host-app/host
 *
 * The machine-level host: ONE process, ONE platform launch, ONE external port.
 *
 * It composes the gateway, the marketplace service and the state daemon as
 * {@link HostModule}s of `runHost`. Only the gateway listens on a public
 * address (service transport, `GATEWAY_PORT`, or module default plus offset); marketplace and state bind
 * ephemeral loopback ports that the host resolves itself and injects in-process
 * into the gateway's service transport, so no module addresses are written in
 * config. See ADR-0043 and docs/architecture/target/04-topology.md.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { join } from "node:path";
import type { HttpServiceTransport } from "@kb-labs/shared-http/service-transport";
import {
  loadEffectiveConfig,
  readLivePlatformConfigRevision,
  readMcpPolicy,
  validatePlatformAdapterOptions,
} from "@kb-labs/core-config";
import {
  GATEWAY_SERVICE_NETWORK,
  AdapterConfigError,
  ErrorEnvelopeError,
  catalogEnvironmentVariables,
  createConfiguredActivityService,
  createErrorEnvelope,
  isPluginExecutionApprovedForRoots,
  resolveServiceListenAddress,
  toErrorEnvelope,
  type IDocumentDatabase,
  type IServiceTransport,
} from "@kb-labs/core-platform";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import {
  createProjectRegistry,
  isProjectRegistryError,
  resolvePlatformDataRoot,
  resolveProjectExecutionContext,
} from "@kb-labs/core-project-registry";
import type { IProjectRegistry, ProjectRegistry } from "@kb-labs/core-project-registry";
import { resolvePlatformComponents, platformHasComponent, type PlatformComponent } from "@kb-labs/core-contracts";
import type { PlatformAssemblyHook } from "@kb-labs/core-runtime";
import {
  loadGatewayConfig,
  resolveGatewayConfigRoot,
  startGateway,
  type HostRoutes,
  type UserAuthServerDeps,
} from "@kb-labs/gateway-app";
import type { UnifiedPolicyDecisionPoint } from "@kb-labs/gateway-auth";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { setup as setupMarketplace } from "@kb-labs/marketplace-app";
import { setup as setupState } from "@kb-labs/core-state-daemon";
import {
  installPlatformResolveHook,
  makeAssemblyHook,
  type PlatformResolveHook,
} from "@kb-labs/plugin-runtime";
import {
  defineHostModule,
  runHost,
  type HostConfig,
  type HostModule,
  type ServiceContext,
} from "@kb-labs/shared-daemon";
import { applyHostGatewayPolicy, type GatewayUpstreams } from "./policy.js";
import { MarketplaceClient } from "./marketplace-client.js";
import { registerPluginRegistryRoutes } from "@kb-labs/shared-http";
import { createChildProcessLauncher } from "./project-runtime/launcher.js";
import { createProjectServiceTransport } from "./project-runtime/service-transport.js";
import { selectProjectServiceDeclarations } from "@kb-labs/project-runtime-app";
import {
  ProjectRuntimeManager,
  type ProjectRuntimeManagerOptions,
  type RuntimeLauncher,
} from "./project-runtime/manager.js";
import { createProjectRouting } from "./project-runtime/routing.js";
import { findScheduledProjects } from "./project-runtime/workflow-schedules.js";
import { createProjectsRoutes, buildHostPrincipalFromRequest, type HostRbacDeps } from "./projects-routes.js";
import { verifyTenantProjectOwnership } from "./project-ownership.js";
import {
  collectRegisteredProjectPluginManifests,
  createPluginsRoutes,
  syncHostPluginRbacCatalog,
} from "./plugins-routes.js";
import {
  createPlatformCatalogRefresher,
  reconcilePlatformCatalogOnBoot,
} from "./catalog-refresh.js";
import { createPluginSettingsRoutes } from "./plugin-settings-routes.js";
import { createLauncherControlClient, type LauncherControlClient } from "./launcher-control-client.js";
import { buildPlatformAdminMeta, createPlatformAdaptersRoutes } from "./platform-adapters-routes.js";
import {
  createPlatformUpdatesRoutes,
  readInstalledReceiptVersion,
  readMarketplaceV3InstalledPlugins,
} from "./platform-updates-routes.js";
import {
  authorizeMcpProposalActor,
  createPlatformMcpRoutes,
  resolveMultiTenantHostFlag,
} from "./platform-mcp-routes.js";
import { McpCatalogService } from "./mcp-catalog-service.js";
import { McpOAuthService } from "./mcp-oauth-service.js";
import { McpServerProposalService } from "./mcp-server-proposals.js";
import { LocalBuiltinAccess } from "./local-builtin-access.js";
import { readMcpServersFile } from "@kb-labs/core-config";
import { resolveRuntimeStatePath } from "@kb-labs/core-project-registry";
import { McpTokenVault } from "./mcp-token-vault.js";
import { discoverAdapters } from "@kb-labs/core-runtime";
import { createOnboardingRoute } from "./onboarding-route.js";
import { createPluginEnableProposalService } from "./plugin-enable-proposals.js";
import { sendData, sendEnvelope } from "./envelope.js";
import { shouldRejectWhileDraining, startHostActiveWorkControl } from "./active-work-control.js";
import {
  parseHostSettings,
  type HostModuleId,
  type HostSettings,
} from "./settings.js";
import {
  createGeneratedTransport,
  formatServiceAddressUrl,
  HostServiceTransport,
  INTERNAL_BIND_HOST,
} from "./transport.js";

export const HOST_APP_ID = "kb-host";
const GATEWAY_CONFIG_SCOPE = "platform" as const;

type Teardown = () => Promise<void>;

interface InternalModuleSpec {
  id: Exclude<HostModuleId, "gateway">;
  /** Key in the service transport map; what the gateway upstream points at. */
  serviceId: string;
  upstreamName: string;
  prefix: string;
  rewritePrefix?: string;
  setup: (
    ctx: ServiceContext,
    platformDataRoot: string,
    stateDaemonSecret?: string,
    projectRegistry?: IProjectRegistry,
  ) => Promise<Teardown>;
}

const INTERNAL_MODULES: readonly InternalModuleSpec[] = [
  {
    id: "marketplace",
    serviceId: "marketplace",
    upstreamName: "marketplace",
    prefix: "/api/v1/marketplace",
    setup: (ctx, _platformDataRoot, _secret, projectRegistry) =>
      setupMarketplace(
        ctx,
        projectRegistry
          ? {
              resolveProjectRoot: async (projectId) =>
                (await resolveProjectExecutionContext(projectRegistry, projectId)).projectRoot,
            }
          : undefined,
      ),
  },
  {
    id: "state",
    serviceId: "state-daemon",
    upstreamName: "state",
    prefix: "/api/v1/state",
    // The state daemon serves /state/* and /health at its root.
    rewritePrefix: "",
    setup: (ctx, platformDataRoot, secret) =>
      setupState(ctx, platformDataRoot, secret ? { secret } : undefined),
  },
];

/** What the first module to start resolves once, for every module. */
interface PreparedHost {
  settings: HostSettings;
  upstreams: GatewayUpstreams;
  platformDataRoot: string;
  gatewayAddress?: string;
  components?: readonly PlatformComponent[];
  localMcpAuth: "required" | "optional";
  gatewayInternalSecret: string;
}

function isSelected(settings: HostSettings, id: HostModuleId): boolean {
  return settings.modules.includes(id);
}

function normalizedHost(host: string): string {
  return host.toLowerCase().replace(/^\[|\]$/g, "");
}

/** Only literal numeric loopback IPs are accepted. */
function isStrictLoopbackHost(host: string): boolean {
  const normalized = normalizedHost(host);
  if (isIP(normalized) === 4) {
    return normalized.startsWith("127.");
  }
  return isIP(normalized) === 6 && normalized === "::1";
}

/** Reject transport overrides before module setup can bind or mutate state. */
export function assertInternalBindConfiguration(
  host: string,
  port: number,
  serviceId: string,
  transport: IServiceTransport | undefined,
): void {
  if (!isStrictLoopbackHost(host)) {
    throw new Error(
      `Internal module "${serviceId}" has an incompatible service transport bind configuration.`,
    );
  }
  if (!transport) {
    return;
  }
  const configured = transport.listenAddress?.(serviceId);
  const connection = transport.connectionInfo(serviceId);
  let route: URL | undefined;
  if (connection) {
    try {
      route = new URL(connection.baseUrl);
    } catch {
      throw new Error(
        `Internal module "${serviceId}" has an invalid service transport route.`,
      );
    }
  }
  const incompatibleAddress =
    configured &&
    (!("port" in configured) ||
      configured.port === 0 ||
      (configured.host !== undefined &&
        normalizedHost(configured.host) !== normalizedHost(host)) ||
      configured.port !== port);
  const incompatibleRoute =
    connection &&
    (connection.socketPath !== undefined ||
      !route ||
      route.protocol !== "http:" ||
      !isStrictLoopbackHost(route.hostname) ||
      normalizedHost(route.hostname) !== normalizedHost(host) ||
      !configured ||
      !("port" in configured) ||
      !route.port ||
      Number(route.port) !== port ||
      configured.port !== port);
  if (incompatibleAddress || incompatibleRoute) {
    throw new Error(
      `Internal module "${serviceId}" has an incompatible service transport bind configuration.`,
    );
  }
}

/** Validate the configured route before setup can bind or mutate module state. */
export async function setupValidatedInternalModule(
  validateBindConfiguration: () => void,
  setup: () => Promise<Teardown>,
  validateAddress: () => void,
  onTeardownError: (error: unknown) => void,
): Promise<Teardown> {
  validateBindConfiguration();
  return setupInternalModule(setup, validateAddress, onTeardownError);
}

export async function setupInternalModule(
  setup: () => Promise<Teardown>,
  validate: () => void,
  onTeardownError: (error: unknown) => void,
): Promise<Teardown> {
  const teardown = await setup();
  try {
    validate();
  } catch (error) {
    try {
      await teardown();
    } catch (teardownError) {
      onTeardownError(teardownError);
    }
    throw error;
  }
  return teardown;
}

/** An internal module must publish the loopback address it actually bound. */
function assertInternalAddress(
  ctx: ServiceContext,
  serviceId: string,
  generated: HttpServiceTransport,
): void {
  const address = generated.listenAddress(serviceId);
  const connection = generated.connectionInfo(serviceId);
  let published: URL | undefined;
  if (connection && !connection.socketPath) {
    try {
      published = new URL(connection.baseUrl);
    } catch {
      // Report through the common invalid publication error below.
    }
  }
  const port = published?.port ? Number(published.port) : 0;
  if (
    !address ||
    !("port" in address) ||
    address.port === 0 ||
    !published ||
    published.protocol !== "http:" ||
    !isStrictLoopbackHost(published.hostname) ||
    normalizedHost(published.hostname) !== normalizedHost(ctx.host) ||
    port !== address.port ||
    (ctx.port > 0 && port !== ctx.port)
  ) {
    throw new Error(
      `The host service transport has no matching published TCP address for "${serviceId}".`,
    );
  }
}

/**
 * The internal loopback base URL for a co-located module (ADR-0043), or
 * `undefined` when the transport has no TCP address for it — e.g. the module
 * is disabled by `host.modules`. Used to reach the marketplace module
 * directly, without a second gateway hop.
 */
function internalBaseUrl(
  generated: HttpServiceTransport,
  serviceId: string,
): string | undefined {
  const address = generated.listenAddress(serviceId);
  if (!address || !("port" in address)) {
    return undefined;
  }
  return generated.connectionInfo(serviceId)?.baseUrl;
}

/** Registers several {@link HostRoutes} plugins on the same gateway instance, in order. */
function combineHostRoutes(...routes: HostRoutes[]): HostRoutes {
  return async (app) => {
    for (const route of routes) {
      await app.register(route);
    }
  };
}

function generatedUpstreams(settings: HostSettings): GatewayUpstreams {
  const upstreams: GatewayUpstreams = {};
  for (const spec of INTERNAL_MODULES) {
    if (!isSelected(settings, spec.id)) {
      continue;
    }
    upstreams[spec.upstreamName] = {
      serviceId: spec.serviceId,
      prefix: spec.prefix,
      ...(spec.rewritePrefix !== undefined
        ? { rewritePrefix: spec.rewritePrefix }
        : {}),
    };
  }
  return upstreams;
}

/**
 * Overrides for the project runtime supervisor. Everything has a default taken
 * from the `host` settings; this exists for embedding and tests.
 */
export interface ProjectRuntimeOverrides extends Partial<
  Pick<
    ProjectRuntimeManagerOptions,
    | "idleTimeoutMs"
    | "startTimeoutMs"
    | "startPollMs"
    | "healthIntervalMs"
    | "healthFailureThreshold"
    | "sweepIntervalMs"
    | "reloadDrainTimeoutMs"
    | "restart"
  >
> {
  /** Replaces the child-process launcher. */
  launcher?: RuntimeLauncher;
  /** Script started with node for each runtime; defaults to the `kb-project-runtime` bin. */
  entry?: string;
  /** SIGTERM grace period of the default launcher before SIGKILL. */
  stopTimeoutMs?: number;
}

export interface HostOptions {
  /** Starting directory for project/platform root resolution. */
  startDir?: string;
  /** Entrypoint import.meta.url for installed-mode platform discovery. */
  moduleUrl?: string;
  /** Machine-level project registry; defaults to the one under `KB_HOME` (`~/.kb`). */
  projectRegistry?: IProjectRegistry & Partial<Pick<ProjectRegistry, "openRegistration" | "withActiveRegistration">>;
  projectRuntime?: ProjectRuntimeOverrides;
  /** Optional launcher control client override (used in tests). */
  launcherClient?: LauncherControlClient;
}

/** The `kb-project-runtime` executable that ships with this install. */
function defaultRuntimeEntry(): string {
  return createRequire(import.meta.url).resolve(
    "@kb-labs/project-runtime-app/bin",
  );
}

/**
 * Builds the `runHost` configuration. Async because the internal loopback
 * module addresses are published after each module binds port 0. Each call
 * returns an independent host: nothing here is module-global.
 */
export async function createHostConfig(
  options: HostOptions = {},
): Promise<HostConfig> {
  let stateDaemonUrl: string | undefined;
  let stateDaemonSecret: string | undefined;
  const projectRegistry = options.projectRegistry ?? createProjectRegistry();
  const hostServiceEnvironment: {
    KB_STATE_DAEMON_URL: string | undefined;
    KB_STATE_DAEMON_SECRET?: string | undefined;
    GATEWAY_INTERNAL_SECRET?: string | undefined;
  } = {
    KB_STATE_DAEMON_URL: undefined,
  };
  const generated = createGeneratedTransport({});

  const baseHook = makeAssemblyHook();
  const assemblyHook: PlatformAssemblyHook = (platform, broker, config) => {
    const assembled = baseHook(platform, broker, config);
    // An explicit `adapterOptions.serviceTransport` was already loaded into
    // the container; keep it authoritative for the ids it knows.
    const configured =
      platform.getAdapter<IServiceTransport>("serviceTransport");
    return {
      ...assembled,
      serviceTransport: new HostServiceTransport(generated, configured),
    };
  };

  // One platform per process: plugins loaded from outside the platform root get
  // the host's copy of the platform packages (ADR-0048 D5). Released at the
  // start of host teardown, before awaiting any module cleanup, so even a
  // stalled module cannot leave it installed for the next host in this process.
  let resolveHook: PlatformResolveHook | undefined;
  const releaseResolveHook = (): void => {
    resolveHook?.deregister();
    resolveHook = undefined;
  };

  let preparing: Promise<PreparedHost> | undefined;
  const prepare = (ctx: ServiceContext): Promise<PreparedHost> => {
    preparing ??= (async (): Promise<PreparedHost> => {
      // Before anything can load extension code: plugins loaded from outside the
      // platform root get the host's copy of the platform packages (ADR-0048 D5).
      // If anything below refuses to start, no module teardown ever runs to remove
      // it, so it is removed here instead — otherwise a later host in the same
      // process (as in tests) could never install its own.
      resolveHook = installPlatformResolveHook({
        platformRoot: ctx.platformRoot,
        anchors: options.moduleUrl ? [options.moduleUrl] : [],
        logger: ctx.logger.forComponent("platform-resolve"),
      });
      try {
        if (process.env.KB_SOCKET_PATH) {
          // getListenOptions() would bind every module to the same socket path.
          throw new Error(
            "KB_SOCKET_PATH is set: the host runs several modules in one process and cannot share one socket path between them. Unset it.",
          );
        }
        const gatewayConfigRoot = resolveGatewayConfigRoot(
          ctx,
          GATEWAY_CONFIG_SCOPE,
        );
        const effective = await loadEffectiveConfig({
          platformRoot: ctx.platformRoot,
        });
        const platformConfig = (
          effective?.data as { platform?: unknown } | undefined
        )?.platform;
        const components = resolvePlatformComponents(
          platformConfig && typeof platformConfig === "object" && !Array.isArray(platformConfig)
            ? (platformConfig as Record<string, unknown>).components
            : undefined,
        );
        if (
          platformConfig &&
          typeof platformConfig === "object" &&
          !Array.isArray(platformConfig)
        ) {
          const issues = await validatePlatformAdapterOptions(
            gatewayConfigRoot,
            platformConfig as Record<string, unknown>,
          );
          const issue = issues[0];
          if (issue) {
            throw new AdapterConfigError(
              issue.path,
              issue.message,
              issue.hint ??
                "Correct the adapter option and run `kb-create start` again.",
            );
          }
        }
        const settings = parseHostSettings(
          (effective?.data as { host?: unknown } | undefined)?.host,
        );
        stateDaemonSecret =
          process.env.KB_STATE_DAEMON_SECRET ||
          (settings.auth !== "off" ||
          process.env.KB_SECURED_MODE === "true" ||
          Boolean(process.env.GATEWAY_INTERNAL_SECRET)
            ? randomBytes(32).toString("hex")
            : undefined);
        if (stateDaemonSecret) {
          hostServiceEnvironment.KB_STATE_DAEMON_SECRET = stateDaemonSecret;
        }
        const gatewayInternalSecret =
          process.env.GATEWAY_INTERNAL_SECRET || randomBytes(32).toString("hex");
        hostServiceEnvironment.GATEWAY_INTERNAL_SECRET = gatewayInternalSecret;
        const upstreams = generatedUpstreams(settings);
        let gatewayAddress: string | undefined;
        let localMcpAuth: "required" | "optional" = "required";
        if (isSelected(settings, "gateway")) {
          const gatewayConfig = await loadGatewayConfig(ctx.platformRoot);
          // Dry run: refuse an unsafe exposure before any module binds a port.
          const effectiveGatewayConfig = applyHostGatewayPolicy(gatewayConfig, {
            auth: settings.auth,
            upstreams,
          });
          localMcpAuth =
            settings.auth === "off"
              ? (effectiveGatewayConfig.access?.localMcpAuth ?? "required")
              : "required";
          const listenAddress = resolveServiceListenAddress(
            ctx.platform.getAdapter<IServiceTransport>("serviceTransport"),
            {
              serviceId: GATEWAY_SERVICE_NETWORK.serviceId,
              portEnvVar: GATEWAY_SERVICE_NETWORK.portEnvVar,
              portEnvValue: process.env[GATEWAY_SERVICE_NETWORK.portEnvVar],
              hostEnvValue: process.env[GATEWAY_SERVICE_NETWORK.hostEnvVar],
              defaultPort: GATEWAY_SERVICE_NETWORK.defaultPort,
              defaultHost: GATEWAY_SERVICE_NETWORK.defaultHost,
            },
            ctx.netOffset,
          );
          gatewayAddress = `http://${INTERNAL_BIND_HOST}:${listenAddress.port}`;
        }
        const platformDataRoot = await resolvePlatformDataRoot(
          ctx.platformRoot,
        );
        return {
          settings,
          upstreams,
          platformDataRoot,
          gatewayAddress,
          components,
          localMcpAuth,
          gatewayInternalSecret,
        };
      } catch (error) {
        releaseResolveHook();
        throw error;
      }
    })();
    return preparing;
  };

  const releaseHookBeforeTeardown =
    (teardown: Teardown): Teardown =>
    async () => {
      releaseResolveHook();
      await teardown();
    };
  const skipped = async (): Promise<Teardown> =>
    releaseHookBeforeTeardown(async () => {});

  const internal = INTERNAL_MODULES.map((spec) =>
    defineHostModule({
      id: spec.id,
      serviceId: spec.serviceId,
      // Internal modules never bind beyond loopback; no host env override.
      defaultHost: INTERNAL_BIND_HOST,
      defaultPort: 0,
      setup: async (ctx) => {
        const { settings, platformDataRoot } = await prepare(ctx);
        try {
          const teardown = await (async (): Promise<Teardown> => {
            if (!isSelected(settings, spec.id)) {
              ctx.logger.info("Module disabled by host.modules", {
                moduleId: spec.id,
              });
              return skipped();
            }
            return setupValidatedInternalModule(
              () =>
                assertInternalBindConfiguration(
                  ctx.host,
                  ctx.port,
                  spec.serviceId,
                  ctx.platform.getAdapter<IServiceTransport>("serviceTransport"),
                ),
              () =>
                spec.setup(
                  { ...ctx, logger: ctx.logger.forComponent(spec.id) },
                  platformDataRoot,
                  stateDaemonSecret,
                  projectRegistry,
                ),
              () => assertInternalAddress(ctx, spec.serviceId, generated),
              (teardownError) =>
                ctx.logger.error(
                  "Internal module teardown failed after address validation",
                  undefined,
                  {
                    moduleId: spec.id,
                    error:
                      teardownError instanceof Error
                        ? teardownError.message
                        : String(teardownError),
                  },
                ),
            );
          })();
          return releaseHookBeforeTeardown(teardown);
        } catch (error) {
          releaseResolveHook();
          throw error;
        }
      },
    }),
  );

  const gateway: HostModule = defineHostModule({
    ...GATEWAY_SERVICE_NETWORK,
    id: GATEWAY_SERVICE_NETWORK.serviceId,
    setup: async (ctx) => {
      const {
        settings,
        upstreams,
        gatewayAddress,
        components,
        localMcpAuth,
        gatewayInternalSecret,
      } = await prepare(ctx);
      if (!isSelected(settings, "gateway")) {
        ctx.logger.info("Module disabled by host.modules", {
          moduleId: "gateway",
        });
        return skipped();
      }
      const logger = ctx.logger.forComponent("project-runtime");
      const registry = projectRegistry;
      const withActiveRegistration = registry.withActiveRegistration?.bind(registry);
      const openRegistration = registry.openRegistration?.bind(registry);
      const registryWrites = new Set<Promise<void>>();
      const overrides = options.projectRuntime ?? {};
      const launcher =
        overrides.launcher ??
        createChildProcessLauncher({
          entry: overrides.entry ?? defaultRuntimeEntry(),
          logger,
          // One platform per machine: every project runtime runs on the host's.
          env: {
            KB_HOME: registry.root,
            KB_PLATFORM_ROOT: ctx.platformRoot,
            KB_DEPLOYMENT_MODE: settings.auth === "off" ? "local" : "secured",
            KB_MCP_AUTH_MODE: settings.auth === "off" ? "local" : "secured",
            KB_TENANT_DEFAULT_TIER: process.env.KB_TENANT_DEFAULT_TIER ?? (settings.auth === "off" ? "enterprise" : "pro"),
            KB_MCP_LOCAL_AUTH: localMcpAuth,
            KB_STATE_DAEMON_URL: stateDaemonUrl!,
            KB_GATEWAY_URL: gatewayAddress,
            ...(stateDaemonSecret
              ? { KB_STATE_DAEMON_SECRET: stateDaemonSecret }
              : {}),
            GATEWAY_INTERNAL_SECRET: gatewayInternalSecret,
            ...(settings.auth !== "off"
              ? { KB_SECURED_MODE: "true" }
              : {}),
          },
          ...(components !== undefined ? { components } : {}),
          ...(overrides.stopTimeoutMs !== undefined
            ? { stopTimeoutMs: overrides.stopTimeoutMs }
            : {}),
        });
      const fingerprintDiscoveryObservations =
        ctx.runtime.catalog.discoveryObservationFingerprinter();
      const manager = new ProjectRuntimeManager({
        launcher,
        logger,
        maxActiveProjects: settings.maxActiveProjects,
        idleTimeoutMs:
          overrides.idleTimeoutMs ?? settings.projectIdleTimeoutSec * 1000,
        startTimeoutMs:
          overrides.startTimeoutMs ?? settings.projectStartTimeoutSec * 1000,
        ...(overrides.startPollMs !== undefined
          ? { startPollMs: overrides.startPollMs }
          : {}),
        ...(overrides.healthIntervalMs !== undefined
          ? { healthIntervalMs: overrides.healthIntervalMs }
          : {}),
        ...(overrides.healthFailureThreshold !== undefined
          ? { healthFailureThreshold: overrides.healthFailureThreshold }
          : {}),
        ...(overrides.sweepIntervalMs !== undefined
          ? { sweepIntervalMs: overrides.sweepIntervalMs }
          : {}),
        ...(overrides.reloadDrainTimeoutMs !== undefined
          ? { reloadDrainTimeoutMs: overrides.reloadDrainTimeoutMs }
          : {}),
        ...(overrides.restart ? { restart: overrides.restart } : {}),
        getPluginSetDigest: (project) =>
          fingerprintDiscoveryObservations([ctx.platformRoot, project.root]),
        ...(openRegistration ? { bindRegistration: openRegistration } : {}),
        ...(withActiveRegistration ? { withActiveRegistration } : {}),
        onStarted: (project) => {
          const write = registry
            .touch(project.id)
            .then(() => undefined)
            .catch((error: unknown) => {
              logger.warn("Could not record project use", {
                projectId: project.id,
                error: error instanceof Error ? error.message : String(error),
              });
            })
            .finally(() => registryWrites.delete(write));
          registryWrites.add(write);
        },
      });
      const hostControlCredential =
        process.env[catalogEnvironmentVariables.KB_HOST_CONTROL_TOKEN];
      let hostDraining = false;
      const activeWorkControl = hostControlCredential
        ? await startHostActiveWorkControl(
            hostControlCredential,
            ctx.activeWork,
            manager,
            {
              onDrainStart: () => {
                hostDraining = true;
                manager.beginDrain();
              },
              onDrainEnd: () => {
                hostDraining = false;
                manager.endDrain();
              },
              onShutdown: () => {
                hostDraining = true;
                process.emit("SIGTERM", "SIGTERM");
              },
            },
          )
        : undefined;
      const drainGateRoutes: HostRoutes = Object.assign(
        async (app: Parameters<HostRoutes>[0]) => {
          app.addHook("onRequest", async (request, reply) => {
            if (hostDraining && shouldRejectWhileDraining(request.method, request.url)) {
              return reply.code(503).send({
                ok: false,
                error: "Host is draining for restart.",
              });
            }
          });
        },
        { [Symbol.for("skip-override")]: true },
      );
      const refreshScheduledProjects = async (): Promise<void> => {
        const scheduled = await findScheduledProjects(registry);
        await manager.syncScheduledProjects(scheduled);
      };
      const workflowSelected = platformHasComponent(components, "workflow");
      let scheduleRefreshTimer: NodeJS.Timeout | undefined;
      if (workflowSelected) {
        await refreshScheduledProjects();
        scheduleRefreshTimer = setInterval(() => {
          void refreshScheduledProjects().catch((error: unknown) => {
            logger.warn("Could not refresh scheduled workflow runtime leases", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }, 30_000);
        scheduleRefreshTimer.unref();
      }

      // The marketplace module (if selected) already started listening above
      // (internal modules run before "gateway" in `modules`); reach it on its
      // internal loopback address so `/api/v1/plugins` never opens a second
      // writer of `.kb/marketplace.lock`.
      const authEnabled = settings.auth !== "off";
      const durableDocsAdapter = ctx.platform.isReal("documentDatabase")
        ? ctx.platform.getAdapter<IDocumentDatabase>("documentDatabase")
        : undefined;
      const configuredDocsAdapter =
        durableDocsAdapter ??
        ctx.platform.getAdapter<IDocumentDatabase>("documentDatabase");
      const sharedDocs =
        configuredDocsAdapter ??
        createInMemoryDocumentDatabase();
      let hostRbacDeps: HostRbacDeps | undefined;
      const getRbac = () => hostRbacDeps;

      const marketplaceBaseUrl = isSelected(settings, "marketplace")
        ? internalBaseUrl(generated, "marketplace")
        : undefined;
      const pluginActivity =
        marketplaceBaseUrl && ctx.platform.hasResourceBroker
          ? await createConfiguredActivityService(ctx.platform.documentDatabase, ctx.platform.config)
          : undefined;
      const pluginMarketplace = marketplaceBaseUrl
        ? new MarketplaceClient(marketplaceBaseUrl, gatewayInternalSecret)
        : undefined;
      const getPluginsRbac = () =>
        hostRbacDeps
          ? {
              pdp: hostRbacDeps.pdp,
              rbacPluginCatalog: hostRbacDeps.rbacPluginCatalog,
              getCatalogManifests: () => ctx.runtime.catalog.snapshot().manifests,
              getProjectCatalogManifests: () => collectRegisteredProjectPluginManifests(registry),
              bootstrapTenantId: hostRbacDeps.bootstrapTenantId,
            }
          : undefined;
      const pluginEventLocalesCache = new Map<
        string,
        Record<string, Record<string, string>> | undefined
      >();
      const catalogRefresher = createPlatformCatalogRefresher({
        platformRoot: ctx.platformRoot,
        catalog: ctx.runtime.catalog,
        logger,
        onRefreshed: async () => {
          pluginEventLocalesCache.clear();
          if (hostRbacDeps) {
            await syncHostPluginRbacCatalog(
              getPluginsRbac,
              hostRbacDeps.bootstrapTenantId,
              { throwOnError: true },
            );
          }
        },
      });
      await reconcilePlatformCatalogOnBoot({
        refresher: catalogRefresher,
        bootDiscoveryFingerprint: ctx.runtime.catalog.snapshot().inputFingerprint,
        readDiscoveryFingerprint: () =>
          fingerprintDiscoveryObservations([ctx.platformRoot, ctx.platformRoot]),
      });
      const pluginEnableProposals = pluginMarketplace
        ? createPluginEnableProposalService({
            activity: pluginActivity,
            marketplace: pluginMarketplace,
            authEnabled,
            getRbac: getPluginsRbac,
            docs: sharedDocs,
            logger,
            getCatalogManifests: () => ctx.runtime.catalog.snapshot().manifests,
            onPluginEnabled: async (tenantId) => {
              await catalogRefresher.refreshIfChanged(true);
              await syncHostPluginRbacCatalog(getPluginsRbac, tenantId);
            },
          })
        : undefined;
      const stopPluginEnablePoller = pluginEnableProposals?.startPolling();
      const pluginSettingsRoutes = createPluginSettingsRoutes({
        platformRoot: ctx.platformRoot,
        registry,
        authEnabled,
        getManifests: () => ctx.runtime.catalog.snapshot().manifests,
        getRbac: getPluginsRbac,
      });
      const pluginsRoutes = pluginMarketplace
        ? [
            createPluginsRoutes({
              platformRoot: ctx.platformRoot,
              activity: pluginActivity,
              proposalService: pluginEnableProposals,
              registry,
              marketplace: pluginMarketplace,
              authEnabled,
              getRbac: getPluginsRbac,
              getCatalogManifests: () => ctx.runtime.catalog.snapshot().manifests,
              refreshCatalog: async () => {
                await catalogRefresher.refreshIfChanged(true);
              },
            }),
          ]
        : [];
      const pluginRegistryRoutes: HostRoutes = async (app) =>
        registerPluginRegistryRoutes(app, {
          apiBasePath: "/api/v1",
          getSnapshot: async () => {
            await catalogRefresher.refreshIfChanged();
            return ctx.runtime.catalog.snapshot();
          },
          sendSuccess: sendData,
          sendFailure: (reply, error) =>
            sendEnvelope(reply, toErrorEnvelope(error)),
          securedMode: authEnabled,
          denyWidgetsInSecuredMode: authEnabled,
          isPluginExecutionApproved: (pluginId) =>
            isPluginExecutionApprovedForRoots(pluginId, {
              platformRoot: ctx.platformRoot,
              topology: authEnabled ? 'secured' : 'local',
            }).approved,
          resolveCaller: async (request) => {
            const reqAuth = (request as typeof request & { authContext?: AuthContext }).authContext;
            const isPatCaller = reqAuth?.source === "api-token";
            if (!authEnabled && !isPatCaller) {
              return {
                authenticated: true,
                mode: "local",
                securedMode: false,
                permissions: reqAuth?.permissions ?? ["*"],
              };
            }
            if (!reqAuth) {
              return {
                authenticated: false,
                mode: authEnabled ? "secured" : "local",
                securedMode: authEnabled,
                permissions: [],
              };
            }
            const rawQuery = request.query as Record<string, unknown> | undefined;
            const queryProjectId =
              typeof rawQuery?.projectId === "string"
                ? rawQuery.projectId.trim()
                : undefined;
            if (hostRbacDeps && queryProjectId) {
              const principal = buildHostPrincipalFromRequest(
                request,
                authEnabled ? hostRbacDeps.bootstrapTenantId : "local",
              );
              const scoped = await hostRbacDeps.pdp.enumerateScopedPermissions(principal, {
                projectId: queryProjectId,
              });
              return {
                authenticated: true,
                mode: isPatCaller ? "secured" : authEnabled ? "secured" : "local",
                securedMode: isPatCaller || authEnabled,
                permissions: scoped.permissions,
              };
            }
            return {
              authenticated: true,
              mode: isPatCaller ? "secured" : authEnabled ? "secured" : "local",
              securedMode: isPatCaller || authEnabled,
              permissions: reqAuth.permissions,
            };
          },
        });
      if (isSelected(settings, "marketplace") && !marketplaceBaseUrl) {
        ctx.logger.warn(
          "Marketplace module selected but has no internal address; /api/v1/plugins will not be mounted",
        );
      }

      const projectRouting = createProjectRouting({
        registry,
        manager,
        logger,
      });
      const bootId = randomUUID();
      const installedReceipt = await readInstalledReceiptVersion(ctx.platformRoot);
      const runningPlatformVersion =
        installedReceipt?.version || process.env.KB_PLATFORM_VERSION || undefined;
      const activeConfigRevision = await readLivePlatformConfigRevision(ctx.platformRoot)
        .then((snap) => snap.revision)
        .catch(() => "unknown");
      const launcherClient =
        options.launcherClient ??
        createLauncherControlClient({ platformRoot: ctx.platformRoot });
      const multiTenantHost = resolveMultiTenantHostFlag(
        ctx.runtime.effectiveConfig as Record<string, unknown> | undefined,
      );
      const platformAdaptersRoutes = createPlatformAdaptersRoutes({
        platformRoot: ctx.platformRoot,
        bootId,
        authEnabled,
        multiTenantHost,
        launcherClient,
        activity: pluginActivity,
        platformConfig: ctx.runtime.effectiveConfig as Record<string, unknown> | undefined,
        getRbac: () =>
          hostRbacDeps
            ? {
                pdp: hostRbacDeps.pdp,
                securityAudit: hostRbacDeps.securityAudit,
                bootstrapTenantId: hostRbacDeps.bootstrapTenantId,
              }
            : undefined,
        listInstalledAdapters: async () => {
          const discovered = await discoverAdapters(ctx.platformRoot);
          return [...discovered.values()].map((entry) => ({
            packageName: entry.packageName,
            manifest: entry.module.manifest,
          }));
        },
        getActiveConfigRevision: async () => activeConfigRevision,
      });

      const platformUpdatesRoutes = createPlatformUpdatesRoutes({
        platformRoot: ctx.platformRoot,
        bootId,
        authEnabled,
        multiTenantHost,
        launcherClient,
        platformConfig: ctx.runtime.effectiveConfig as Record<string, unknown> | undefined,
        getRbac: () =>
          hostRbacDeps
            ? {
                pdp: hostRbacDeps.pdp,
                securityAudit: hostRbacDeps.securityAudit,
                bootstrapTenantId: hostRbacDeps.bootstrapTenantId,
              }
            : undefined,
        listInstalledExtensions: async () => {
          const discovered = await discoverAdapters(ctx.platformRoot);
          const adapters = [...discovered.values()].map((entry) => {
            const manifest = entry.module.manifest as unknown as Record<string, unknown>;
            const compat = typeof manifest.compatibility === "object" && manifest.compatibility !== null
              ? (manifest.compatibility as Record<string, unknown>)
              : undefined;
            return {
              id: entry.packageName,
              name:
                typeof manifest.name === "string" && manifest.name.trim()
                  ? manifest.name
                  : entry.packageName,
              kind: "adapter" as const,
              version: entry.module.manifest.version,
              required: true,
              ...(typeof compat?.platformRange === "string" ? { platformRange: compat.platformRange } : {}),
              ...(typeof compat?.sdkRange === "string" ? { sdkRange: compat.sdkRange } : {}),
            };
          });
          const plugins = readMarketplaceV3InstalledPlugins(ctx.platformRoot);
          return [...adapters, ...plugins];
        },
      });

      const resolveGatewayOrigin = (): string => {
        if (gatewayAddress?.trim()) {
          return gatewayAddress.trim();
        }
        const explicit = process.env.KB_GATEWAY_URL?.trim();
        if (explicit) {
          return explicit;
        }
        const rawPort = Number(process.env.GATEWAY_PORT);
        const port = Number.isInteger(rawPort) && rawPort > 0 ? rawPort : 4000;
        return `http://127.0.0.1:${port}`;
      };

      // Require durable shared document storage (`isReal`) for MCP proposals & Activity approvals (fail closed without it).
      const mcpActivity = durableDocsAdapter
        ? (pluginActivity ?? await createConfiguredActivityService(durableDocsAdapter, ctx.platform.config))
        : undefined;

      const mcpServerProposals = new McpServerProposalService({
        platformRoot: ctx.platformRoot,
        docs: durableDocsAdapter,
        activity: mcpActivity,
        requireDurableDocs: true,
        securedMode: authEnabled,
        trustedBuiltinUrlFor: (scope, projectId) => {
          const origin = resolveGatewayOrigin();
          if (scope !== "project" || !projectId || !origin) {
            return undefined;
          }
          return `${origin.replace(/\/+$/, "")}/api/v1/projects/${encodeURIComponent(projectId)}/mcp`;
        },
        authorizeActor: async ({ actorId, proposal }) => {
          if (!authEnabled) {
            return true;
          }
          if (!hostRbacDeps?.pdp) {
            return false;
          }
          const user = await hostRbacDeps.users.getById(actorId);
          if (!user || user.status !== "active" || user.tenantId !== proposal.tenantId) {
            return false;
          }
          return authorizeMcpProposalActor({
            principal: {
              kind: "human",
              tenantId: user.tenantId,
              userId: user.userId,
              isOwner: Boolean(user.isOwner),
              assurance: "browser-operator",
            },
            proposal,
            pdp: hostRbacDeps.pdp,
            bootstrapTenantId: hostRbacDeps.bootstrapTenantId,
            multiTenantHost,
            authEnabled,
          });
        },
      });
      const stopMcpProposalsPoller = mcpServerProposals.startPolling();

      const resolvePublicOAuthOrigin = (): string | undefined => {
        const explicit = process.env.KB_PUBLIC_URL?.trim() || process.env.KB_GATEWAY_URL?.trim();
        if (explicit) {
          return explicit.replace(/\/+$/, "");
        }
        return resolveGatewayOrigin();
      };

      const mcpTokenVault = new McpTokenVault({
        platformRoot: ctx.platformRoot,
        securedMode: authEnabled,
      });
      const mcpOAuthService = new McpOAuthService({
        vault: mcpTokenVault,
        securedMode: authEnabled,
        getGatewayOrigin: resolvePublicOAuthOrigin,
        getAllowedDomains: async () =>
          (await readMcpPolicy(ctx.platformRoot, { securedMode: authEnabled })).allowedRemoteDomains,
      });
      const mcpCatalogService = new McpCatalogService({
        securedMode: authEnabled,
      });

      let localTokenStore: UserAuthServerDeps["apiTokens"] | undefined;
      const localBuiltin = authEnabled ? undefined : new LocalBuiltinAccess(
        mcpTokenVault, resolveGatewayOrigin,
        async projectId => {
          const project = await resolveProjectExecutionContext(registry, projectId);
          return readMcpServersFile(resolveRuntimeStatePath(project.projectRoot, ["agents", "mcp-servers.json"]));
        },
        async tokenId => {
          if (!localTokenStore) { throw new Error("Local token management is unavailable."); }
          await localTokenStore.revokeByUser(tokenId, "local-admin", { realm: "local", tenantId: "local" });
        },
      );
      const platformMcpRoutes = createPlatformMcpRoutes({
        localBuiltin,
        platformRoot: ctx.platformRoot,
        registry,
        authEnabled,
        multiTenantHost,
        docs: sharedDocs,
        activity: mcpActivity,
        proposalService: mcpServerProposals,
        tokenVault: mcpTokenVault,
        oauthService: mcpOAuthService,
        catalogService: mcpCatalogService,
        getGatewayOrigin: resolveGatewayOrigin,
        getInternalSecret: () => gatewayInternalSecret,
        getPluginManifests: () => ctx.runtime.catalog.snapshot().manifests,
        getRbac: () =>
          hostRbacDeps
            ? {
                pdp: hostRbacDeps.pdp,
                users: hostRbacDeps.users,
                ...(hostRbacDeps.sessions ? { sessions: hostRbacDeps.sessions } : {}),
                bootstrapTenantId: hostRbacDeps.bootstrapTenantId,
              }
            : undefined,
        verifyProjectRuntimeToken: (projectId, token) => manager.verifyRuntimeToken(projectId, token),
      });

      function loadPluginEventLocales(
        pluginRoot: string | undefined,
        version: string | undefined,
        localeIds: readonly string[] | undefined,
      ): Record<string, Record<string, string>> | undefined {
        if (!pluginRoot) {
          return undefined;
        }
        const cacheKey = `${pluginRoot}:${version ?? ""}`;
        if (pluginEventLocalesCache.has(cacheKey)) {
          return pluginEventLocalesCache.get(cacheKey);
        }
        const candidates = localeIds && localeIds.length > 0 ? localeIds : ["en", "ru"];
        const result: Record<string, Record<string, string>> = {};
        for (const locale of candidates) {
          const paths = [
            join(pluginRoot, "locales", `${locale}.json`),
            join(pluginRoot, "dist", "locales", `${locale}.json`),
          ];
          for (const filePath of paths) {
            if (!existsSync(filePath)) {
              continue;
            }
            try {
              const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
              if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
                continue;
              }
              const record = parsed as Record<string, unknown>;
              const merged: Record<string, string> = {};
              for (const [key, value] of Object.entries(record)) {
                if (typeof value === "string") {
                  merged[key] = value;
                }
              }
              const ui = record.ui;
              if (typeof ui === "object" && ui !== null && !Array.isArray(ui)) {
                for (const [key, value] of Object.entries(ui as Record<string, unknown>)) {
                  if (typeof value === "string") {
                    merged[key] = value;
                  }
                }
              }
              if (Object.keys(merged).length > 0) {
                result[locale] = merged;
              }
              break;
            } catch {
              continue;
            }
          }
        }
        const value = Object.keys(result).length > 0 ? result : undefined;
        pluginEventLocalesCache.set(cacheKey, value);
        return value;
      }

      const stopGateway = await startGateway(
        { ...ctx, logger: ctx.logger.forComponent("gateway") },
        {
          configScope: GATEWAY_CONFIG_SCOPE,
          documentDatabase: sharedDocs,
          platformAdmin: {
            bootId,
            activeConfigRevision,
            ...(runningPlatformVersion ? { platformVersion: runningPlatformVersion } : {}),
            getAdminMeta: () =>
              buildPlatformAdminMeta({
                platformRoot: ctx.platformRoot,
                platformConfig: ctx.runtime.effectiveConfig as Record<string, unknown> | undefined,
                launcherClient,
              }),
          },
          persistentDocumentDatabase: Boolean(configuredDocsAdapter),
          projectExists: async (tenantId, projectId) => {
            try {
              return await verifyTenantProjectOwnership(
                {
                  authEnabled,
                  multiTenantHost,
                  bootstrapTenantId: hostRbacDeps?.bootstrapTenantId,
                  getProjectById: (id) => registry.getById(id),
                  getProjectAccess: hostRbacDeps?.projectMemberships
                    ? (tId, pId) => hostRbacDeps!.projectMemberships.getProjectAccess(tId, pId)
                    : undefined,
                },
                tenantId,
                projectId,
              );
            } catch {
              return false;
            }
          },
          resolveProjectRoot: async (projectId) => {
            try {
              const found = await registry.getById(projectId);
              return found?.project.path;
            } catch {
              return undefined;
            }
          },
          projectEventManifests: () =>
            ctx.runtime.catalog.snapshot().manifests.map((entry) => {
              const hasEvents = (entry.manifest.exports?.events?.length ?? 0) > 0;
              const locales = hasEvents
                ? loadPluginEventLocales(
                    entry.pluginRoot,
                    entry.manifest.version,
                    entry.manifest.i18n?.locales,
                  )
                : undefined;
              return {
                id: entry.manifest.id ?? entry.pluginId,
                displayName: entry.manifest.display?.name,
                version: entry.manifest.version,
                exports: entry.manifest.exports,
                permissions: entry.manifest.permissions,
                ...(locales ? { locales } : {}),
              };
            }),
          resolveProjectResidency: async (projectId) => {
            try {
              const found = await registry.getById(projectId);
              return found ? (found.project.executionResidency ?? "prefer-local") : undefined;
            } catch (error) {
              if (isProjectRegistryError(error) && error.code === "KB_PROJECT_UNKNOWN") {
                return undefined;
              }
              throw new ErrorEnvelopeError(
                createErrorEnvelope("KB_CONFIG_CONFLICT", {
                  details: { path: `projects/${projectId}/executionResidency` },
                  message:
                    "Failed to verify project execution residency; refusing remote egress (fail-closed).",
                }),
              );
            }
          },
          onUserAuthReady: (userAuth: UserAuthServerDeps) => {
            if (localBuiltin) {
              localTokenStore = userAuth.apiTokens;
              userAuth.bindBuiltinMcp = localBuiltin.bind;
            }
            if (
              userAuth.roles &&
              userAuth.roleBindings &&
              userAuth.projectMemberships &&
              "enumerateScopedPermissions" in userAuth.pdp
            ) {
              hostRbacDeps = {
                pdp: userAuth.pdp as UnifiedPolicyDecisionPoint,
                docs: userAuth.docs,
                users: userAuth.users,
                sessions: userAuth.sessions,
                roles: userAuth.roles,
                roleBindings: userAuth.roleBindings,
                projectMemberships: userAuth.projectMemberships,
                automationGrants: userAuth.automationGrants,
                rbacPluginCatalog: userAuth.rbacPluginCatalog,
                policyRevisions: userAuth.policyRevisions,
                securityAudit: userAuth.securityAudit,
                bootstrapTenantId: userAuth.bootstrapTenantId,
              };
              if (authEnabled || components === undefined || components.length > 0) {
                void syncHostPluginRbacCatalog(getPluginsRbac, userAuth.bootstrapTenantId);
              }
            }
          },
          configure: (config) =>
            applyHostGatewayPolicy(
              {
                ...config,
                studio: {
                  ...(config.studio ?? {}),
                  enabled:
                    (config.studio?.enabled ?? true) &&
                    platformHasComponent(components, "studio"),
                  ...(components !== undefined ? { components: [...components] } : {}),
                },
              },
              { auth: settings.auth, upstreams },
            ),
          projectRouting,
          projectServices: selectProjectServiceDeclarations(components),
          projectServiceTransport:
            createProjectServiceTransport(projectRouting),
          hostRoutes: combineHostRoutes(
            drainGateRoutes,
            createProjectsRoutes({ registry, manager, authEnabled, multiTenantHost, getRbac }),
            createOnboardingRoute({ platformRoot: ctx.platformRoot }),
            pluginRegistryRoutes,
            pluginSettingsRoutes,
            platformAdaptersRoutes,
            platformUpdatesRoutes,
            platformMcpRoutes,
            ...pluginsRoutes,
          ),
          ...(activeWorkControl
            ? { readinessControlAddress: activeWorkControl.address }
            : {}),
          ...(stateDaemonSecret ? { stateDaemonSecret } : {}),
          internalSecret: gatewayInternalSecret,
        },
      );
      return releaseHookBeforeTeardown(async () => {
        if (scheduleRefreshTimer) {
          clearInterval(scheduleRefreshTimer);
        }
        stopPluginEnablePoller?.();
        stopMcpProposalsPoller();
        // Stop taking requests first, then stop the runtimes they were for.
        try {
          await stopGateway();
        } finally {
          try {
            await activeWorkControl?.close();
          } finally {
            await manager.stopAll();
            await Promise.all(registryWrites);
          }
        }
      });
    },
  });

  return {
    appId: HOST_APP_ID,
    projectScope: "platform",
    startDir: options.startDir,
    moduleUrl: options.moduleUrl,
    platform: {
      assemblyHook,
      hostServiceEnvironment,
    },
    // Gateway last: it starts once its upstreams are listening and, torn down
    // in reverse order, stops accepting traffic first.
    modules: [...internal, gateway],
    publishListenAddress: async (module, address) => {
      const serviceId = module.serviceId ?? module.id;
      await generated.publishListenAddress(serviceId, address);
      if (serviceId === "state-daemon") {
        stateDaemonUrl = formatServiceAddressUrl(address.host, address.port);
        hostServiceEnvironment.KB_STATE_DAEMON_URL = stateDaemonUrl;
      }
    },
  };
}

/** Launches the platform once and runs the selected modules until a signal. */
export async function startHost(options: HostOptions = {}): Promise<void> {
  await runHost(await createHostConfig(options));
}
