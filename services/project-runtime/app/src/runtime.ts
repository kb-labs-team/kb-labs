/**
 * @module @kb-labs/project-runtime-app/runtime
 *
 * ONE process for ONE project. It launches the platform once (rooted at the
 * project) and composes the project-scoped services as `runHost` modules. The
 * modules bind ephemeral loopback ports chosen here; the only address the host
 * needs is the guard's `--listen` address. See ADR-0043 (model B) and
 * docs/architecture/target/04-topology.md.
 */

import { realpath } from "node:fs/promises";
import { HttpServiceTransport } from "@kb-labs/shared-http/service-transport";
import type { IServiceTransport, McpProposalReceipt, McpRunnerLeaseReceipt } from "@kb-labs/core-platform";
import { platformHasComponent, type PlatformComponent } from "@kb-labs/core-contracts";
import {
  collectProjectServiceDeclarations,
  type RegisteredServiceCommandOperation,
  type ServiceManifest,
} from "@kb-labs/plugin-contracts";
import { resolveProjectStateDir } from "@kb-labs/core-project-registry";
import {
  NodeRoutedMcpGuard,
  PlatformMcpClient,
  createProjectExecutionConfigResolver,
  requireProjectContext,
  type PlatformAssemblyHook,
} from "@kb-labs/core-runtime";
import {
  installPlatformResolveHook,
  makeAssemblyHook,
  setExecutionConfigResolver,
  setMcpClientFactory,
  type PlatformResolveHook,
} from "@kb-labs/plugin-runtime";
import { setup as setupRest } from "@kb-labs/rest-api-app";
import {
  defineHostModule,
  LOOPBACK_HOST,
  type HostConfig,
  type HostModule,
  type ServiceContext,
} from "@kb-labs/shared-daemon";
import { setup as setupWorkflow } from "@kb-labs/workflow-daemon";
import { workflowServiceOperations } from "@kb-labs/workflow-runtime";
import { projectMcpUiProvider, setupProjectMcp } from "@kb-labs/mcp-app/project-module";
import { manifest as restManifest } from "@kb-labs/rest-api-app/manifest";
import { manifest as workflowManifest } from "@kb-labs/workflow-daemon/manifest";
import { manifest as mcpManifest } from "@kb-labs/mcp-app/manifest";
import type { RuntimeArgs } from "./args.js";
import { createRuntimeGuard } from "./guard.js";
import { RuntimeServiceTransport } from "./transport.js";
import { collectProjectServiceOperations } from "./service-operations.js";
export { collectProjectServiceOperations } from "./service-operations.js";

export const PROJECT_RUNTIME_APP_ID = "kb-project-runtime";

const SAFE_BROKER_CODE_RE = /^KB_[A-Z0-9_]{1,61}$/;
const ALLOWED_LEASE_ENV_VAR_RE = /^KB_MCP_TOKEN(?:_[A-Z0-9_]{1,40})?$/;
const RUNNER_LEASE_TOKEN_RE = /^kbl_pat_[A-Za-z0-9_-]{8,}$/;

export function formatSafeBrokerError(
  action: "acquisition" | "revocation",
  status: number,
  errPayload: { error?: { code?: unknown } } | null,
): string {
  const rawCode = typeof errPayload?.error?.code === "string" ? errPayload.error.code.trim() : "";
  const safeCode = SAFE_BROKER_CODE_RE.test(rawCode) ? rawCode : "";
  return `Runner lease ${action} failed (HTTP ${status}${safeCode ? `, ${safeCode}` : ""}).`;
}

export function parseRunnerLeaseReceipt(data: unknown, now: number = Date.now()): McpRunnerLeaseReceipt {
  if (!data || typeof data !== "object") {
    throw new Error("Runner lease broker returned a malformed receipt.");
  }
  const d = data as Record<string, unknown>;
  if (
    typeof d.leaseId !== "string"
    || d.leaseId.trim().length === 0
    || typeof d.token !== "string"
    || !RUNNER_LEASE_TOKEN_RE.test(d.token)
    || typeof d.expiresAt !== "number"
    || !Number.isFinite(d.expiresAt)
    || d.expiresAt <= now
    || typeof d.envVarName !== "string"
    || !ALLOWED_LEASE_ENV_VAR_RE.test(d.envVarName)
    || (d.isolatedEnvVarName !== undefined
      && (typeof d.isolatedEnvVarName !== "string" || !ALLOWED_LEASE_ENV_VAR_RE.test(d.isolatedEnvVarName)))
  ) {
    throw new Error("Runner lease broker returned a malformed receipt.");
  }
  return {
    leaseId: d.leaseId,
    token: d.token,
    expiresAt: d.expiresAt,
    envVarName: d.envVarName,
    ...(typeof d.isolatedEnvVarName === "string" ? { isolatedEnvVarName: d.isolatedEnvVarName } : {}),
  };
}

export function parseRunnerLeaseRevokeResponse(payload: unknown): void {
  const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const inner = record && record.data && typeof record.data === "object"
    ? (record.data as Record<string, unknown>)
    : record;
  if (!inner || inner.revoked !== true) {
    throw new Error("Runner lease broker returned a malformed revocation confirmation.");
  }
}

export function buildRunnerLeaseRevokeBody(
  projectId: string,
  revokeOpts?: { readonly runId?: string },
): Record<string, unknown> {
  return {
    projectId,
    ...(revokeOpts && "runId" in revokeOpts && revokeOpts.runId !== undefined
      ? { runId: revokeOpts.runId }
      : {}),
  };
}

/** serviceId of the guard in the runtime's transport map. */
const GUARD_SERVICE_ID = "project-runtime";

type Teardown = () => Promise<void>;

/** One project-scoped service the runtime runs. */
export interface ProjectRuntimeModule {
  manifest: ServiceManifest;
  operations?: readonly RegisteredServiceCommandOperation[];
  setup: (ctx: ServiceContext, serviceManifests: readonly ServiceManifest[], options?: { operations: readonly RegisteredServiceCommandOperation[] }) => Promise<Teardown>;
}

/** The project-scoped services composed into every project runtime. */
export const DEFAULT_PROJECT_MODULES: readonly ProjectRuntimeModule[] = [
  { manifest: restManifest, setup: setupRest },
  { manifest: workflowManifest, setup: setupWorkflow, operations: workflowServiceOperations },
  { manifest: mcpManifest, setup: setupProjectMcp },
];

export const PROJECT_SERVICE_DECLARATIONS = collectProjectServiceDeclarations(
  DEFAULT_PROJECT_MODULES.map((module) => module.manifest),
);

/** Select project services from the host's platform-wide optional snapshot. */
export function selectProjectRuntimeModules(
  components: readonly PlatformComponent[] | undefined,
): readonly ProjectRuntimeModule[] {
  return DEFAULT_PROJECT_MODULES.filter((module) => {
    if (module.manifest.projectApi?.serviceId === "workflow") {
      return platformHasComponent(components, "workflow");
    }
    if (module.manifest.projectApi?.serviceId === "mcp") {
      return platformHasComponent(components, "mcp");
    }
    return true;
  });
}

export function selectProjectServiceDeclarations(
  components: readonly PlatformComponent[] | undefined,
) {
  return collectProjectServiceDeclarations(
    selectProjectRuntimeModules(components).map((module) => module.manifest),
  );
}

function projectServiceId(module: ProjectRuntimeModule): string {
  const declaration = module.manifest.projectApi;
  if (!declaration) {
    throw new Error(`Service manifest "${module.manifest.id}" is missing projectApi configuration.`);
  }
  return declaration.serviceId;
}

export interface ProjectRuntimeOptions
  extends Pick<
    RuntimeArgs,
    "projectRoot" | "projectId" | "listen" | "token"
  > {
  /** Defaults to {@link DEFAULT_PROJECT_MODULES}. */
  modules?: readonly ProjectRuntimeModule[];
  /** Entrypoint import.meta.url for installed-mode platform discovery. */
  moduleUrl?: string;
  /** Sends the guard's bound address after every module has published its address. */
  onReady?: (address: { host: string; port: number }) => Promise<void> | void;
  /** Cause reported by the host supervisor for the previous process. */
  previousExitCause?: string;
  /** Host snapshot of platform-wide optional components; omitted in an unrestricted development workspace. */
  components?: readonly PlatformComponent[];
  /** Optional authoritative node-routed MCP guard for unattended automation calls. */
  readonly mcpNodeRoutedGuard?: NodeRoutedMcpGuard;
  /** Optional authoritative resolver returning a server's bound `(projectId, assignedNodeId)`. */
  readonly resolveMcpServerBinding?: (serverId: string) => {
    readonly projectId?: string;
    readonly assignedNodeId?: string;
  } | undefined;
}

/**
 * A module must bind the loopback port the runtime's transport gave it. If the
 * transport does not know the service, runHost falls back to a well-known
 * default port that another project's runtime may already hold: refuse instead.
 */
function assertModuleAddress(
  moduleAddresses: Readonly<Record<string, { host: string; port: number }>>,
  serviceId: string,
): void {
  const address = moduleAddresses[serviceId];
  if (!address || address.port === 0) {
    throw new Error(
      `The project runtime transport has no TCP address for "${serviceId}"; refusing to bind a well-known port.`,
    );
  }
}

/** The platform must be rooted at the project this runtime was started for. */
async function assertProjectRoot(
  ctx: ServiceContext,
  expected: string,
): Promise<void> {
  const actual = await realpath(requireProjectContext(ctx.projectRoot, expected));
  if (actual !== (await realpath(expected))) {
    throw new Error(
      `The platform resolved project root "${actual}" but this runtime serves "${expected}".`,
    );
  }
}

/**
 * Builds the `runHost` configuration of one project runtime. Async because the
 * module addresses are published after each module binds (the transport must
 * exist when adapters are assembled). Every call returns an independent
 * runtime: nothing here is module-global.
 */
export async function createProjectRuntimeConfig(
  options: ProjectRuntimeOptions,
): Promise<HostConfig> {
  if (process.env.KB_SOCKET_PATH) {
    // getListenOptions() would bind every module to the same socket path.
    throw new Error(
      "KB_SOCKET_PATH is set: a project runtime runs several modules in one process and cannot share one socket path between them. Unset it.",
    );
  }

  const modules = options.modules ?? selectProjectRuntimeModules(options.components);
  const serviceOperations = collectProjectServiceOperations(modules);
  const serviceDeclarations = collectProjectServiceDeclarations(
    modules.map((module) => module.manifest),
  );
  if (serviceDeclarations.length !== modules.length) {
    throw new Error("Every project runtime module must declare its project API in the service manifest.");
  }
  const moduleAddresses: Record<string, { host: string; port: number }> = {};

  const services: Record<string, { url: string }> = {
    [GUARD_SERVICE_ID]: {
      url: `http://${options.listen.host}:${options.listen.port}`,
    },
  };
  for (const module of modules) {
    services[projectServiceId(module)] = { url: `http://${LOOPBACK_HOST}:0` };
  }
  const generated = new HttpServiceTransport({ services, offset: 0 });

  const baseHook = makeAssemblyHook();
  const assemblyHook: PlatformAssemblyHook = (platform, broker, config) => {
    const assembled = baseHook(platform, broker, config);
    const configured =
      platform.getAdapter<IServiceTransport>("serviceTransport");
    return {
      ...assembled,
      serviceTransport: new RuntimeServiceTransport(generated, configured, options.projectId),
    };
  };

  // One platform per process: plugins loaded from outside the platform root get
  // the host's copy of the platform packages (ADR-0048 D5). Installed once, by
  // whichever module starts first, and removed by that same module's teardown
  // (modules are torn down in reverse start order, so this runs last) — a fresh
  // runtime in the same process (as in tests) can then install its own.
  let resolveHook: PlatformResolveHook | undefined;
  const releaseResolveHook = (): void => {
    setExecutionConfigResolver(undefined);
    setMcpClientFactory(undefined);
    resolveHook?.deregister();
    resolveHook = undefined;
  };
  const installResolveHook = (ctx: ServiceContext): void => {
    resolveHook = installPlatformResolveHook({
      platformRoot: ctx.platformRoot,
      anchors: options.moduleUrl ? [options.moduleUrl] : [],
      logger: ctx.logger.forComponent("platform-resolve"),
    });
    setExecutionConfigResolver(
      createProjectExecutionConfigResolver({
        platformRoot: ctx.platformRoot,
        projectId: options.projectId,
        storeRoot: process.env.KB_HOME,
        getManifests: () => ctx.runtime.catalog.snapshot().manifests,
      }),
    );
    const failClosedMcpGuard = new NodeRoutedMcpGuard({
      leaseVerifier: {
        getCurrentLease: async () => null,
      },
      isGrantRevoked: async () => true,
    });
    setMcpClientFactory((input) => {
      const projectStateDir = resolveProjectStateDir(options.projectRoot);
      const isAutomationCall =
        input.isAutomation === true || input.automationContext !== undefined;
      const allowPersonalServers =
        !isAutomationCall
        && input.allowPersonalServers === true
        && Boolean(input.tenantId && input.userId);
      const rawOrigin = process.env.KB_GATEWAY_URL?.trim()
        || (Number(process.env.GATEWAY_PORT) > 0 ? `http://127.0.0.1:${process.env.GATEWAY_PORT}` : undefined);
      const origin = rawOrigin ? new URL(rawOrigin).origin : undefined;
      return new PlatformMcpClient({
        // The Host grant belongs to the verified local operator. The governance
        // layer excludes delegated callers even when no bearer header survives IPC.
        ...(origin && allowPersonalServers && input.projectId === options.projectId
          && process.env.KB_MCP_AUTH_MODE === "local"
          ? { trustedBuiltinUrl: `${origin}/api/v1/projects/${encodeURIComponent(options.projectId)}/mcp` }
          : {}),
        platformRoot: ctx.platformRoot,
        projectStateDir,
        cwd: options.projectRoot,
        securedMode: input.securedMode === true,
        tenantId: input.tenantId,
        userId: input.userId,
        allowPersonalServers,
        ...(isAutomationCall
          ? {
              nodeRoutedGuard: options.mcpNodeRoutedGuard ?? failClosedMcpGuard,
              automationContext: input.automationContext,
              resolveServerBinding: options.resolveMcpServerBinding,
            }
          : {}),
        hostRpcHandler: async (rpcInput) => {
          if (!origin) {
            throw new Error("Gateway URL is not configured for Host-side MCP execution.");
          }
          if (input.securedMode === true && !input.authHeaders?.authorization && !input.authHeaders?.cookie) {
            throw new Error("Authenticated caller credentials are required for Host-side MCP execution.");
          }
          const res = await fetch(`${origin}/api/v1/platform/mcp/execute`, {
            redirect: "error",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-kb-project-runtime-token": options.token,
              "x-kb-mcp-plugin-id": input.pluginId,
              ...input.authHeaders,
            },
            body: JSON.stringify({
              projectId: options.projectId,
              serverId: rpcInput.serverId,
              method: rpcInput.method,
              params: rpcInput.params,
            }),
            ...(rpcInput.signal ? { signal: rpcInput.signal } : {}),
          });
          const payload = (await res.json().catch(() => null)) as {
            data?: { result?: unknown };
            error?: { message?: string };
          } | null;
          if (!res.ok || !payload?.data) {
            throw new Error(payload?.error?.message ?? `Host-side MCP execution failed (HTTP ${res.status}).`);
          }
          return payload.data.result;
        },
        proposeHandler: async (proposal) => {
          const rawOrigin = process.env.KB_GATEWAY_URL?.trim()
            || (Number(process.env.GATEWAY_PORT) > 0 ? `http://127.0.0.1:${process.env.GATEWAY_PORT}` : undefined);
          if (!rawOrigin) {
            throw new Error("Gateway URL is not configured for MCP server proposals.");
          }
          if (input.securedMode === true && !input.authHeaders?.authorization && !input.authHeaders?.cookie) {
            throw new Error("Authenticated caller credentials are required to submit MCP server proposals in secured mode.");
          }
          const origin = new URL(rawOrigin).origin;
          const scope = proposal.scope ?? "project";
          const res = await fetch(`${origin}/api/v1/platform/mcp/proposals`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...input.authHeaders,
            },
            body: JSON.stringify({
              scope,
              ...(scope === "project" ? { projectId: options.projectId } : {}),
              operation: proposal.operation,
              serverId: proposal.serverId,
              ...(proposal.config ? { config: proposal.config } : {}),
              ...(proposal.reason ? { reason: proposal.reason } : {}),
              ...(proposal.sessionId ? { sessionId: proposal.sessionId } : {}),
            }),
          });
          const payload = (await res.json().catch(() => null)) as {
            data?: { proposal?: McpProposalReceipt };
            error?: { message?: string };
          } | null;
          if (!res.ok || !payload?.data?.proposal) {
            throw new Error(payload?.error?.message ?? `MCP proposal request failed (HTTP ${res.status}).`);
          }
          return payload.data.proposal;
        },
        acquireRunnerLeaseHandler: async (leaseInput) => {
          if (isAutomationCall || !allowPersonalServers || !origin) {
            return null;
          }
          if (input.securedMode === true && !input.authHeaders?.authorization && !input.authHeaders?.cookie) {
            return null;
          }
          const res = await fetch(`${origin}/api/v1/platform/mcp/runner-leases`, {
            redirect: "error",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-kb-project-runtime-token": options.token,
              "x-kb-mcp-plugin-id": input.pluginId,
              ...input.authHeaders,
            },
            body: JSON.stringify({
              projectId: options.projectId,
              runId: leaseInput.runId,
              backendId: leaseInput.backendId,
              executionScope: leaseInput.executionScope,
              ...(leaseInput.ttlMs !== undefined ? { ttlMs: leaseInput.ttlMs } : {}),
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            const errPayload = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
            throw new Error(formatSafeBrokerError("acquisition", res.status, errPayload));
          }
          const payload = (await res.json().catch(() => null)) as {
            data?: {
              leaseId?: unknown;
              token?: unknown;
              expiresAt?: unknown;
              envVarName?: unknown;
              isolatedEnvVarName?: unknown;
            };
          } | null;
          return parseRunnerLeaseReceipt(payload?.data);
        },
        revokeRunnerLeaseHandler: async (leaseId, revokeOpts) => {
          if (!origin || !leaseId) {
            throw new Error("Runner lease revocation broker is unavailable.");
          }
          const res = await fetch(`${origin}/api/v1/platform/mcp/runner-leases/${encodeURIComponent(leaseId)}/revoke`, {
            redirect: "error",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-kb-project-runtime-token": options.token,
              "x-kb-mcp-plugin-id": input.pluginId,
              ...input.authHeaders,
            },
            body: JSON.stringify(buildRunnerLeaseRevokeBody(options.projectId, revokeOpts)),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            const errPayload = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
            throw new Error(formatSafeBrokerError("revocation", res.status, errPayload));
          }
          const confirmPayload = await res.json().catch(() => null);
          parseRunnerLeaseRevokeResponse(confirmPayload);
        },
      });
    });
  };

  const serviceModules = modules.map((spec, index) =>
    defineHostModule({
      id: projectServiceId(spec),
      serviceId: projectServiceId(spec),
      ...(projectServiceId(spec) === 'rest' ? { projectRuntimeToken: options.token } : {}),
      defaultPort: 0,
      // Project services never bind beyond loopback and take no env override.
      defaultHost: LOOPBACK_HOST,
      setup: async (ctx) => {
        try {
          if (index === 0) {
            // launchPlatform loads .env files after the launcher sanitizes the
            // child environment; keep an explicit local-mode project runtime
            // from re-entering secured mode via a stray platform/project .env,
            // while preserving GATEWAY_INTERNAL_SECRET so Gateway -> runtime
            // forwarded identity (including local scoped PATs) stays verified.
            if (process.env.KB_MCP_AUTH_MODE === "local") {
              delete process.env.KB_SECURED_MODE;
            }
            installResolveHook(ctx);
          }
          await assertProjectRoot(ctx, options.projectRoot);
          const teardown = await spec.setup(
            { ...ctx, logger: ctx.logger.forComponent(spec.manifest.id) },
            modules.map((module) => module.manifest),
            projectServiceId(spec) === 'mcp'
              ? { operations: serviceOperations }
              : undefined,
          );
          assertModuleAddress(moduleAddresses, projectServiceId(spec));
          if (index === 0) {
            return async () => {
              try {
                await teardown();
              } finally {
                releaseResolveHook();
              }
            };
          }
          return teardown;
        } catch (error) {
          if (index === 0) {
            releaseResolveHook();
          }
          throw error;
        }
      },
    }),
  );

  // Last: it answers only once every module is listening, so a healthy guard
  // means a started runtime; torn down first, it stops accepting traffic first.
  const guard: HostModule = defineHostModule({
    id: "guard",
    serviceId: GUARD_SERVICE_ID,
    defaultPort: 0,
    defaultHost: options.listen.host,
    setup: async (ctx) => {
      const server = createRuntimeGuard({
        token: options.token,
        projectId: options.projectId,
        projectRoot: options.projectRoot,
        modules: moduleAddresses,
        logger: ctx.logger.forComponent("guard"),
        listActiveWork: () => ctx.activeWork.list(),
      });
      const address = await server.listen({ host: ctx.host, port: ctx.port });
      await ctx.publishListenAddress(address);
      await options.onReady?.(address);
      const executionBackend = ctx.platform.hasExecutionBackend
        ? ctx.platform.executionBackend
        : undefined;
      if (
        executionBackend?.executionMode === "worker-pool"
        && typeof executionBackend.start === "function"
      ) {
        const prewarmLogger = ctx.logger.forComponent("worker-pool-prewarm");
        void executionBackend.start().then(
          (outcome) => {
            if (outcome.status === "recovering") {
              prewarmLogger.warn("Worker pool prewarm is recovering", {
                projectId: options.projectId,
                outcome,
              });
            } else {
              prewarmLogger.debug("Worker pool prewarm completed", {
                projectId: options.projectId,
                status: outcome.status,
              });
            }
          },
          (error: unknown) => {
            prewarmLogger.warn("Worker pool prewarm failed", {
              projectId: options.projectId,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
      }
      return () => server.close();
    },
  });

  return {
    appId: PROJECT_RUNTIME_APP_ID,
    projectScope: "required",
    projectId: options.projectId,
    startDir: options.projectRoot,
    moduleUrl: options.moduleUrl,
    previousExitCause: options.previousExitCause,
    platform: { assemblyHook, uiProvider: projectMcpUiProvider },
    modules: [...serviceModules, guard],
    publishListenAddress: async (module, address) => {
      const serviceId = module.serviceId ?? module.id;
      await generated.publishListenAddress(serviceId, address);
      if (serviceId !== GUARD_SERVICE_ID) {
        moduleAddresses[serviceId] = address;
      }
    },
  };
}
