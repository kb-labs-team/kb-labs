import Fastify from "fastify";
import type { RouteOptions } from 'fastify';
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import fastifyCookie from "@fastify/cookie";
import fastifyCors from "@fastify/cors";
import fastifyHttpProxy from "@fastify/http-proxy";
import { platform, getAdapterStatus } from "@kb-labs/core-runtime";
import {
  createHttpLogger,
  logRequestCompleted,
  resolveRequestKind,
  createServiceReadyResponse,
  registerOpenAPI,
} from "@kb-labs/shared-http";
import {
  PricingCatalogService,
  createErrorEnvelope,
  logDiagnosticEvent,
  type LegacyPricingConfigInput,
  type PlatformAuditStore,
  type ICache,
  type ILogger,
  type IServiceTransport,
  type ProjectServiceConnectionInfo,
} from "@kb-labs/core-platform";
import type { BaseDocument, IDocumentDatabase, IDocumentTransaction, IEventBus, IKVStore } from "@kb-labs/core-platform/adapters";
import {
  PERMISSIONS,
  permissionSetAllows,
  type AuthenticatedPrincipal,
  type HumanAssurance,
  type IdentityProviderDeps,
} from "@kb-labs/core-contracts";
import type { GatewayConfig } from "@kb-labs/gateway-contracts";
import { resolveGatewayPressureConfig } from "@kb-labs/gateway-contracts";
import type {
  IEntityRegistry,
  PluginCallerDescriptor,
  ProjectServiceDeclaration,
} from "@kb-labs/plugin-contracts";
import {
  HostDescriptorSchema,
  HostListResponseSchema,
  HostRegistrationSchema,
  INTERNAL_SECRET_HEADER,
  type PlatformEvent,
} from "@kb-labs/gateway-contracts";
import {
  AuthService,
  type AccountProvisioningConfig,
  type AccountResolver,
  type AdapterPackagePolicyOptions,
  type ApiTokensStore,
  type AuthConfigurationService,
  type AuthProviderInstancesStore,
  type AuthReadiness,
  type AuthTransactionStore,
  type AutomationGrantsStore,
  type CredentialsStore,
  type IPolicyDecisionPoint,
  type IdpGroupMappingsStore,
  type InvitesStore,
  type JwtConfig,
  type MembershipsStore,
  type OAuthStateStore,
  type PlatformAppsStore,
  type PolicyRevisionsStore,
  type ProjectMembershipsStore,
  type ProviderRegistry,
  type RateLimiter,
  type RbacPluginCatalogStore,
  type RecoveryTokensStore,
  type AuthorRecoveryCodesStore,
  type RegistryAuthorService,
  type RoleBindingsStore,
  type RolesStore,
  type RuntimeAuthConfigManager,
  type SecurityAuditStore,
  type SessionsStore,
  type TenantResolver,
  type UnifiedPolicyDecisionPoint,
  type UserIdentitiesStore,
  type UsersStore,
} from "@kb-labs/gateway-auth";
import { resolveAccess } from "./access.js";
import { createAuthMiddleware } from "./auth/middleware.js";
import { sendAuthError } from "./auth/error-response.js";
import { authContextToPrincipal } from "./auth/session-assurance.js";
import { authRejectionEnvelope, extractBearerToken, gatewayRequestUrl } from "./auth/tokens.js";
import { registerAuthHealthRoute } from "./auth/health-route.js";
import {
  registerAuthRoutes,
  type MachineAuthRoutesUserExt,
} from "./auth/routes.js";
import {
  registerUserAuthRoutes,
  createUserRefreshFn,
  type UserAuthServiceForRoutes,
  type UserAuthRouteDeps,
} from "./auth/user-routes.js";
import {
  createRunnerLeaseInternalAuthRejectionAuditor,
  registerRunnerLeaseRoutes,
} from "./auth/runner-lease-routes.js";
import type { RegistryAuthorRateLimitConfig } from "./auth/registry-author-routes.js";
import { registerExecuteRoutes } from "./execute/routes.js";
import { registerLLMGatewayRoutes } from "./llm/routes.js";
import { createGatewayQuotaEngine } from "./llm/budget-guard.js";
import { registerQuotaRoutes } from "./quotas/routes.js";
import { QuotaAlertOutboxWorker } from "./quotas/alert-outbox-worker.js";
import { registerTelemetryRoutes } from "./telemetry/routes.js";
import { registerPlatformRoutes } from "./platform/routes.js";
import { registerGatewayAdminRoutes, type PlatformAdminMeta } from "./platform/admin-routes.js";
import { registerAuditLogsRoutes } from "./platform/audit-logs-routes.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { registerAggregatedDocsRoutes } from "./docs/routes.js";
import { HostRegistry } from "./hosts/registry.js";
import {
  mintLogExportPermit,
  registerHostLogRoutes,
} from "./hosts/log-ingest-routes.js";
import { attachGatewayWs, type SocketWsUpstream } from "./ws/gateway-ws.js";
import { GatewayObservabilityCollector } from "./observability/collector.js";
import { gatewayObservabilityHealthResponseSchema } from "./observability/health-response-schema.js";
import { registerGatewayUxBoundary } from './ux-boundary.js';
import { registerInternalRoutes } from "./internal/routes.js";
import {
  createPressureOnRequest,
  createPressurePreHandler,
  createPressureOnResponse,
} from "./pressure/index.js";
import { globalDispatcher } from "./hosts/dispatcher.js";
import { executionRegistry } from "./execute/execution-registry.js";
import {
  CORRELATION_RUNS_COLLECTION,
  ConnectionStore,
  CorrelationRollupStore,
  EventInboxStore,
  ExecutionLeaseQueue,
  ExecutionMeteringJournal,
  LeaseOwnershipError,
  StaleLeaseEpochError,
  SubscriptionStore,
  TriggerLoopGuard,
  WaitForwardStore,
  buildAdminNodeOnboardingBundle,
  extractEventCorrelationKey,
  type WaitForwardObligation,
} from "@kb-labs/gateway-core";
import { registerConnectionRoutes } from "./connections/routes.js";
import { registerEventEmitRoutes } from "./events/routes.js";
import type { ProjectEventManifest } from "./events/catalog.js";
import { registerTriggerRoutes } from "./triggers/routes.js";
import {
  TriggerDispatcher,
  type ITriggerLoopGuard,
  type SubmitAutomationResult,
} from "./triggers/dispatcher.js";
import {
  TriggerProposalStore,
  registerTriggerProposalRoutes,
} from "./triggers/proposals.js";
import { createDurableWebhookBridge } from "./webhook/durable-adapter.js";
import {
  PreviewTunnelManager,
  registerPreviewDomainHook,
  registerPreviewRoutes,
  type PreviewProxyHandler,
} from "./preview/routes.js";
import {
  createStudioStatic,
  createStudioUrlRewriter,
} from "./studio/static.js";
import { registerWebhookAdminRoutes } from "./webhook/admin-routes.js";
import { WebhookHistoryStore } from './webhook/history-store.js';
import {
  registerWebhookRoutes,
  type WebhookManifestEntry,
} from "./webhook/router.js";
import {
  attachStateDaemonSecretHeader,
  registerProjectRoutes,
  registerProjectWsRejectionCleanup,
  rewriteStaticProxyRequestHeaders,
  type ProjectRouting,
} from "./project-routing.js";
import { isTrustedGatewayOrigin } from "./project-origin.js";
import type { HostRoutes } from "./host-routes.js";

/**
 * User-auth dependencies injected from bootstrap. All fields optional so
 * the server can start without a documentDatabase adapter (degraded mode).
 */
export interface UserAuthServerDeps {
  bindBuiltinMcp?: UserAuthRouteDeps['bindBuiltinMcp'];
  userAuthService: UserAuthServiceForRoutes;
  users: UsersStore;
  memberships: MembershipsStore;
  sessions: SessionsStore;
  apiTokens: ApiTokensStore;
  platformApps?: PlatformAppsStore;
  invites: InvitesStore;
  authAudit: PlatformAuditStore;
  providers: ProviderRegistry;
  getProviders?: () => ProviderRegistry;
  setProviders?: (next: ProviderRegistry) => void;
  providerDeps?: IdentityProviderDeps;
  pdp: IPolicyDecisionPoint;
  tenantResolver: TenantResolver;
  /** Tenant to use when the Host header resolves no tenant and the request body carries
   *  none either (direct/local gateway access with no subdomain routing). Without this,
   *  such logins silently look up tenantId `''` and always fail with invalid_credentials,
   *  even for the correct password — see bootstrapTenantId in bootstrap.ts. */
  bootstrapTenantId: string;
  cookieSecure: boolean;
  accessTtlSec: number;
  refreshTtlSec: number;
  inviteTtlMs: number;
  rateLimiter?: RateLimiter;
  authRateLimit?: {
    loginPerIpPerMinute: number;
    loginPerEmailPerMinute: number;
  };
  /** OAuth state store (KV-backed). When present, redirect/OAuth routes are registered. */
  oauthState?: OAuthStateStore;
  /** Per-IP callback rate-limit for the OAuth callback. */
  oauthCallbackPerIpPerMinute?: number;
  /** Evaluates auth readiness (admin present, secret sane). Enables `GET /health/auth`. */
  authReadiness?: () => Promise<AuthReadiness>;
  // ADR-0063 stores & context
  docs?: IDocumentDatabase;
  kv?: IKVStore;
  eventBus?: IEventBus;
  platformRoot?: string;
  catalog?: IEntityRegistry;
  policyRevisions?: PolicyRevisionsStore;
  securityAudit?: SecurityAuditStore;
  roles?: RolesStore;
  roleBindings?: RoleBindingsStore;
  projectMemberships?: ProjectMembershipsStore;
  idpGroupMappings?: IdpGroupMappingsStore;
  automationGrants?: AutomationGrantsStore;
  rbacPluginCatalog?: RbacPluginCatalogStore;
  authProviderInstances?: AuthProviderInstancesStore;
  userIdentities?: UserIdentitiesStore;
  authTransactions?: AuthTransactionStore;
  recoveryTokens?: RecoveryTokensStore;
  authorRecoveryCodes?: AuthorRecoveryCodesStore;
  registryAuthorService?: RegistryAuthorService;
  publicSignupEnabled?: boolean;
  isPublicSignupSuspended?: () => boolean;
  registryAuthorRateLimit?: RegistryAuthorRateLimitConfig;
  accountResolver?: AccountResolver;
  trustedProxyCidrs?: readonly string[];
  provisioning?: AccountProvisioningConfig;
  getProvisioning?: (tenantId?: string) => AccountProvisioningConfig;
  ensureAuthConfigFresh?: (tenantId: string) => Promise<unknown>;
  credentials?: CredentialsStore;
  runtimeAuthConfig?: RuntimeAuthConfigManager;
  authConfigurationService?: AuthConfigurationService;
  adapterPackagePolicy?: AdapterPackagePolicyOptions;
  projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
}

/**
 * Public base URL of the gateway: GATEWAY_PUBLIC_URL when set, then an
 * explicitly configured installation gatewayUrl, otherwise the loopback URL of
 * the resolved listen port.
 */
export function resolvePublicUrl(listenPort: number, configuredUrl?: string): string {
  const envUrl = process.env.GATEWAY_PUBLIC_URL?.trim();
  if (envUrl) {
    return envUrl;
  }
  const explicit = configuredUrl?.trim();
  if (explicit) {
    return explicit;
  }
  return `http://localhost:${listenPort}`;
}

export function resolveTrustProxy(raw: string | undefined): boolean | string | string[] {
  const value = raw?.trim();
  if (!value) {
    return 'loopback';
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  if (value.includes(',')) {
    return value.split(',').map((entry) => entry.trim()).filter(Boolean);
  }
  return value;
}

export interface GatewayPlatformAdminOptions {
  bootId?: string;
  activeConfigRevision?: string;
  platformVersion?: string;
  getAdminMeta?: () => Promise<PlatformAdminMeta>;
}

export interface DistributedExecutionServerOptions {
  readonly docs?: IDocumentDatabase;
  readonly leaseQueue?: ExecutionLeaseQueue;
  readonly meteringJournal?: ExecutionMeteringJournal;
  readonly controlPlaneExecutor?: (payload: Record<string, unknown>) => Promise<unknown>;
  readonly previewDomain?: string;
  readonly studioDomain?: string;
  readonly previewProxy?: PreviewProxyHandler;
  readonly now?: () => number;
  readonly docsUrl?: string;
  readonly projectExists?: (tenantId: string, projectId: string) => Promise<boolean>;
  readonly resolveProjectResidency?: (
    projectId: string,
    namespaceId: string,
  ) => Promise<'local-only' | 'prefer-local' | 'prefer-cloud' | undefined>;
  readonly resolveProjectRoot?: (projectId: string) => Promise<string | undefined>;
  readonly projectEventManifests?: (
    projectId: string,
    tenantId: string,
  ) => Promise<readonly ProjectEventManifest[]> | readonly ProjectEventManifest[];
  readonly containerIsolationVerified?: boolean;
}

export async function createServer(
  config: GatewayConfig,
  cache: ICache,
  logger: ILogger,
  jwtConfig: JwtConfig,
  registry: HostRegistry | undefined,
  serviceTransport: IServiceTransport,
  userAuth?: UserAuthServerDeps,
  webhookManifests?: WebhookManifestEntry[],
  projectRouting?: ProjectRouting,
  hostRoutes?: HostRoutes,
  routeObserver?: (route: RouteOptions) => void,
  installationIdentity?: { installationId?: string; gatewayUrl?: string },
  projectServices?: readonly ProjectServiceDeclaration[],
  projectServiceTransport?: Pick<IServiceTransport, "resolveProjectService">,
  readinessControlAddress?: string,
  platformConfig?: Record<string, unknown>,
  stateDaemonSecret?: string,
  internalSecret?: string,
  distributedExecution?: DistributedExecutionServerOptions,
  platformAdmin?: GatewayPlatformAdminOptions,
) {
  const authoritativeInstallationId =
    installationIdentity?.installationId?.trim() ||
    process.env.KB_INSTALLATION_ID?.trim() ||
    undefined;
  if (authoritativeInstallationId && !process.env.KB_INSTALLATION_ID) {
    process.env.KB_INSTALLATION_ID = authoritativeInstallationId;
  }
  const effectiveInternalSecret = internalSecret ?? process.env.GATEWAY_INTERNAL_SECRET;
  const effectivePublicUrl =
    process.env.GATEWAY_PUBLIC_URL?.trim() ||
    installationIdentity?.gatewayUrl?.trim() ||
    undefined;
  const bootId = platformAdmin?.bootId ?? randomUUID();
  const activeConfigRevision =
    platformAdmin?.activeConfigRevision ??
    createHash("sha256").update(JSON.stringify(platformConfig ?? {})).digest("hex").slice(0, 16);
  const gatewayLogger = createHttpLogger(logger, {
    serviceId: "gateway",
    layer: "service",
    component: "gateway-server",
    operation: "gateway.http",
  });
  // Studio hosting (task 2.3): validated first so a missing bundle fails startup
  // with KB_HOST_STUDIO_ASSETS_MISSING before anything is bound.
  const studioEnabled = config.studio?.enabled === true;
  const access = resolveAccess(config);
  const projectWsServer = projectServices ? createHttpServer() : undefined;
  const pressureConfig = resolveGatewayPressureConfig(config, access.authEnabled);
  const pressureGatewayConfig = pressureConfig
    ? { ...config, pressure: pressureConfig }
    : config;
  const studioStatic = studioEnabled
    ? await createStudioStatic(config)
    : undefined;
  const leaseQueue = distributedExecution?.leaseQueue;
  const previewManager = distributedExecution?.previewDomain
    ? new PreviewTunnelManager(
        distributedExecution.previewDomain,
        distributedExecution.studioDomain,
        distributedExecution.now,
      )
    : undefined;
  const bodyLimitBytes = 1024 * 1024;
  const app = Fastify({
    logger: false,
    bodyLimit: bodyLimitBytes,
    ajv: { customOptions: { removeAdditional: false } },
    // CD-10: gateway sits behind loopback nginx by default; override via GATEWAY_TRUST_PROXY when needed.
    trustProxy: resolveTrustProxy(process.env.GATEWAY_TRUST_PROXY),
    // Studio and RFC 8252/OAuth cookie-scoped flows call auth under /api/auth/*;
    // always rewrite gateway-native /api/* aliases to /auth/* even when Studio is disabled.
    rewriteUrl: ((rewrite) => (req: { url?: string }) =>
      rewrite(req.url ?? "/"))(createStudioUrlRewriter(config)),
  });
  registerProjectWsRejectionCleanup(app);
  registerGatewayUxBoundary(app, gatewayLogger, { bodyLimitBytes });
  if (routeObserver) {
    app.addHook("onRoute", (route) => {
      if (route.url) {
        routeObserver(route);
      }
    });
  }

  // Cookie parsing must run before the gate so secured cookie sessions are
  // visible when the global auth hook validates the request.
  await app.register(fastifyCookie);

  if (!registry) {
    gatewayLogger.warn(
      "No persistent HostRegistry injected — hosts will be lost on restart",
    );
  }
  const hostRegistry = registry ?? new HostRegistry(cache);

  // Isolated preview domain tunnel (`S-424`): intercept requests targeting
  // `*.<previewDomain>` before Studio/auth hooks so Studio cookies never leak.
  if (previewManager && distributedExecution?.previewDomain) {
    registerPreviewDomainHook(app, previewManager, {
      previewDomain: distributedExecution.previewDomain,
      studioDomain: distributedExecution.studioDomain,
      authEnabled: access.authEnabled,
      pdp: userAuth?.pdp,
      cache,
      jwtConfig,
      hostRegistry,
      previewProxy: distributedExecution.previewProxy,
      now: distributedExecution.now,
      resolveProjectResidency: distributedExecution.resolveProjectResidency,
    });
  }

  // Install the deny-by-default gate before OpenAPI, observability, Studio,
  // proxy, project, and plugin routes are registered.
  const internalSecretMatches = (expected: string | undefined, provided: unknown): boolean => {
    if (!expected || typeof provided !== "string") {
      return false;
    }
    const expectedDigest = createHash("sha256").update(expected).digest();
    const providedDigest = createHash("sha256").update(provided).digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  };
  const globalAuthMiddleware = createAuthMiddleware(cache, jwtConfig, {
    authEnabled: access.authEnabled,
    studioEnabled,
    internalSecret: effectiveInternalSecret,
    webhookManifests,
    hostTokenResolver: hostRegistry,
    publicSignupEnabled: userAuth?.publicSignupEnabled,
    localSimulatePermissions: config.policy?.localSimulatePermissions,
    ...(userAuth?.securityAudit
      ? {
          onInternalAuthRejected: createRunnerLeaseInternalAuthRejectionAuditor({
            localMode: !access.authEnabled,
            bootstrapTenantId: userAuth.bootstrapTenantId,
            securityAudit: userAuth.securityAudit,
          }),
        }
      : {}),
    ...(userAuth?.projectMemberships ? {
      getLocalSimulatePermissions: async () => {
        if (config.policy?.localSimulatePermissions !== undefined) {
          return config.policy.localSimulatePermissions;
        }
        const tenantSettings = await userAuth.projectMemberships!.getTenantSettings(
          access.authEnabled ? userAuth.bootstrapTenantId : 'local',
        );
        return tenantSettings.localSimulatePermissions;
      },
    } : {}),
    ...(studioStatic ? { studioPublicAsset: studioStatic.isPublicAsset } : {}),
    ...(userAuth ? { userAuth: {
      users: userAuth.users,
      sessions: userAuth.sessions,
      apiTokens: userAuth.apiTokens,
      platformApps: userAuth.platformApps,
      pdp: userAuth.pdp,
      tenantResolver: userAuth.tenantResolver,
      bootstrapTenantId: userAuth.bootstrapTenantId,
      jwtConfig,
      kv: userAuth.kv,
      getProviders: userAuth.getProviders ?? (() => userAuth.providers),
      providers: userAuth.providers,
      accountResolver: userAuth.accountResolver,
      authProviderInstances: userAuth.authProviderInstances,
      trustedProxyCidrs: userAuth.trustedProxyCidrs ?? config.auth?.trustedProxyCidrs,
      provisioning: userAuth.provisioning ?? config.auth?.provisioning,
      getProvisioning: userAuth.getProvisioning,
      ensureAuthConfigFresh: userAuth.ensureAuthConfigFresh,
      cookieSecure: userAuth.cookieSecure,
      publicUrl: effectivePublicUrl,
    } } : {}),
  });
  app.addHook("onRequest", async (request, reply) => {
    // Allow internal event query route to authenticate directly via x-internal-secret
    // before createAuthMiddleware strips forwarded identity headers on non-/internal/ paths.
    if (
      request.method === "POST" &&
      request.routeOptions.url === "/api/v1/internal/events/query"
    ) {
      const provided = request.headers[INTERNAL_SECRET_HEADER];
      if (!provided) {
        return sendAuthError(
          reply,
          401,
          undefined,
          "Internal secret required.",
          "KB_AUTH_REQUIRED",
        );
      }
      if (!internalSecretMatches(effectiveInternalSecret, provided)) {
        return sendAuthError(
          reply,
          403,
          undefined,
          "Invalid internal secret.",
          "KB_AUTH_FORBIDDEN",
        );
      }
      return;
    }
    return globalAuthMiddleware(request, reply);
  });

  const isProduction = process.env.NODE_ENV === "production";
  const webhookHistoryStore = platform.hasResourceBroker
    ? new WebhookHistoryStore(platform.documentDatabase)
    : undefined;
  const asyncDocs = platform.hasResourceBroker ? platform.documentDatabase : undefined;
  const asyncNow = distributedExecution?.now ?? Date.now;
  const connectionStore = asyncDocs ? new ConnectionStore({ docs: asyncDocs }) : undefined;
  const subscriptionStore = asyncDocs ? new SubscriptionStore({ docs: asyncDocs }) : undefined;
  const waitForwardStore = asyncDocs ? new WaitForwardStore({ docs: asyncDocs, now: asyncNow }) : undefined;
  const triggerProposalStore = asyncDocs ? new TriggerProposalStore({ docs: asyncDocs }) : undefined;
  const correlationRollupStore = asyncDocs
    ? new CorrelationRollupStore({
        docs: asyncDocs,
        ...(distributedExecution?.meteringJournal
          ? { meteringJournal: distributedExecution.meteringJournal }
          : {}),
      })
    : undefined;
  const eventInboxStore = asyncDocs
    ? new EventInboxStore({
        docs: asyncDocs,
        ...(userAuth?.eventBus ? { eventBus: userAuth.eventBus } : {}),
      })
    : undefined;
  const durableWebhookBridge =
    connectionStore && eventInboxStore
      ? createDurableWebhookBridge({ connectionStore, eventInboxStore })
      : undefined;

  // OpenAPI / Swagger UI — must be registered before routes
  await registerOpenAPI(app, {
    title: "KB Labs Gateway",
    description:
      "Central API gateway — auth, LLM, telemetry, platform dispatch",
    version: "1.0.0",
    servers: [{ url: resolvePublicUrl(config.port, effectivePublicUrl), description: "Local dev" }],
    ui: !isProduction,
  });

  // The gateway does not enable credentialed cross-origin requests. The global
  // auth hook answers protocol preflight without dispatch; deployed reverse proxy
  // or CDN policy controls CORS on the actual request/response.
  await app.register(fastifyCors, { origin: false });
  const observability = new GatewayObservabilityCollector(config);
  observability.register(app);

  // Studio SPA at `/` — before auth/pressure so the shell loads pre-login.
  if (studioStatic) {
    app.addHook("onRequest", studioStatic.onRequest);
    gatewayLogger.info(`Studio served from ${studioStatic.dir}`);
  }

  // ── Pressure control (ADR-0056) ────────────────────────────────────
  // Registered BEFORE upstream proxies so 429 is returned before the request
  // is forwarded. Secured mode supplies the default tenant budget; pressure
  // stays inactive without config in local mode.
  if (
    pressureConfig &&
    pressureConfig.enabled !== false &&
    platform.hasResourceBroker
  ) {
    const deps = { broker: platform.resourceBroker, logger, config: pressureGatewayConfig };
    app.addHook("onRequest", createPressureOnRequest(deps));
    app.addHook("onResponse", createPressureOnResponse());
  }

  app.addHook("onRequest", async (request, reply) => {
    const requestId =
      (request.headers["x-request-id"] as string | undefined) ||
      request.id ||
      randomUUID();
    const traceId =
      (request.headers["x-trace-id"] as string | undefined) || randomUUID();

    request.id = requestId;
    reply.header("X-Request-Id", requestId);
    reply.header("X-Trace-Id", traceId);

    request.kbLogger = createHttpLogger(logger, {
      serviceId: "gateway",
      layer: "service",
      component: "http-request",
      requestId,
      traceId,
      method: request.method,
      url: request.url,
      operation: "http.request",
    });
    request.kbLogger.debug("HTTP request started", {
      "http.request_kind": resolveRequestKind(request, reply),
    });
  });

  app.addHook("onSend", async (_request, reply, payload) => {
    if (!reply.hasHeader("x-content-type-options")) {
      reply.header("X-Content-Type-Options", "nosniff");
    }
    if (!reply.hasHeader("x-frame-options")) {
      reply.header("X-Frame-Options", "DENY");
    }
    if (!reply.hasHeader("referrer-policy")) {
      reply.header("Referrer-Policy", "strict-origin-when-cross-origin");
    }
    return payload;
  });

  app.addHook("onResponse", async (request, reply) => {
    logRequestCompleted(request, reply);
  });

  // ── Proxy upstreams ────────────────────────────────────────────────
  // Connection details (baseUrl, socketPath) come from IServiceTransport.
  // WS-enabled upstreams bound to a unix socket: @fastify/http-proxy can't dial
  // unix sockets for WS upgrades, so the gateway proxies those WS itself (see
  // attachGatewayWs). HTTP for the same prefix still goes through http-proxy.
  const socketWsUpstreams: SocketWsUpstream[] = [];

  for (const [name, upstream] of Object.entries(config.upstreams)) {
    const conn = serviceTransport.connectionInfo(upstream.serviceId);
    if (!conn) {
      throw new Error(
        `Gateway startup error: no transport config for upstream "${name}" (serviceId: "${upstream.serviceId}"). ` +
          `Configure @kb-labs/adapters-service-transport-http as adapterOptions.serviceTransport.services in kb.config.json.`,
      );
    }
    // A WS upstream on a unix socket is handled by the gateway's own dialer, not
    // by http-proxy's websocket support (which only works over TCP).
    const wsOverSocket =
      Boolean(upstream.websocket) && Boolean(conn.socketPath);
    if (wsOverSocket) {
      socketWsUpstreams.push({
        prefix: upstream.prefix,
        rewritePrefix: upstream.rewritePrefix ?? upstream.prefix,
        socketPath: conn.socketPath!,
      });
    }
    const stateUpstreamSecret =
      upstream.serviceId === "state-daemon"
        ? (stateDaemonSecret ?? process.env.KB_STATE_DAEMON_SECRET)
        : undefined;
    await app.register(fastifyHttpProxy, {
      upstream: conn.baseUrl,
      prefix: upstream.prefix,
      rewritePrefix: upstream.rewritePrefix ?? upstream.prefix,
      disableCache: true,
      replyOptions: {
        rewriteRequestHeaders: (request, headers) => {
          const suppressTrustedOrigin = isTrustedGatewayOrigin({
            origin: typeof request.headers.origin === "string" ? request.headers.origin : undefined,
            host: typeof request.raw.headers.host === "string" ? request.raw.headers.host : undefined,
            peerAddress: request.raw.socket.remoteAddress,
            localPort: request.raw.socket.localPort,
          }, {
            publicUrl: effectivePublicUrl,
            authEnabled: access.authEnabled,
          });
          const rewritten = rewriteStaticProxyRequestHeaders(
            request.raw.url ?? request.url,
            request.params as Record<string, string | undefined>,
            upstream.prefix,
            upstream.rewritePrefix ?? upstream.prefix,
            conn.baseUrl,
            headers,
            { suppressTrustedOrigin },
          );
          return attachStateDaemonSecretHeader(rewritten, {
            serviceId: upstream.serviceId,
            stateDaemonSecret: stateUpstreamSecret,
            authEnabled: access.authEnabled,
            method: request.method,
            authContext: request.authContext,
          });
        },
      },
      // Disable http-proxy WS for socket upstreams — the gateway dialer owns it.
      websocket: wsOverSocket ? false : (upstream.websocket ?? false),
      undici: {
        // Restore 1-hour body timeout for SSE streams and large transfers.
        // undici defaults: headersTimeout=30s, bodyTimeout=300s — too short for streaming.
        bodyTimeout: 3_600_000,
        ...(conn.socketPath ? { socketPath: conn.socketPath } : {}),
      },
    });
    const connDesc = conn.socketPath
      ? `${conn.baseUrl} (unix:${conn.socketPath})`
      : conn.baseUrl;
    const wsDesc = upstream.websocket
      ? wsOverSocket
        ? ", ws→unix"
        : ", ws"
      : "";
    gatewayLogger.info(
      `Upstream registered: ${name} → ${connDesc} (${upstream.prefix}${wsDesc})`,
    );
  }

  // ── Project runtimes (dynamic upstreams) ────────────────────────────
  // `/api/v1/projects/{projectId}/*` is resolved per request by the embedding
  // host, unlike the static upstreams above. Registered after the global auth
  // hooks, so it is covered by the same authentication.
  if (projectServices) {
    await registerProjectRoutes(
      app,
      projectServices,
      projectServiceTransport ?? serviceTransport,
      config.projectRequestTimeoutMs ?? 30_000,
      { publicUrl: effectivePublicUrl, authEnabled: access.authEnabled },
      projectWsServer,
      {
        localMcpAuth: config.access?.localMcpAuth ?? "required",
        ...(projectRouting ? { projectRouting } : {}),
        ...(userAuth
          ? {
              pdp: userAuth.pdp,
              internalSecret: effectiveInternalSecret,
              eventBus: userAuth.eventBus,
              users: userAuth.users,
              sessions: userAuth.sessions,
              apiTokens: userAuth.apiTokens,
              catalog: userAuth.catalog,
              getManifests:
                !userAuth.catalog && webhookManifests?.length ? () => webhookManifests : undefined,
            }
          : {}),
      },
    );
    gatewayLogger.info(
      "Project routing enabled: /api/v1/projects/{projectId}/{serviceId}/*",
    );
  }

  // ── Host API routes ─────────────────────────────────────────────────
  // Machine-level routes owned by the embedding host (for example
  // `/api/v1/projects`). Registered after the global auth hooks, so they are
  // covered by the same authentication; the gateway adds nothing on top.
  if (hostRoutes) {
    await app.register(hostRoutes);
    gatewayLogger.info("Host API routes registered");
  }

  // ── Gateway's own routes ────────────────────────────────────────────
  // Auth hooks now run globally (see above) and already cover these routes
  // via Fastify's hook inheritance (parent hooks apply to child-registered
  // routes), so they are not repeated here.
  await app.register(async function gatewayRoutes(scope) {
    // Per-tenant pressure (ADR-0056). Runs after auth so AuthContext is set.
    if (
      access.authEnabled &&
      pressureConfig?.enabled !== false &&
      pressureConfig?.perTenant?.enabled === true &&
      platform.hasResourceBroker
    ) {
      scope.addHook(
        "preHandler",
        createPressurePreHandler({
          broker: platform.resourceBroker,
          logger,
          config: pressureGatewayConfig,
        }),
      );
    }

    // Machine auth routes (/auth/register, /auth/token, /auth/refresh).
    // When userAuth is available, wire user cookie refresh into /auth/refresh.
    const authService = new AuthService(cache, jwtConfig);
    const userExt: MachineAuthRoutesUserExt | undefined = access.authEnabled && userAuth
      ? {
          userRefreshFn: createUserRefreshFn({
            userAuthService: userAuth.userAuthService,
            cookieOpts: { cookieSecure: userAuth.cookieSecure },
            sessions: userAuth.sessions,
            jwtConfig,
            accessTtlSec: userAuth.accessTtlSec,
          }),
          userLogoutFn: (refreshToken) => userAuth.userAuthService.logout(refreshToken),
          pdp: userAuth.pdp,
        }
      : undefined;
    registerAuthRoutes(
      scope as unknown as Parameters<typeof registerAuthRoutes>[0],
      authService,
      userExt,
    );

    const sharedQuotaEngine = createGatewayQuotaEngine({
      docs: userAuth?.docs ?? asyncDocs,
      kv: userAuth?.kv,
      logger,
    });
    await sharedQuotaEngine?.ensureCollections();

    // User-auth routes — all new endpoints + /auth/me.
    if (userAuth) {
      registerUserAuthRoutes(
        scope as unknown as Parameters<typeof registerUserAuthRoutes>[0],
        {
          localMode: !access.authEnabled,
          userAuthService: userAuth.userAuthService,
          users: userAuth.users,
          memberships: userAuth.memberships,
          sessions: userAuth.sessions,
          apiTokens: userAuth.apiTokens,
          platformApps: userAuth.platformApps,
          invites: userAuth.invites,
          authAudit: userAuth.authAudit,
          providers: userAuth.providers,
          getProviders: userAuth.getProviders,
          setProviders: userAuth.setProviders,
          providerDeps: userAuth.providerDeps,
          credentials: userAuth.credentials,
          runtimeAuthConfig: userAuth.runtimeAuthConfig,
          authConfigurationService: userAuth.authConfigurationService,
          getProvisioning: userAuth.getProvisioning,
          pdp: userAuth.pdp,
          tenantResolver: userAuth.tenantResolver,
          bootstrapTenantId: userAuth.bootstrapTenantId,
          cookieOpts: { cookieSecure: userAuth.cookieSecure },
          publicUrl: effectivePublicUrl,
          accessTtlSec: userAuth.accessTtlSec,
          refreshTtlSec: userAuth.refreshTtlSec,
          inviteTtlMs: userAuth.inviteTtlMs,
          jwtConfig,
          rateLimiter: userAuth.rateLimiter,
          authRateLimit: userAuth.authRateLimit,
          oauthState: userAuth.oauthState,
          oauthCallbackPerIpPerMinute: userAuth.oauthCallbackPerIpPerMinute,
          docs: userAuth.docs,
          kv: userAuth.kv,
          platformRoot: userAuth.platformRoot,
          authTransactions: userAuth.authTransactions,
          accountResolver: userAuth.accountResolver,
          provisioning: userAuth.provisioning ?? config.auth?.provisioning,
          adapterPackagePolicy: userAuth.adapterPackagePolicy ?? config.auth?.adapterPackagePolicy,
          roles: userAuth.roles,
          roleBindings: userAuth.roleBindings,
          projectMemberships: userAuth.projectMemberships,
          policyRevisions: userAuth.policyRevisions,
          idpGroupMappings: userAuth.idpGroupMappings,
          rbacPluginCatalog: userAuth.rbacPluginCatalog,
          authProviderInstances: userAuth.authProviderInstances,
          userIdentities: userAuth.userIdentities,
          recoveryTokens: userAuth.recoveryTokens,
          authorRecoveryCodes: userAuth.authorRecoveryCodes,
          registryAuthorService: userAuth.registryAuthorService,
          publicSignupEnabled: userAuth.publicSignupEnabled,
          isPublicSignupSuspended: userAuth.isPublicSignupSuspended,
          registryAuthorRateLimit: userAuth.registryAuthorRateLimit,
          securityAudit: userAuth.securityAudit,
          catalog: userAuth.catalog,
          quotaEngine: sharedQuotaEngine,
          installationId: installationIdentity?.installationId,
          projectExists: userAuth.projectExists,
          bindBuiltinMcp: userAuth.bindBuiltinMcp,
        },
      );
      if (effectiveInternalSecret && userAuth.docs && userAuth.securityAudit && userAuth.policyRevisions) {
        registerRunnerLeaseRoutes(
          scope as unknown as Parameters<typeof registerRunnerLeaseRoutes>[0],
          {
            internalSecret: effectiveInternalSecret,
            localMode: !access.authEnabled,
            docs: userAuth.docs,
            apiTokens: userAuth.apiTokens,
            users: userAuth.users,
            sessions: userAuth.sessions,
            pdp: userAuth.pdp,
            rbacPluginCatalog: userAuth.rbacPluginCatalog,
            securityAudit: userAuth.securityAudit,
            policyRevisions: userAuth.policyRevisions,
            projectExists: userAuth.projectExists,
          },
        );
      }
    }

    // Health (public) — comprehensive adapter + upstream health
    const HEALTH_CACHE_KEY = "__gateway_health";
    const HEALTH_CACHE_TTL = 15_000; // 15s cache to prevent health DDoS
    const startupTime = Date.now();

    const collectHealthSnapshot = async (bypassCache = false) => {
      if (!bypassCache) {
        const cached = await cache
          .get<Record<string, unknown>>(HEALTH_CACHE_KEY)
          .catch(() => null);
        if (cached) {
          return cached;
        }
      }

      const adapterNames = [
        "llm",
        "cache",
        "analytics",
        "vectorStore",
        "embeddings",
      ] as const;
      const adapters: Record<
        string,
        { available: boolean; latencyMs?: number }
      > = {};

      for (const name of adapterNames) {
        await observability.observeOperation(
          `gateway.adapter.${name}`,
          async () => {
            const probeStart = Date.now();
            try {
              // Try direct property first (production runtime stores adapters as platform.llm etc.),
              // then fall back to getAdapter() for environments where only that API is available.
              type FlexPlatform = Record<string, unknown> & {
                getAdapter?: (n: string) => unknown;
              };
              const pf = platform as unknown as FlexPlatform;
              const adapter = pf[name] ?? pf.getAdapter?.(name);
              adapters[name] = {
                available: !!adapter,
                latencyMs: Date.now() - probeStart,
              };
            } catch {
              adapters[name] = {
                available: false,
                latencyMs: Date.now() - probeStart,
              };
            }
          },
        );
      }

      const upstreams: Record<string, { status: string; latencyMs?: number }> =
        {};
      for (const [name, upstream] of Object.entries(config.upstreams)) {
        await observability.observeOperation(
          `gateway.upstream.${name}.health`,
          async () => {
            const probeStart = Date.now();
            try {
              const metadata = upstream.serviceId === "marketplace-registry" && process.env.GATEWAY_INTERNAL_SECRET
                ? { "x-internal-secret": process.env.GATEWAY_INTERNAL_SECRET }
                : undefined;
              const res = await serviceTransport.call(upstream.serviceId, {
                path: "/health",
                ...(metadata ? { metadata } : {}),
                signal: AbortSignal.timeout(2000),
              });
              const latencyMs = Date.now() - probeStart;
              const healthy = res.ok && res.statusCode >= 200 && res.statusCode < 300;
              upstreams[name] = { status: healthy ? "up" : "down", latencyMs };
              if (!healthy) {
                logDiagnosticEvent(logger, {
                  domain: "service",
                  event: "gateway.upstream.health",
                  level: "warn",
                  reasonCode: "upstream_unavailable",
                  message: "Gateway upstream health probe failed",
                  outcome: "failed",
                  serviceId: "gateway",
                  route: `${upstream.prefix}/health`,
                  evidence: {
                    upstreamId: name,
                    serviceId: upstream.serviceId,
                    statusCode: res.statusCode,
                    latencyMs,
                  },
                });
              }
            } catch (error) {
              const latencyMs = Date.now() - probeStart;
              upstreams[name] = { status: "down", latencyMs };
              logDiagnosticEvent(logger, {
                domain: "service",
                event: "gateway.upstream.health",
                level: "warn",
                reasonCode: "upstream_unavailable",
                message: "Gateway upstream health probe failed",
                outcome: "failed",
                error:
                  error instanceof Error ? error : new Error(String(error)),
                serviceId: "gateway",
                route: `${upstream.prefix}/health`,
                evidence: {
                  upstreamId: name,
                  serviceId: upstream.serviceId,
                  latencyMs,
                },
              });
            }
          },
        );
      }

      const llmOk = adapters.llm?.available ?? false;
      const allOk = Object.values(adapters).every((a) => a.available);
      const snapshot = {
        status: llmOk ? (allOk ? "healthy" : "degraded") : "unhealthy",
        version: "1.0",
        ...(platformAdmin?.platformVersion ? { platformVersion: platformAdmin.platformVersion } : {}),
        bootId,
        activeConfigRevision,
        uptime: Math.floor((Date.now() - startupTime) / 1000),
        timestamp: new Date().toISOString(),
        adapters,
        upstreams,
      };

      await cache
        .set(HEALTH_CACHE_KEY, snapshot, HEALTH_CACHE_TTL)
        .catch(() => {});
      return snapshot;
    };

    scope.get(
      "/health/identity",
      { config: { authScope: 'public', kbRequestKind: "probe" }, schema: { tags: ["System"], summary: "Gateway installation identity", querystring: { type: 'object', properties: {}, additionalProperties: false }, response: { 200: { type: 'object', properties: { installationId: { type: 'string' } }, additionalProperties: false } } } },
      async () => ({
        ...(installationIdentity?.installationId ? { installationId: installationIdentity.installationId } : {}),
      }),
    );

    scope.get<{ Querystring: { fresh?: string } }>(
      "/health",
      { config: { authScope: 'public', kbRequestKind: "probe" }, schema: { tags: ["System"], summary: "Gateway health check", querystring: { type: 'object', properties: { fresh: { type: 'string' } }, additionalProperties: false }, response: { 200: { type: 'object', properties: { studio: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false }, status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] }, version: { type: 'string' }, platformVersion: { type: 'string' }, bootId: { type: 'string' }, activeConfigRevision: { type: 'string' }, uptime: { type: 'number' }, timestamp: { type: 'string', format: 'date-time' }, adapters: { type: 'object', additionalProperties: { type: 'object', properties: { available: { type: 'boolean' }, latencyMs: { type: 'number' } }, required: ['available'] } }, upstreams: { type: 'object', additionalProperties: { type: 'object', properties: { status: { type: 'string' }, latencyMs: { type: 'number' } }, required: ['status'] } }, projectRuntimes: { type: 'object', properties: { limit: { type: 'number' }, active: { type: 'number' }, runtimes: { type: 'array', items: { type: 'object', properties: { projectId: { type: 'string' }, state: { type: 'string' }, lastUsedAt: { type: 'string', format: 'date-time' }, inflight: { type: 'number' }, restarts: { type: 'number' }, keptRunningSchedules: { type: 'number' } }, required: ['projectId', 'state', 'lastUsedAt', 'inflight', 'restarts'], additionalProperties: false } } }, required: ['limit', 'active', 'runtimes'], additionalProperties: false } }, required: ['status', 'version', 'bootId', 'activeConfigRevision', 'uptime', 'timestamp', 'adapters', 'upstreams'] } } } },
      async (request, reply) => {
        if (readinessControlAddress) {reply.header("x-kb-host-active-work-address", readinessControlAddress);}
        const bypassCache = request.query?.fresh === '1' || request.query?.fresh === 'true';
        const snapshot = await collectHealthSnapshot(bypassCache);
        return {
          ...snapshot,
          bootId,
          activeConfigRevision,
          ...(studioStatic
            ? {
                studio: {
                  url: effectivePublicUrl
                    ? `${effectivePublicUrl.replace(/\/+$/, "")}/`
                    : `${request.protocol}://${request.host}/`,
                },
              }
            : {}),
          ...(projectRouting ? { projectRuntimes: projectRouting.status() } : {}),
        };
      },
    );

    scope.get(
      "/health/adapters",
      {
        config: { authScope: 'public', kbRequestKind: "probe" },
        schema: {
          tags: ["System"],
          summary:
            "Platform adapter status — mode (real | inmemory | noop | degraded) per slot",
          querystring: { type: 'object', properties: {}, additionalProperties: false },
          response: { 200: { type: 'array', items: { type: 'object', properties: { slot: { type: 'string' }, mode: { type: 'string', enum: ['real', 'inmemory', 'noop', 'degraded'] }, implementation: { type: 'string' }, configuredPackage: { type: 'string' }, reason: { type: 'string' }, correlationId: { type: 'string' }, action: { type: 'object', properties: { id: { type: 'string' }, label: { type: 'string' }, command: { type: 'string' } }, required: ['id', 'label', 'command'] }, recordedAt: { type: 'string', format: 'date-time' } }, required: ['slot', 'mode', 'implementation', 'recordedAt'] } } },
        },
      },
      async () => {
        return getAdapterStatus();
      },
    );

    if (userAuth?.authReadiness) {
      registerAuthHealthRoute(scope, userAuth.authReadiness);
    }

    const readyResponseSchema = {
      type: "object",
      properties: {
        schema: { type: "string", const: "kb.ready/1" },
        ts: { type: "string", format: "date-time" },
        ready: { type: "boolean" },
        status: { type: "string", enum: ["ready", "degraded", "initializing"] },
        reason: { type: "string" },
        components: {
          type: "object",
          additionalProperties: {
            type: "object",
            properties: {
              ready: { type: "boolean" },
              status: { type: "string" },
            },
            required: ["ready"],
          },
        },
      },
      required: ["schema", "ts", "ready", "status", "reason", "components"],
      additionalProperties: false,
    };

    scope.get(
      "/ready",
      {
        config: { authScope: 'public', kbRequestKind: "probe", uxFixture: { validResult: "error-envelope" } },
        schema: {
          tags: ["System"],
          summary: "Gateway readiness check",
          querystring: { type: "object", properties: {}, additionalProperties: false },
          response: { 200: readyResponseSchema, 503: readyResponseSchema },
        },
      },
      async (_request, reply) => {
        const health = await collectHealthSnapshot();
        const upstreams =
          (health.upstreams as
            | Record<string, { status?: string }>
            | undefined) ?? {};
        // A gateway that serves project runtimes has no project-scoped
        // upstream to wait for: runtimes start lazily on first request. The
        // machine-level upstreams it does route to are all required.
        // A standalone Registry edge also has no REST runtime. Require every
        // Registry alias, but never treat an empty upstream set as such an edge.
        const upstreamIds = Object.keys(config.upstreams);
        const registryOnly = upstreamIds.length > 0 &&
          Object.values(config.upstreams).every(upstream => upstream.serviceId === "marketplace-registry");
        const requiredUpstreams = projectRouting || registryOnly
          ? upstreamIds
          : ["rest"];
        const missingRequiredUpstreams = requiredUpstreams.filter(
          (id) => (upstreams[id]?.status ?? "down") !== "up",
        );
        const ready = missingRequiredUpstreams.length === 0;
        const projectStatus = projectRouting?.status();
        const upstreamComponents = Object.fromEntries(
          requiredUpstreams.map((id) => [
            `upstream:${id}`,
            {
              ready: (upstreams[id]?.status ?? "down") === "up",
              status: upstreams[id]?.status ?? "down",
            },
          ]),
        );

        return reply.code(ready ? 200 : 503).send(
          createServiceReadyResponse({
            ready,
            status: ready ? "ready" : "degraded",
            reason: ready
              ? "ready"
              : `upstream_unavailable:${missingRequiredUpstreams.join(",")}`,
            components: {
              gatewayAdapters: {
                ready: true,
              },
              ...upstreamComponents,
              ...(projectStatus
                ? {
                    // Lazy: a project runtime is ready once started on demand,
                    // so none being active is a normal, ready state.
                    projectRuntimes: {
                      ready: true,
                      status: `${projectStatus.active}/${projectStatus.limit} active`,
                    },
                  }
                : {}),
            },
          }),
        );
      },
    );

    scope.get(
      "/.well-known/security.txt",
      { config: { authScope: 'public', ux: 'raw', kbRequestKind: "probe" }, schema: { hide: true } },
      async (_request, reply) => {
        reply.header("Content-Type", "text/plain; charset=utf-8");
        const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
        return `Contact: mailto:security@kblabs.dev\nCanonical: https://kblabs.ru/.well-known/security.txt\nPreferred-Languages: en, ru\nExpires: ${expires}\n`;
      },
    );

    scope.get(
      "/metrics",
      {
        // Prometheus text exposition is consumed by scrapers, not UX JSON clients.
        config: { authScope: 'organization', ux: 'raw', kbRequestKind: "probe" },
        schema: {
          tags: ["Observability"],
          summary: "Gateway metrics in Prometheus format",
        },
      },
      async (request, reply) => {
        if (access.authEnabled || request.authContext?.source === 'api-token') {
          const auth = request.authContext;
          if (!auth) {
            return sendAuthError(reply, 401);
          }
          if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_READ)) {
            return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_READ);
          }
        }
        const health = await collectHealthSnapshot();
        const status =
          (health.status as "healthy" | "degraded" | "unhealthy" | undefined) ??
          "healthy";
        reply.header(
          "Content-Type",
          "text/plain; version=0.0.4; charset=utf-8",
        );
        return observability.renderPrometheusMetrics(status);
      },
    );

    scope.get(
      "/observability/describe",
      {
        config: { authScope: 'organization', kbRequestKind: "probe" },
        schema: {
          tags: ["Observability"],
          summary: "Gateway observability contract descriptor",
          querystring: { type: 'object', properties: {}, additionalProperties: false },
          response: { 200: { type: 'object' } },
        },
      },
      async () => observability.buildDescribe(),
    );

    scope.get(
      "/observability/health",
      {
        config: { authScope: 'organization', kbRequestKind: "probe" },
        schema: {
          tags: ["Observability"],
          summary: "Gateway observability health snapshot",
          querystring: { type: 'object', properties: {}, additionalProperties: false },
          response: { 200: gatewayObservabilityHealthResponseSchema },
        },
      },
      async () => {
        const health = await collectHealthSnapshot();
        const adapterChecks = Object.entries(
          (health.adapters as
            | Record<string, { available?: boolean; latencyMs?: number }>
            | undefined) ?? {},
        ).map(([id, value]) => ({
          id,
          available: !!value?.available,
          latencyMs: value?.latencyMs,
        }));
        const upstreamChecks = Object.entries(
          (health.upstreams as
            | Record<string, { status?: string; latencyMs?: number }>
            | undefined) ?? {},
        ).map(([id, value]) => ({
          id,
          status: value?.status ?? "unknown",
          latencyMs: value?.latencyMs,
        }));
        const status =
          (health.status as "healthy" | "degraded" | "unhealthy" | undefined) ??
          "healthy";
        return observability.buildHealth({
          status,
          adapterChecks,
          upstreamChecks,
        });
      },
    );

    // Host registration (public)
    const parseHostEnrollmentBody = (
      body: unknown,
    ):
      | { ok: true; data: { namespaceId?: string; ttlMs?: number; projectIds?: string[] } }
      | { ok: false; message: string } => {
      if (body === null || body === undefined) { return { ok: true, data: {} }; }
      if (typeof body !== 'object' || Array.isArray(body)) { return { ok: false, message: 'Request body must be an object.' }; }
      const record = body as Record<string, unknown>;
      const data: { namespaceId?: string; ttlMs?: number; projectIds?: string[] } = {};
      if (record.namespaceId !== undefined) {
        if (typeof record.namespaceId !== 'string' || record.namespaceId.length === 0) {
          return { ok: false, message: 'namespaceId must be a non-empty string.' };
        }
        data.namespaceId = record.namespaceId;
      }
      if (record.ttlMs !== undefined) {
        if (typeof record.ttlMs !== 'number' || !Number.isInteger(record.ttlMs) || record.ttlMs <= 0 || record.ttlMs > 24 * 60 * 60 * 1000) {
          return { ok: false, message: 'ttlMs must be a positive integer up to 86400000.' };
        }
        data.ttlMs = record.ttlMs;
      }
      if (record.projectIds !== undefined) {
        if (
          !Array.isArray(record.projectIds) ||
          record.projectIds.some((id) => typeof id !== 'string' || id.trim() === '')
        ) {
          return { ok: false, message: 'projectIds must be an array of non-empty strings.' };
        }
        data.projectIds = record.projectIds.map((id) => id.trim());
      }
      return { ok: true, data };
    };
    scope.post(
      "/hosts/enrollments",
      { config: { authScope: 'organization' }, schema: { tags: ["Hosts"], summary: "Issue a single-use host enrollment token", querystring: { type: 'object', properties: {}, additionalProperties: false }, body: { type: 'object', properties: { namespaceId: { type: 'string', minLength: 1 }, ttlMs: { type: 'integer', minimum: 1, maximum: 24 * 60 * 60 * 1000 }, projectIds: { type: 'array', items: { type: 'string', minLength: 1 } } }, additionalProperties: false }, response: { 201: { type: 'object', additionalProperties: true }, 400: { type: 'object', additionalProperties: true }, 401: { type: 'object', additionalProperties: true }, 403: { type: 'object', additionalProperties: true } } } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        if (auth.source === 'api-token' || auth.source === 'platform-app' || auth.source === 'host-runner') {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              cause: `Credential source "${auth.source}" cannot issue host enrollment tokens.`,
            }),
          });
        }
        if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
          return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
        }
        const parsed = parseHostEnrollmentBody(request.body);
        if (!parsed.ok) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: parsed.message,
            }),
          });
        }
        const requestedNs = parsed.data.namespaceId;
        if (access.authEnabled && requestedNs !== undefined && requestedNs !== auth.namespaceId) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'host enrollment namespace' },
              cause: `Cannot issue enrollment token for namespace "${requestedNs}".`,
            }),
          });
        }
        const enrollment = await hostRegistry.createEnrollmentToken({
          namespaceId: requestedNs ?? auth.namespaceId,
          createdBy: auth.userId,
          ...(parsed.data.ttlMs === undefined ? {} : { ttlMs: parsed.data.ttlMs }),
          ...(parsed.data.projectIds === undefined ? {} : { projectIds: parsed.data.projectIds }),
        });
        return reply.code(201).send({ ok: true, data: enrollment });
      },
    );

    scope.post(
      "/hosts/register",
      { config: { authScope: 'organization' }, schema: { tags: ["Hosts"], summary: "Register a host", querystring: { type: 'object', properties: {}, additionalProperties: false }, body: { type: 'object', properties: { name: { type: 'string' }, namespaceId: { type: 'string' }, capabilities: { type: 'array', items: { type: 'string', enum: ['filesystem', 'git', 'editor-context', 'execution'] } }, workspacePaths: { type: 'array', items: { type: 'string' } }, hostType: { type: 'string', enum: ['local', 'cloud'] }, projectId: { type: 'string' }, projectIds: { type: 'array', items: { type: 'string' } }, hardware: { type: 'object', additionalProperties: true }, drainingAt: { type: 'number' }, leaseEpoch: { type: 'integer', minimum: 0 } }, required: ['name', 'namespaceId', 'capabilities', 'workspacePaths'], additionalProperties: false }, response: { 201: { type: 'object', properties: { hostId: { type: 'string' }, machineToken: { type: 'string' }, status: { type: 'string' } }, required: ['hostId', 'machineToken', 'status'] }, 400: { type: 'object' }, 401: { type: 'object' }, 403: { type: 'object' } } } },
      async (request, reply) => {
        const parsed = HostRegistrationSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply
            .code(400)
            .send({ error: "Bad Request", issues: parsed.error.issues });
        }

        const bearer = extractBearerToken(request.headers.authorization);
        let registrationData = parsed.data;
        if (bearer?.startsWith('kbl_enroll_')) {
          const enrollment = await hostRegistry.consumeEnrollmentToken(bearer, parsed.data.namespaceId);
          if (!enrollment) {
            return reply.code(401).send({
              ok: false,
              error: authRejectionEnvelope('invalid', gatewayRequestUrl(request), String(request.id)),
            });
          }
          // Ignore client-supplied project assignments (and lease/drain state) on enrollment;
          // only an allowlist explicitly bound on the enrollment token (or admin PATCH) assigns projects.
          const {
            projectId: _ignoredProjectId,
            projectIds: _ignoredProjectIds,
            drainingAt: _ignoredDrainingAt,
            leaseEpoch: _ignoredLeaseEpoch,
            ...safeEnrollmentData
          } = parsed.data;
          registrationData = {
            ...safeEnrollmentData,
            ...(enrollment.projectIds && enrollment.projectIds.length > 0
              ? { projectIds: enrollment.projectIds }
              : {}),
          };
        } else if (request.authContext) {
          if (
            request.authContext.source === 'api-token' ||
            request.authContext.source === 'host-runner' ||
            request.authContext.source === 'platform-app'
          ) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: 'host registration' },
                cause: `Credential source "${request.authContext.source}" cannot register new hosts.`,
              }),
            });
          }
          const requiredPerm = request.authContext.type === 'machine'
            ? PERMISSIONS.MACHINE_REGISTER
            : PERMISSIONS.PLATFORM_SETTINGS_WRITE;
          if (
            access.authEnabled &&
            !permissionSetAllows(request.authContext.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE) &&
            !permissionSetAllows(request.authContext.permissions, requiredPerm)
          ) {
            return sendAuthError(reply, 403, requiredPerm);
          }
          if (access.authEnabled && parsed.data.namespaceId !== request.authContext.namespaceId) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: 'host registration namespace' },
                cause: `Cannot register host in namespace "${parsed.data.namespaceId}".`,
              }),
            });
          }
        } else {
          // audit: F-GW-06 — secured mode never permits unauthenticated loopback host registration.
          const localBootstrapAllowed = !access.authEnabled;
          if (!localBootstrapAllowed) {
            return reply.code(401).send({
              ok: false,
              error: authRejectionEnvelope(undefined, gatewayRequestUrl(request), String(request.id)),
            });
          }
        }

        const result = await hostRegistry.register(registrationData);
        return reply.code(201).send({
          hostId: result.descriptor.hostId,
          machineToken: result.machineToken,
          status: result.descriptor.status,
        });
      },
    );

    // List hosts (auth required)
    scope.get(
      "/hosts",
      { config: { authScope: 'organization' }, serializerCompiler: ({ httpStatus }) => httpStatus === '200' ? (value) => JSON.stringify(HostListResponseSchema.parse(value)) : JSON.stringify, schema: { tags: ["Hosts"], summary: "List registered hosts", querystring: { type: 'object', properties: {}, additionalProperties: false }, response: { 200: HostListResponseSchema, 401: { type: 'object' } } } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        const hosts = await hostRegistry.list(auth.namespaceId);
        return {
          hosts: auth.source === 'host-runner'
            ? hosts.filter((h) => h.hostId === auth.userId)
            : hosts,
        };
      },
    );

    // Admin onboarding bundle (S-421.1): secret-free copy-paste instructions
    scope.get(
      "/hosts/onboarding",
      { config: { authScope: 'organization', ux: 'raw' }, schema: { tags: ["Hosts"], summary: "Get secret-free node onboarding bundle", hide: true } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        if (auth.source === 'api-token' || auth.source === 'platform-app' || auth.source === 'host-runner') {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              cause: `Credential source "${auth.source}" cannot access host onboarding instructions.`,
            }),
          });
        }
        if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
          return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
        }
        const rawLocale =
          typeof (request.query as { locale?: unknown } | undefined)?.locale === 'string'
            ? (request.query as { locale: string }).locale
            : (typeof request.headers['accept-language'] === 'string' ? request.headers['accept-language'] : '');
        const locale: 'en' | 'ru' = rawLocale.trim().toLowerCase().startsWith('ru') ? 'ru' : 'en';
        const bundle = buildAdminNodeOnboardingBundle({
          gatewayPublicUrl: resolvePublicUrl(config.port, effectivePublicUrl),
          namespaceId: auth.namespaceId,
          locale,
          ...(distributedExecution?.docsUrl ? { docsUrl: distributedExecution.docsUrl } : {}),
        });
        return reply.code(200).send({ ok: true, data: bundle });
      },
    );

    // Get host by ID (auth required)
    scope.get<{ Params: { hostId: string } }>(
      "/hosts/:hostId",
      { serializerCompiler: ({ httpStatus }) => httpStatus === '200' ? (value) => JSON.stringify(HostDescriptorSchema.parse(value)) : JSON.stringify, config: { authScope: 'organization', uxFixture: { validResult: 'error-envelope' } }, schema: { tags: ["Hosts"], summary: "Get host by ID", params: { type: 'object', properties: { hostId: { type: 'string' } }, required: ['hostId'], additionalProperties: false }, querystring: { type: 'object', properties: {}, additionalProperties: false }, response: { 200: HostDescriptorSchema, 401: { type: 'object' }, 404: { type: 'object' } } } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        const { hostId } = request.params;
        const host = await hostRegistry.get(hostId, auth.namespaceId);
        if (!host) {
          return reply.code(404).send({ error: "Host not found" });
        }
        return host;
      },
    );

    // Deregister host (auth required)
    scope.delete<{ Params: { hostId: string } }>(
      "/hosts/:hostId",
      { config: { authScope: 'organization', uxFixture: { validResult: 'error-envelope' } }, schema: { tags: ["Hosts"], summary: "Deregister a host", params: { type: 'object', properties: { hostId: { type: 'string' } }, required: ['hostId'], additionalProperties: false }, querystring: { type: 'object', properties: {}, additionalProperties: false }, response: { 204: { type: 'null' }, 401: { type: 'object' }, 403: { type: 'object' }, 404: { type: 'object' } } } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        const { hostId } = request.params;
        if (auth.source === 'host-runner') {
          if (auth.userId !== hostId) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: 'host deregister' },
                cause: 'A host runner can only deregister itself.',
              }),
            });
          }
        } else {
          if (auth.source === 'api-token' || auth.source === 'platform-app') {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
                cause: `Credential source "${auth.source}" cannot deregister hosts.`,
              }),
            });
          }
          if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
            return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
          }
        }
        const deleted = await hostRegistry.deregister(hostId, auth.namespaceId);
        if (!deleted) {
          return reply.code(404).send({ error: "Host not found" });
        }
        globalDispatcher.disconnectHost(hostId, auth.namespaceId, 1008, 'Host deregistered');
        executionRegistry.cancelByHost(hostId, 'disconnect', auth.namespaceId);
        return reply.code(204).send();
      },
    );

    // Replace project assignments for a host (S-421.2)
    scope.patch<{ Params: { hostId: string } }>(
      "/hosts/:hostId/projects",
      { config: { authScope: 'organization', ux: 'raw' }, schema: { tags: ["Hosts"], summary: "Assign projects to a host", hide: true } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        if (auth.source === 'api-token' || auth.source === 'platform-app' || auth.source === 'host-runner') {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              cause: `Credential source "${auth.source}" cannot modify host project assignments.`,
            }),
          });
        }
        if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
          return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
        }
        const body = request.body as { projectIds?: unknown } | undefined;
        if (
          !body ||
          !Array.isArray(body.projectIds) ||
          body.projectIds.some((id) => typeof id !== 'string' || id.trim() === '')
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'projectIds' },
              message: 'projectIds must be an array of non-empty strings.',
            }),
          });
        }
        const projectIds = body.projectIds.map((id) => id.trim());
        const { hostId } = request.params;
        const performAssignmentUpdate = async () => {
          const previousHost = await hostRegistry.get(hostId, auth.namespaceId);
          if (!previousHost) {
            return { mutation: null, removedProjectIds: [] as string[] };
          }
          const previousProjectIds = new Set<string>(previousHost.projectIds ?? []);
          if (previousHost.projectId) {
            previousProjectIds.add(previousHost.projectId);
          }
          const nextProjectIds = new Set<string>(projectIds);
          const removedProjectIds = [...previousProjectIds].filter((id) => !nextProjectIds.has(id));
          const mutation = await hostRegistry.setProjectAssignments(hostId, auth.namespaceId, projectIds);
          return { mutation, removedProjectIds };
        };
        const updated = leaseQueue
          ? (
              await leaseQueue.updateAndFenceProjects(
                auth.namespaceId,
                hostId,
                performAssignmentUpdate,
              )
            ).mutation
          : (await performAssignmentUpdate()).mutation;
        if (!updated) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Host "${hostId}" not found.`,
            }),
          });
        }
        globalDispatcher.updateProjectAssignments(hostId, auth.namespaceId, updated.projectIds ?? []);
        return reply.code(200).send({ ok: true, data: updated });
      },
    );

    // Drain a host and fail over sticky interactive leases (S-421.3)
    scope.post<{ Params: { hostId: string } }>(
      "/hosts/:hostId/drain",
      { config: { authScope: 'organization', ux: 'raw' }, schema: { tags: ["Hosts"], summary: "Drain an active execution host", hide: true } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        if (auth.source === 'api-token' || auth.source === 'platform-app' || auth.source === 'host-runner') {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              cause: `Credential source "${auth.source}" cannot drain hosts.`,
            }),
          });
        }
        if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
          return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
        }
        const { hostId } = request.params;
        const host = await hostRegistry.get(hostId, auth.namespaceId);
        if (!host) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Host "${hostId}" not found.`,
            }),
          });
        }
        const body = (request.body ?? {}) as {
          s3SnapshotKey?: unknown;
          workspaceRevision?: unknown;
          projectSnapshots?: unknown;
        };
        let projectSnapshots:
          | Record<string, { s3SnapshotKey?: string; workspaceRevision?: string }>
          | undefined;
        if (body.projectSnapshots !== undefined) {
          if (
            typeof body.projectSnapshots !== 'object' ||
            body.projectSnapshots === null ||
            Array.isArray(body.projectSnapshots)
          ) {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                details: { field: 'projectSnapshots' },
                message: 'projectSnapshots must be an object keyed by projectId.',
              }),
            });
          }
          const normalized: Record<string, { s3SnapshotKey?: string; workspaceRevision?: string }> = {};
          for (const [projId, entry] of Object.entries(body.projectSnapshots)) {
            if (
              !projId.trim() ||
              typeof entry !== 'object' ||
              entry === null ||
              Array.isArray(entry)
            ) {
              return reply.code(400).send({
                ok: false,
                error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                  details: { field: 'projectSnapshots' },
                  message: `Invalid snapshot entry for project "${projId}".`,
                }),
              });
            }
            const rec = entry as Record<string, unknown>;
            const snap: { s3SnapshotKey?: string; workspaceRevision?: string } = {};
            if (rec.s3SnapshotKey !== undefined) {
              if (typeof rec.s3SnapshotKey !== 'string' || rec.s3SnapshotKey.trim() === '') {
                return reply.code(400).send({
                  ok: false,
                  error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                    details: { field: `projectSnapshots.${projId}.s3SnapshotKey` },
                    message: 's3SnapshotKey must be a non-empty string.',
                  }),
                });
              }
              snap.s3SnapshotKey = rec.s3SnapshotKey;
            }
            if (rec.workspaceRevision !== undefined) {
              if (typeof rec.workspaceRevision !== 'string' || rec.workspaceRevision.trim() === '') {
                return reply.code(400).send({
                  ok: false,
                  error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                    details: { field: `projectSnapshots.${projId}.workspaceRevision` },
                    message: 'workspaceRevision must be a non-empty string.',
                  }),
                });
              }
              snap.workspaceRevision = rec.workspaceRevision;
            }
            normalized[projId] = snap;
          }
          projectSnapshots = normalized;
        }
        const updated = await hostRegistry.setDraining(hostId, auth.namespaceId, true);
        globalDispatcher.setDraining(hostId, auth.namespaceId, true);
        const drainResult = leaseQueue
          ? await leaseQueue.drainHost({
              namespaceId: auth.namespaceId,
              hostId,
              ...(typeof body.s3SnapshotKey === 'string' ? { s3SnapshotKey: body.s3SnapshotKey } : {}),
              ...(typeof body.workspaceRevision === 'string' ? { workspaceRevision: body.workspaceRevision } : {}),
              ...(projectSnapshots ? { projectSnapshots } : {}),
            })
          : { draining: true as const, requeuedTaskIds: [] as string[], releasedProjectIds: [] as string[] };
        return reply.code(200).send({
          ok: true,
          data: {
            host: updated,
            ...drainResult,
          },
        });
      },
    );

    registerHostLogRoutes(scope, {
      cache,
      jwtConfig,
      logger: gatewayLogger,
      hostRegistry,
      authEnabled: access.authEnabled,
      leaseQueue,
      projectExists: distributedExecution?.projectExists,
      resolveProjectResidency: distributedExecution?.resolveProjectResidency,
      pdp: userAuth?.pdp,
    });

    // Pull-lease claim for an assigned execution node (S-421.2)
    scope.post<{ Params: { hostId: string } }>(
      "/hosts/:hostId/leases/claim",
      { config: { authScope: 'execution', ux: 'raw' }, schema: { tags: ["Hosts"], summary: "Claim next queued execution lease for host", hide: true } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        const { hostId } = request.params;
        if (auth.source === 'host-runner') {
          if (auth.userId !== hostId) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: 'host lease claim' },
                cause: 'A host runner can only claim leases for itself.',
              }),
            });
          }
        } else {
          if (auth.source === 'api-token' || auth.source === 'platform-app') {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
                cause: `Credential source "${auth.source}" cannot claim host leases.`,
              }),
            });
          }
          if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
            return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
          }
        }
        if (!leaseQueue) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              correlationId: String(request.id),
              message: 'Execution lease queue is not enabled.',
            }),
          });
        }

        const isUnifiedPdp = (
          pdp?: IPolicyDecisionPoint,
        ): pdp is UnifiedPolicyDecisionPoint =>
          Boolean(
            pdp &&
              'enumerateScopedPermissions' in pdp &&
              typeof pdp.enumerateScopedPermissions === 'function',
          );

        let observedDraining = false;
        let observedMissingHost = false;

        const lease = await leaseQueue.claimNextForHost({
          namespaceId: auth.namespaceId,
          hostId,
          assignedProjectIds: [],
          resolveClaimContext: async () => {
            const liveHost = await hostRegistry.get(hostId, auth.namespaceId);
            if (!liveHost) {
              observedMissingHost = true;
              return null;
            }
            const liveDraining =
              liveHost.drainingAt !== undefined ||
              liveHost.status === 'draining' ||
              globalDispatcher.isDraining(hostId, auth.namespaceId);
            if (liveDraining) {
              observedDraining = true;
              globalDispatcher.setDraining(hostId, auth.namespaceId, true);
              return {
                assignedProjectIds: [],
                isDraining: true,
                ...(liveHost.drainingAt !== undefined ? { drainingAt: liveHost.drainingAt } : {}),
              };
            }
            const assignedProjectIds = new Set<string>(liveHost.projectIds ?? []);
            if (liveHost.projectId) {
              assignedProjectIds.add(liveHost.projectId);
            }
            const eligibleProjectIds: string[] = [];
            for (const pid of assignedProjectIds) {
              if (distributedExecution?.resolveProjectResidency) {
                const residency = await distributedExecution.resolveProjectResidency(
                  pid,
                  auth.namespaceId,
                );
                if (residency === 'local-only') {
                  continue;
                }
              }
              eligibleProjectIds.push(pid);
            }
            return {
              assignedProjectIds: eligibleProjectIds,
              isDraining: false,
            };
          },
          authorizeClaim: async (task) => {
            if (!access.authEnabled) {
              return { allow: true };
            }
            if (!userAuth || !isUnifiedPdp(userAuth.pdp)) {
              return { allow: false, reason: 'missing_queued_authority' };
            }
            const payloadObj =
              typeof task.payload === 'object' &&
              task.payload !== null &&
              !Array.isArray(task.payload)
                ? (task.payload as Record<string, unknown>)
                : undefined;
            const rawQueuedBy =
              payloadObj &&
              typeof payloadObj.queuedBy === 'object' &&
              payloadObj.queuedBy !== null &&
              !Array.isArray(payloadObj.queuedBy)
                ? (payloadObj.queuedBy as Record<string, unknown>)
                : undefined;
            if (
              !payloadObj ||
              !rawQueuedBy ||
              typeof rawQueuedBy.userId !== 'string' ||
              rawQueuedBy.userId.trim() === '' ||
              typeof rawQueuedBy.principalType !== 'string' ||
              rawQueuedBy.principalType.trim() === '' ||
              typeof rawQueuedBy.queuedAt !== 'number' ||
              !Number.isFinite(rawQueuedBy.queuedAt) ||
              !Array.isArray(rawQueuedBy.submittedPermissionsCeiling) ||
              rawQueuedBy.submittedPermissionsCeiling.some((p) => typeof p !== 'string') ||
              !Array.isArray(rawQueuedBy.requiredPermissions) ||
              rawQueuedBy.requiredPermissions.some((p) => typeof p !== 'string')
            ) {
              return { allow: false, reason: 'missing_queued_authority' };
            }

            const initiatorUserId = rawQueuedBy.userId;
            const principalType = rawQueuedBy.principalType as PluginCallerDescriptor['principalType'];
            const principalId =
              typeof rawQueuedBy.principalId === 'string' && rawQueuedBy.principalId.trim() !== ''
                ? rawQueuedBy.principalId
                : initiatorUserId;
            const source = typeof rawQueuedBy.source === 'string' ? rawQueuedBy.source : undefined;
            const assurance =
              typeof rawQueuedBy.assurance === 'string'
                ? (rawQueuedBy.assurance as HumanAssurance)
                : undefined;
            const tokenId =
              typeof rawQueuedBy.tokenId === 'string' && rawQueuedBy.tokenId.trim() !== ''
                ? rawQueuedBy.tokenId
                : undefined;
            const patAllowedProjectIds = Array.isArray(rawQueuedBy.patAllowedProjectIds)
              ? (rawQueuedBy.patAllowedProjectIds.filter((id): id is string => typeof id === 'string'))
              : rawQueuedBy.patAllowedProjectIds === null
                ? null
                : undefined;
            const patAllowedPermissions = Array.isArray(rawQueuedBy.patAllowedPermissions)
              ? (rawQueuedBy.patAllowedPermissions.filter((p): p is string => typeof p === 'string'))
              : rawQueuedBy.patAllowedPermissions === null
                ? null
                : undefined;
            const submittedPermissionsCeiling = rawQueuedBy.submittedPermissionsCeiling as string[];
            const requiredPermissions = rawQueuedBy.requiredPermissions as string[];
            const queuedAt = rawQueuedBy.queuedAt;

            const user = await userAuth.users.getById(initiatorUserId);
            if (!user || user.status !== 'active' || user.tenantId !== task.namespaceId) {
              return { allow: false, reason: 'initiator_inactive' };
            }

            let reconstructedPrincipal: AuthenticatedPrincipal;
            if (source === 'api-token' || principalType === 'pat') {
              if (!tokenId) {
                return { allow: false, reason: 'revoked_api_token' };
              }
              const activeToken = await userAuth.apiTokens.findActiveById(tokenId, task.namespaceId);
              if (!activeToken || activeToken.userId !== initiatorUserId) {
                return { allow: false, reason: 'revoked_api_token' };
              }
              if (
                Array.isArray(activeToken.allowedProjectIds) &&
                !activeToken.allowedProjectIds.includes(task.projectId)
              ) {
                return { allow: false, reason: 'pat_project_forbidden' };
              }
              if (
                Array.isArray(patAllowedProjectIds) &&
                !patAllowedProjectIds.includes(task.projectId)
              ) {
                return { allow: false, reason: 'pat_project_forbidden' };
              }
              reconstructedPrincipal = {
                kind: 'pat',
                tokenId: activeToken.tokenId,
                ownerUserId: user.userId,
                tenantId: task.namespaceId,
                allowedProjectIds: activeToken.allowedProjectIds ?? patAllowedProjectIds ?? null,
                allowedPermissions: activeToken.allowedPermissions ?? patAllowedPermissions ?? null,
                assurance: 'none',
              };
            } else if (source === 'proxy-session' || principalType === 'proxy-session') {
              if (Date.now() - queuedAt >= userAuth.accessTtlSec * 1000) {
                return { allow: false, reason: 'proxy_session_expired' };
              }
              reconstructedPrincipal = {
                kind: 'proxy-session',
                userId: user.userId,
                providerNamespaceId: `${task.namespaceId}:proxy`,
                tenantId: task.namespaceId,
                assurance: 'none',
              };
            } else if (
              source === 'recovery-session'
            ) {
              return { allow: false, reason: 'recovery_session_forbidden' };
            } else if (
              source === 'browser-session' ||
              source === 'cli-session' ||
              principalType === 'user'
            ) {
              const sessionFamilyId =
                typeof rawQueuedBy.sessionFamilyId === 'string' &&
                rawQueuedBy.sessionFamilyId.trim() !== ''
                  ? rawQueuedBy.sessionFamilyId.trim()
                  : undefined;
              if (!sessionFamilyId) {
                return { allow: false, reason: 'missing_session_family' };
              }
              const activeFamily = await userAuth.sessions.hasActiveFamily(
                sessionFamilyId,
                initiatorUserId,
              );
              if (!activeFamily) {
                return { allow: false, reason: 'revoked_session' };
              }
              reconstructedPrincipal = {
                kind: 'human',
                userId: user.userId,
                sessionFamilyId,
                ...(tokenId ? { tokenId } : {}),
                tenantId: task.namespaceId,
                source:
                  source === 'browser-session'
                    ? 'browser-session'
                    : 'cli-session',
                assurance:
                  assurance ??
                  (source === 'browser-session' ? 'browser-operator' : 'human-session'),
              };
            } else if (principalType === 'machine') {
              reconstructedPrincipal = {
                kind: 'machine',
                machineId: principalId,
                tenantId: task.namespaceId,
                ...(tokenId ? { tokenId } : {}),
                projectId: task.projectId,
                allowedPermissions: submittedPermissionsCeiling,
              };
            } else {
              return { allow: false, reason: 'unsupported_queued_principal' };
            }

            const scoped = await userAuth.pdp.enumerateScopedPermissions(reconstructedPrincipal, {
              projectId: task.projectId,
            });
            for (const requiredPerm of requiredPermissions) {
              if (
                !permissionSetAllows(scoped.permissions, requiredPerm) ||
                !permissionSetAllows(submittedPermissionsCeiling, requiredPerm)
              ) {
                return { allow: false, reason: `missing_permission:${requiredPerm}` };
              }
            }

            const effectivePermissions: string[] = [];
            for (const perm of submittedPermissionsCeiling) {
              if (permissionSetAllows(scoped.permissions, perm)) {
                effectivePermissions.push(perm);
              }
            }
            for (const perm of scoped.permissions) {
              if (
                permissionSetAllows(submittedPermissionsCeiling, perm) &&
                !effectivePermissions.includes(perm)
              ) {
                effectivePermissions.push(perm);
              }
            }

            const existingDescriptor =
              typeof payloadObj.descriptor === 'object' &&
              payloadObj.descriptor !== null &&
              !Array.isArray(payloadObj.descriptor)
                ? (payloadObj.descriptor as Record<string, unknown>)
                : {};
            const caller: PluginCallerDescriptor = {
              authenticated: true,
              principalType,
              principalId,
              ...(source ? { source: source as PluginCallerDescriptor['source'] } : {}),
              ...(assurance ? { assurance } : {}),
              userId: user.userId,
              tenantId: task.namespaceId,
              projectId: task.projectId,
              permissions: effectivePermissions,
              policyRevision: scoped.policyRevision,
            };

            return {
              allow: true,
              payload: {
                ...payloadObj,
                descriptor: {
                  ...existingDescriptor,
                  caller,
                },
              },
            };
          },
        });

        if (observedMissingHost) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Host "${hostId}" not found.`,
            }),
          });
        }
        if (observedDraining) {
          return reply.code(200).send({ ok: true, data: { lease: null, draining: true } });
        }
        if (lease) {
          const verifiedForLogExport = Boolean(
            lease.projectId &&
              distributedExecution?.projectExists &&
              distributedExecution?.resolveProjectResidency &&
              (await distributedExecution.projectExists(auth.namespaceId, lease.projectId).catch(() => false)),
          );
          const residency = verifiedForLogExport
            ? await distributedExecution!
                .resolveProjectResidency!(lease.projectId, auth.namespaceId)
                .catch(() => 'local-only' as const)
            : undefined;
          const permit = mintLogExportPermit(residency);
          return reply.code(200).send({
            ok: true,
            data: { lease: { ...lease, ...permit } },
          });
        }
        return reply.code(200).send({ ok: true, data: { lease } });
      },
    );

    // Pull-lease heartbeat renewal (S-421.2)
    scope.post<{ Params: { hostId: string; leaseId: string } }>(
      "/hosts/:hostId/leases/:leaseId/renew",
      { config: { authScope: 'execution', ux: 'raw' }, schema: { tags: ["Hosts"], summary: "Renew an active execution lease", hide: true } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        const { hostId, leaseId } = request.params;
        if (auth.source === 'host-runner') {
          if (auth.userId !== hostId) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: 'host lease renew' },
                cause: 'A host runner can only renew leases for itself.',
              }),
            });
          }
        } else {
          if (auth.source === 'api-token' || auth.source === 'platform-app') {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
                cause: `Credential source "${auth.source}" cannot renew host leases.`,
              }),
            });
          }
          if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
            return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
          }
        }
        const body = request.body as {
          epoch?: unknown;
          projectId?: unknown;
          durationMs?: unknown;
        } | undefined;
        if (!body || typeof body.epoch !== 'number' || !Number.isInteger(body.epoch) || body.epoch < 0) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'epoch' },
              message: 'epoch must be a non-negative integer.',
            }),
          });
        }
        if (typeof body.projectId !== 'string' || body.projectId.trim() === '') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'projectId' },
              message: 'projectId must be a non-empty string.',
            }),
          });
        }
        if (
          body.durationMs !== undefined &&
          (typeof body.durationMs !== 'number' || !Number.isFinite(body.durationMs) || body.durationMs <= 0)
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'durationMs' },
              message: 'durationMs must be a positive finite number.',
            }),
          });
        }
        const projectId = body.projectId.trim();
        if (!leaseQueue) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              correlationId: String(request.id),
              message: 'Execution lease queue is not enabled.',
            }),
          });
        }
        const host = await hostRegistry.get(hostId, auth.namespaceId);
        if (!host) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Host "${hostId}" not found.`,
            }),
          });
        }
        const assignedProjectIds = new Set<string>(host.projectIds ?? []);
        if (host.projectId) {
          assignedProjectIds.add(host.projectId);
        }
        if (!assignedProjectIds.has(projectId)) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'host project assignment' },
              message: `Host "${hostId}" is not currently assigned to project "${projectId}".`,
            }),
          });
        }
        if (distributedExecution?.resolveProjectResidency) {
          const residency = await distributedExecution.resolveProjectResidency(
            projectId,
            auth.namespaceId,
          );
          if (residency === 'local-only') {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
                correlationId: String(request.id),
                details: { path: `projects/${projectId}/executionResidency` },
                message: `Project "${projectId}" is locked to local-only residency; remote lease renewal is refused.`,
              }),
            });
          }
        }
        try {
          const renewed = await leaseQueue.renewLease({
            leaseId,
            epoch: body.epoch,
            namespaceId: auth.namespaceId,
            hostId,
            projectId,
            ...(typeof body.durationMs === 'number' ? { durationMs: body.durationMs } : {}),
          });
          const verifiedForLogExport = Boolean(
            projectId &&
              distributedExecution?.projectExists &&
              distributedExecution?.resolveProjectResidency &&
              (await distributedExecution.projectExists(auth.namespaceId, projectId).catch(() => false)),
          );
          const residency = verifiedForLogExport
            ? await distributedExecution!
                .resolveProjectResidency!(projectId, auth.namespaceId)
                .catch(() => 'local-only' as const)
            : undefined;
          const permit = mintLogExportPermit(residency);
          return reply.code(200).send({ ok: true, data: { ...renewed, ...permit } });
        } catch (err) {
          if (err instanceof LeaseOwnershipError) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                correlationId: String(request.id),
                message: err.message,
              }),
            });
          }
          if (err instanceof StaleLeaseEpochError) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
                correlationId: String(request.id),
                details: { path: `leases/${leaseId}/epoch` },
                message: err.message,
                hint: 'Lease epoch is stale; discard this lease and claim the latest lease.',
              }),
            });
          }
          if (err instanceof Error && err.message.startsWith('Unknown leaseId')) {
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
                correlationId: String(request.id),
                message: err.message,
              }),
            });
          }
          throw err;
        }
      },
    );

    // Pull-lease completion with monotonic epoch fencing (S-421.2, S-421.3)
    scope.post<{ Params: { hostId: string; leaseId: string } }>(
      "/hosts/:hostId/leases/:leaseId/complete",
      { config: { authScope: 'execution', ux: 'raw' }, schema: { tags: ["Hosts"], summary: "Complete a claimed execution lease", hide: true } },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        const { hostId, leaseId } = request.params;
        if (auth.source === 'host-runner') {
          if (auth.userId !== hostId) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: 'host lease complete' },
                cause: 'A host runner can only complete leases for itself.',
              }),
            });
          }
        } else {
          if (auth.source === 'api-token' || auth.source === 'platform-app') {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
                cause: `Credential source "${auth.source}" cannot complete host leases.`,
              }),
            });
          }
          if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
            return sendAuthError(reply, 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
          }
        }
        const body = request.body as {
          epoch?: unknown;
          projectId?: unknown;
          s3SnapshotKey?: string;
          workspaceRevision?: string;
          result?: unknown;
        } | undefined;
        if (!body || typeof body.epoch !== 'number' || !Number.isInteger(body.epoch) || body.epoch < 0) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'epoch' },
              message: 'epoch must be a non-negative integer.',
            }),
          });
        }
        if (typeof body.projectId !== 'string' || body.projectId.trim() === '') {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'projectId' },
              message: 'projectId must be a non-empty string.',
            }),
          });
        }
        const projectId = body.projectId.trim();
        if (!leaseQueue) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              correlationId: String(request.id),
              message: 'Execution lease queue is not enabled.',
            }),
          });
        }
        const host = await hostRegistry.get(hostId, auth.namespaceId);
        if (!host) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              message: `Host "${hostId}" not found.`,
            }),
          });
        }
        const assignedProjectIds = new Set<string>(host.projectIds ?? []);
        if (host.projectId) {
          assignedProjectIds.add(host.projectId);
        }
        if (!assignedProjectIds.has(projectId)) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'host project assignment' },
              message: `Host "${hostId}" is not currently assigned to project "${projectId}".`,
            }),
          });
        }
        if (distributedExecution?.resolveProjectResidency) {
          const residency = await distributedExecution.resolveProjectResidency(
            projectId,
            auth.namespaceId,
          );
          if (residency === 'local-only') {
        return reply.code(409).send({
          ok: false,
          error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
            correlationId: String(request.id),
            details: { path: `projects/${projectId}/executionResidency` },
            message: `Project "${projectId}" is locked to local-only residency; remote lease completion is refused.`,
          }),
        });
          }
        }
        try {
          const priorLeased = distributedExecution?.meteringJournal
            ? (
                await leaseQueue.listTasks({
                  namespaceId: auth.namespaceId,
                  projectId,
                  status: 'leased',
                  assignedHostId: hostId,
                })
              ).find((t) => t.leaseId === leaseId)
            : undefined;
          const completed = await leaseQueue.commitLeaseResult({
            leaseId,
            epoch: body.epoch,
            namespaceId: auth.namespaceId,
            hostId,
            projectId,
            ...(typeof body.s3SnapshotKey === 'string' ? { s3SnapshotKey: body.s3SnapshotKey } : {}),
            ...(typeof body.workspaceRevision === 'string' ? { workspaceRevision: body.workspaceRevision } : {}),
            result: body.result,
          });
          if (distributedExecution?.meteringJournal) {
            const leasedAtMs =
              completed.leasedAt ?? priorLeased?.leasedAt ?? completed.createdAt;
            const completedAtMs = Math.max(
              leasedAtMs,
              completed.completedAt ?? completed.updatedAt,
            );
            await distributedExecution.meteringJournal.recordLeaseComputeUsage({
              idempotencyKey: `lease:${leaseId}:${body.epoch}`,
              tenantId: auth.namespaceId,
              projectId,
              leaseId,
              taskId: completed.taskId,
              leasedAtMs,
              completedAtMs,
              metadata: {
                hostId,
                epoch: body.epoch,
              },
            });
          }
          return reply.code(200).send({ ok: true, data: completed });
        } catch (err) {
          if (err instanceof LeaseOwnershipError) {
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
                correlationId: String(request.id),
                message: err.message,
              }),
            });
          }
          if (err instanceof StaleLeaseEpochError) {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
                correlationId: String(request.id),
                details: { path: `leases/${leaseId}/epoch` },
                message: err.message,
                hint: 'Lease epoch is stale; discard this result and claim the latest lease.',
              }),
            });
          }
          if (err instanceof Error && err.message.startsWith('Unknown leaseId')) {
            return reply.code(404).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
                correlationId: String(request.id),
                message: err.message,
              }),
            });
          }
          throw err;
        }
      },
    );

    // Shared workspace snapshot storage across assigned execution nodes (`P1-3`)
    const SNAPSHOTS_COLLECTION = 'execution_workspace_snapshots';
    const snapshotDocs = distributedExecution?.docs ?? userAuth?.docs;
    const inMemorySnapshots = new Map<string, Record<string, unknown>>();
    let snapshotsCollectionReady: Promise<void> | undefined;
    const ensureSnapshotsCollection = async (): Promise<void> => {
      if (!snapshotDocs) {
        return;
      }
      if (!snapshotsCollectionReady) {
        snapshotsCollectionReady = snapshotDocs.ensureCollection(SNAPSHOTS_COLLECTION, {
          indexes: [
            { path: 'key', unique: true },
            { path: ['namespaceId', 'projectId'] },
          ],
        });
      }
      await snapshotsCollectionReady;
    };

    interface SnapshotDoc extends BaseDocument {
      key: string;
      namespaceId: string;
      projectId: string;
      revision: string;
      s3SnapshotKey: string;
      manifest: Record<string, unknown>;
    }

    const isSafeSnapshotKeySegment = (value: string): boolean =>
      value.length > 0 &&
      value !== '.' &&
      value !== '..' &&
      !value.includes('/') &&
      !value.includes('\\') &&
      !value.includes('\0');

    const isSafeSnapshotFilePath = (relPath: string): boolean => {
      if (!relPath || relPath.includes('\0') || relPath.includes('\\') || relPath.startsWith('/')) {
        return false;
      }
      const segments = relPath.split('/');
      for (const seg of segments) {
        if (
          !seg ||
          seg === '.' ||
          seg === '..' ||
          seg === '.git' ||
          seg === '.kb' ||
          seg === 'node_modules'
        ) {
          return false;
        }
      }
      return true;
    };

    const authorizeSnapshotRequest = async (
      request: { authContext?: { source?: string; userId: string; namespaceId: string; permissions: string[] }; id: unknown },
      reply: { code: (status: number) => { send: (body: unknown) => unknown } },
      hostId: string,
      projectId: string,
      revision: string,
    ): Promise<{ namespaceId: string } | null> => {
      const auth = request.authContext;
      if (!auth) {
        sendAuthError(reply as Parameters<typeof sendAuthError>[0], 401);
        return null;
      }
      if (auth.source === 'host-runner') {
        if (auth.userId !== hostId) {
          reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: 'host snapshot access' },
              cause: 'A host runner can only access snapshots for itself.',
            }),
          });
          return null;
        }
      } else {
        if (auth.source === 'api-token' || auth.source === 'platform-app') {
          reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              cause: `Credential source "${auth.source}" cannot access host snapshots.`,
            }),
          });
          return null;
        }
        if (!permissionSetAllows(auth.permissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)) {
          sendAuthError(reply as Parameters<typeof sendAuthError>[0], 403, PERMISSIONS.PLATFORM_SETTINGS_WRITE);
          return null;
        }
      }
      if (!isSafeSnapshotKeySegment(projectId) || !isSafeSnapshotKeySegment(revision)) {
        reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            correlationId: String(request.id),
            details: { field: 'projectId/revision' },
            message: 'Invalid snapshot projectId or revision segment.',
          }),
        });
        return null;
      }
      const host = await hostRegistry.get(hostId, auth.namespaceId);
      if (!host) {
        reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            correlationId: String(request.id),
            message: `Host "${hostId}" not found.`,
          }),
        });
        return null;
      }
      const assignedProjectIds = new Set<string>(host.projectIds ?? []);
      if (host.projectId) {
        assignedProjectIds.add(host.projectId);
      }
      if (!assignedProjectIds.has(projectId)) {
        reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            correlationId: String(request.id),
            details: { permission: 'host project assignment' },
            message: `Host "${hostId}" is not currently assigned to project "${projectId}".`,
          }),
        });
        return null;
      }
      if (distributedExecution?.resolveProjectResidency) {
        const residency = await distributedExecution.resolveProjectResidency(
          projectId,
          auth.namespaceId,
        );
        if (residency === 'local-only') {
          reply.code(409).send({
            ok: false,
            error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
              correlationId: String(request.id),
              details: { path: `projects/${projectId}/executionResidency` },
              message: `Project "${projectId}" is locked to local-only residency; shared workspace snapshots are refused.`,
            }),
          });
          return null;
        }
      }
      return { namespaceId: auth.namespaceId };
    };

    scope.put<{ Params: { hostId: string; projectId: string; revision: string } }>(
      "/hosts/:hostId/snapshots/:projectId/:revision",
      {
        bodyLimit: 50 * 1024 * 1024,
        config: { authScope: 'project', ux: 'raw' },
        schema: {
          tags: ["Hosts"],
          summary: "Upload a shared workspace snapshot manifest for a project revision",
          hide: true,
        },
      },
      async (request, reply) => {
        const { hostId, projectId, revision } = request.params;
        const authorized = await authorizeSnapshotRequest(request, reply, hostId, projectId, revision);
        if (!authorized) {
          return;
        }

        const body = request.body as { manifest?: unknown; cleanSource?: unknown } | undefined;
        const query = request.query as { cleanSource?: unknown } | undefined;
        const isCleanSource = body?.cleanSource === true || query?.cleanSource === 'true';
        const manifest =
          body && typeof body.manifest === 'object' && body.manifest !== null && !Array.isArray(body.manifest)
            ? (body.manifest as Record<string, unknown>)
            : undefined;
        if (
          !manifest ||
          manifest.version !== 1 ||
          manifest.projectId !== projectId ||
          manifest.revision !== revision ||
          !Array.isArray(manifest.files)
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              correlationId: String(request.id),
              details: { field: 'manifest' },
              message: 'Invalid snapshot manifest payload.',
            }),
          });
        }

        const validatedFiles: Array<{ path: string; contentBase64: string }> = [];
        const seenPaths = new Set<string>();
        for (const rawEntry of manifest.files) {
          if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                correlationId: String(request.id),
                details: { field: 'manifest.files' },
                message: 'Each snapshot file entry must be an object.',
              }),
            });
          }
          const entry = rawEntry as Record<string, unknown>;
          if (typeof entry.path !== 'string' || !isSafeSnapshotFilePath(entry.path)) {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                correlationId: String(request.id),
                details: { field: 'manifest.files[].path' },
                message: `Unsafe or excluded snapshot entry path "${String(entry.path ?? '')}".`,
              }),
            });
          }
          if (seenPaths.has(entry.path)) {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                correlationId: String(request.id),
                details: { field: 'manifest.files[].path' },
                message: `Duplicate snapshot entry path "${entry.path}".`,
              }),
            });
          }
          seenPaths.add(entry.path);
          if (typeof entry.contentBase64 !== 'string') {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                correlationId: String(request.id),
                details: { field: 'manifest.files[].contentBase64' },
                message: `Snapshot entry "${entry.path}" must include string contentBase64.`,
              }),
            });
          }
          validatedFiles.push({ path: entry.path, contentBase64: entry.contentBase64 });
        }

        const sorted = [...validatedFiles].sort((a, b) =>
          a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
        );
        const hash = createHash('sha256');
        for (const file of sorted) {
          const content = Buffer.from(file.contentBase64, 'base64');
          hash.update(`${file.path}\0${content.length}\0`);
          hash.update(content);
          hash.update('\0');
        }
        const expected = `rev_${hash.digest('hex')}`;
        if (expected !== revision) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              correlationId: String(request.id),
              details: { field: 'manifest.revision' },
              message: `Snapshot revision mismatch: expected "${expected}", received "${revision}".`,
            }),
          });
        }

        const s3SnapshotKey = `projects/${projectId}/${revision}.json`;
        const key = `${authorized.namespaceId}::${projectId}::${revision}`;
        if (snapshotDocs) {
          await ensureSnapshotsCollection();
          await snapshotDocs.updateOne<SnapshotDoc>(
            SNAPSHOTS_COLLECTION,
            { key: { $eq: key } },
            {
              $set: {
                key,
                namespaceId: authorized.namespaceId,
                projectId,
                revision,
                s3SnapshotKey,
                manifest,
              },
            },
            { upsert: true },
          );
        } else {
          inMemorySnapshots.set(key, manifest);
        }

        if (isCleanSource && leaseQueue) {
          await leaseQueue.setProjectCleanSource(authorized.namespaceId, projectId, {
            s3SnapshotKey,
            workspaceRevision: revision,
          });
        }

        return reply.code(200).send({
          ok: true,
          data: {
            s3SnapshotKey,
            revision,
            ...(isCleanSource ? { cleanSource: true } : {}),
          },
        });
      },
    );

    scope.put<{ Params: { projectId: string }; Body: { revision?: unknown } }>(
      "/api/v1/projects/:projectId/clean-source",
      {
        config: { authScope: 'project', ux: 'raw' },
        schema: {
          tags: ["Projects"],
          summary: "Promote a verified snapshot revision as the project's immutable clean-source baseline",
          hide: true,
        },
      },
      async (request, reply) => {
        const auth = request.authContext;
        if (!auth) {
          return sendAuthError(reply, 401);
        }
        if (
          auth.source === 'host-runner' ||
          auth.source === 'api-token' ||
          auth.source === 'platform-app' ||
          auth.source === 'recovery-session'
        ) {
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              correlationId: String(request.id),
              details: { permission: PERMISSIONS.PLATFORM_SETTINGS_WRITE },
              cause: `Credential source "${auth.source}" cannot promote clean-source baselines.`,
            }),
          });
        }

        const { projectId } = request.params;
        const revision =
          request.body && typeof request.body === 'object' && typeof request.body.revision === 'string'
            ? request.body.revision.trim()
            : '';
        if (!isSafeSnapshotKeySegment(projectId) || !isSafeSnapshotKeySegment(revision)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              correlationId: String(request.id),
              details: { field: 'projectId/revision' },
              message: 'Invalid clean-source projectId or revision segment.',
            }),
          });
        }

        // Resolve target-project authorization via UnifiedPolicyDecisionPoint (`P1-11`, `ADR-0063` §4.2).
        const hasUnifiedPdp = (
          pdp?: IPolicyDecisionPoint,
        ): pdp is UnifiedPolicyDecisionPoint =>
          Boolean(
            pdp &&
              'enumerateScopedPermissions' in pdp &&
              typeof pdp.enumerateScopedPermissions === 'function',
          );
        let effectivePermissions = auth.permissions;
        if (hasUnifiedPdp(userAuth?.pdp)) {
          const principal = request.principal ?? authContextToPrincipal(auth);
          const scoped = await userAuth.pdp.enumerateScopedPermissions(principal, { projectId });
          effectivePermissions = scoped.permissions;
        } else if (access.authEnabled) {
          return sendAuthError(reply, 403, PERMISSIONS.PROJECTS_WRITE);
        }
        if (
          !permissionSetAllows(effectivePermissions, PERMISSIONS.PROJECTS_WRITE) &&
          !permissionSetAllows(effectivePermissions, PERMISSIONS.PLATFORM_SETTINGS_WRITE)
        ) {
          return sendAuthError(reply, 403, PERMISSIONS.PROJECTS_WRITE);
        }
        if (distributedExecution?.resolveProjectResidency) {
          const residency = await distributedExecution.resolveProjectResidency(
            projectId,
            auth.namespaceId,
          );
          if (residency === 'local-only') {
            return reply.code(409).send({
              ok: false,
              error: createErrorEnvelope('KB_CONFIG_CONFLICT', {
                correlationId: String(request.id),
                details: { path: `projects/${projectId}/executionResidency` },
                message: `Project "${projectId}" is locked to local-only residency; cloud clean-source promotion is refused.`,
              }),
            });
          }
        }
        const key = `${auth.namespaceId}::${projectId}::${revision}`;
        let manifest: Record<string, unknown> | undefined;
        if (snapshotDocs) {
          await ensureSnapshotsCollection();
          const [doc] = await snapshotDocs.find<SnapshotDoc>(
            SNAPSHOTS_COLLECTION,
            { key: { $eq: key } },
            { limit: 1 },
          );
          manifest = doc?.manifest;
        } else {
          manifest = inMemorySnapshots.get(key);
        }
        if (!manifest) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              correlationId: String(request.id),
              message: `Snapshot "${projectId}/${revision}" not found.`,
            }),
          });
        }
        const s3SnapshotKey = `projects/${projectId}/${revision}.json`;
        if (!leaseQueue) {
          return reply.code(503).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE', {
              correlationId: String(request.id),
              message: 'Execution lease queue is unavailable.',
            }),
          });
        }
        await leaseQueue.setProjectCleanSource(auth.namespaceId, projectId, {
          s3SnapshotKey,
          workspaceRevision: revision,
        });
        return reply.code(200).send({
          ok: true,
          data: {
            projectId,
            s3SnapshotKey,
            workspaceRevision: revision,
          },
        });
      },
    );

    scope.get<{ Params: { hostId: string; projectId: string; revision: string } }>(
      "/hosts/:hostId/snapshots/:projectId/:revision",
      {
        config: { authScope: 'project', ux: 'raw' },
        schema: {
          tags: ["Hosts"],
          summary: "Download a shared workspace snapshot manifest for a project revision",
          hide: true,
        },
      },
      async (request, reply) => {
        const { hostId, projectId, revision } = request.params;
        const authorized = await authorizeSnapshotRequest(request, reply, hostId, projectId, revision);
        if (!authorized) {
          return;
        }

        const key = `${authorized.namespaceId}::${projectId}::${revision}`;
        let manifest: Record<string, unknown> | undefined;
        if (snapshotDocs) {
          await ensureSnapshotsCollection();
          const [doc] = await snapshotDocs.find<SnapshotDoc>(
            SNAPSHOTS_COLLECTION,
            { key: { $eq: key } },
            { limit: 1 },
          );
          manifest = doc?.manifest;
        } else {
          manifest = inMemorySnapshots.get(key);
        }
        if (!manifest) {
          return reply.code(404).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
              correlationId: String(request.id),
              message: `Snapshot "${projectId}/${revision}" not found.`,
            }),
          });
        }
        return reply.code(200).send({
          ok: true,
          data: { manifest },
        });
      },
    );

    // Execute endpoint — public API for CLI/Studio clients (auth required)
    registerExecuteRoutes(
      scope as unknown as Parameters<typeof registerExecuteRoutes>[0],
      logger,
      {
        authEnabled: access.authEnabled,
        pdp: userAuth?.pdp,
        securityAudit: userAuth?.securityAudit,
        catalog: userAuth?.catalog,
        getManifests:
          !userAuth?.catalog && webhookManifests?.length ? () => webhookManifests : undefined,
        leaseQueue,
        controlPlaneExecutor: distributedExecution?.controlPlaneExecutor,
        resolveProjectResidency: distributedExecution?.resolveProjectResidency,
        resolveProjectRoot: distributedExecution?.resolveProjectRoot,
        containerIsolationVerified: distributedExecution?.containerIsolationVerified,
        projectExists: distributedExecution?.projectExists,
      },
    );

    // Preview tunnel control-plane routes (S-424)
    if (previewManager) {
      registerPreviewRoutes(
        scope as unknown as Parameters<typeof registerPreviewRoutes>[0],
        previewManager,
        {
          authEnabled: access.authEnabled,
          pdp: userAuth?.pdp,
          hostRegistry,
          resolveProjectResidency: distributedExecution?.resolveProjectResidency,
        },
      );
    }

    // Shared installation-scoped PricingCatalogService (ADR-0076 Rev 11, S-505)
    // Reuse sharedQuotaEngine's catalog cache instance whenever available so PUT/DELETE stay coherent.
    const quotaDocs = userAuth?.docs ?? asyncDocs;
    const effectivePricingInstallationId =
      authoritativeInstallationId?.trim() || process.env.KB_INSTALLATION_ID?.trim() || 'default';
    const sharedPricingCatalog = sharedQuotaEngine
      ? sharedQuotaEngine.getPricingCatalog(effectivePricingInstallationId)
      : quotaDocs
        ? new PricingCatalogService({
            docs: quotaDocs,
            installationId: effectivePricingInstallationId,
          })
        : undefined;
    if (sharedPricingCatalog) {
      const platformCoreConfig = (
        platformConfig as {
          core?: { pricing?: LegacyPricingConfigInput };
          pricing?: LegacyPricingConfigInput;
        } | undefined
      );
      const seedPricing = platformCoreConfig?.core?.pricing ?? platformCoreConfig?.pricing;
      if (seedPricing) {
        void sharedPricingCatalog.seedFromConfig(seedPricing).catch((err) => {
          gatewayLogger.warn('Initial pricing config seed failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }

    // AI Gateway — OpenAI-compatible LLM endpoint (auth required)
    const llmPlatformCfg = platformConfig as
      | {
          platform?: {
            adapters?: { llm?: string };
            adapterOptions?: { llm?: { model?: string } };
          };
          adapters?: { llm?: string };
          adapterOptions?: { llm?: { model?: string } };
        }
      | undefined;
    registerLLMGatewayRoutes(
      scope as unknown as Parameters<typeof registerLLMGatewayRoutes>[0],
      logger,
      {
        authEnabled: access.authEnabled,
        quotaEngine: sharedQuotaEngine,
        pricingCatalog: sharedPricingCatalog,
        platformApps: userAuth?.platformApps,
        pdp: userAuth?.pdp,
        installationId: authoritativeInstallationId,
        configuredAdapterPackage:
          llmPlatformCfg?.platform?.adapters?.llm ?? llmPlatformCfg?.adapters?.llm,
        configuredModel:
          llmPlatformCfg?.platform?.adapterOptions?.llm?.model ??
          llmPlatformCfg?.adapterOptions?.llm?.model,
      },
    );

    // Telemetry ingestion — unified event collection (auth required)
    registerTelemetryRoutes(
      scope as unknown as Parameters<typeof registerTelemetryRoutes>[0],
      logger,
      {
        platformApps: userAuth?.platformApps,
        resolveProjectResidency: distributedExecution?.resolveProjectResidency,
      },
    );

    // Unified Platform API — single dispatch for any adapter (auth required)
    registerPlatformRoutes(
      scope as unknown as Parameters<typeof registerPlatformRoutes>[0],
      logger,
      {
        platformApps: userAuth?.platformApps,
        authEnabled: access.authEnabled,
        quotaEngine: sharedQuotaEngine,
        pricingCatalog: sharedPricingCatalog,
        pdp: userAuth?.pdp,
        installationId: authoritativeInstallationId,
        configuredAdapters: {
          llm: llmPlatformCfg?.platform?.adapters?.llm ?? llmPlatformCfg?.adapters?.llm,
          embeddings:
            (llmPlatformCfg?.platform?.adapters as { embeddings?: string } | undefined)?.embeddings ??
            (llmPlatformCfg?.adapters as { embeddings?: string } | undefined)?.embeddings,
        },
      },
    );

    // Hierarchical Quota Governance API (ADR-0076 Rev 10)
    const multiTenantHost =
      process.env.KB_MULTI_TENANT === 'true' ||
      (platformConfig?.gateway &&
        typeof platformConfig.gateway === 'object' &&
        (platformConfig.gateway as { multiTenant?: unknown }).multiTenant === true);
    const installationOperatorIds = (process.env.KB_INSTALLATION_OPERATOR_IDS ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const quotaAlertOutboxWorker = quotaDocs
      ? new QuotaAlertOutboxWorker({
          docs: quotaDocs,
          authAudit: userAuth?.authAudit,
          notifier: (platform as { notifier?: ConstructorParameters<typeof QuotaAlertOutboxWorker>[0]['notifier'] }).notifier,
          logger,
        })
      : undefined;

    registerQuotaRoutes(
      scope as unknown as Parameters<typeof registerQuotaRoutes>[0],
      {
        authEnabled: access.authEnabled,
        multiTenant: Boolean(multiTenantHost),
        installationId: authoritativeInstallationId,
        installationOperatorIds,
        bootstrapTenantId: userAuth?.bootstrapTenantId,
        docs: quotaDocs,
        kv: userAuth?.kv,
        quotaEngine: sharedQuotaEngine,
        pricingCatalog: sharedPricingCatalog,
        pdp: userAuth?.pdp,
        authAudit: userAuth?.authAudit,
        platformApps: userAuth?.platformApps,
        alertOutboxWorker: quotaAlertOutboxWorker,
        logger,
      },
    );

    if (sharedQuotaEngine || quotaAlertOutboxWorker) {
      const quotaWorkerIntervalMs = 60_000;
      const quotaTimer = setInterval(() => {
        if (sharedQuotaEngine) {
          void sharedQuotaEngine
            .sweepExpiredLeases(
              Date.now(),
              authoritativeInstallationId
                ? { installationId: authoritativeInstallationId }
                : undefined,
            )
            .catch((err) => {
              gatewayLogger.warn('Periodic quota lease sweep failed', {
                error: err instanceof Error ? err.message : String(err),
              });
            });
        }
        if (quotaAlertOutboxWorker) {
          void quotaAlertOutboxWorker.dispatchPending().catch((err) => {
            gatewayLogger.warn('Periodic quota alert outbox dispatch failed', {
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }, quotaWorkerIntervalMs);
      quotaTimer.unref();
      app.addHook('onClose', async () => {
        clearInterval(quotaTimer);
      });
    }
    registerGatewayAdminRoutes(scope as unknown as Parameters<typeof registerGatewayAdminRoutes>[0], {
      platformConfig,
      executionMode: platform.hasExecutionBackend ? platform.executionBackend.executionMode : 'unavailable',
      bootId,
      activeConfigRevision,
      ...(platformAdmin?.getAdminMeta ? { getAdminMeta: platformAdmin.getAdminMeta } : {}),
      getDocument: () => (app as unknown as { swagger(): { paths?: Record<string, unknown> } }).swagger(),
    });
    registerAuditLogsRoutes(
      scope as unknown as Parameters<typeof registerAuditLogsRoutes>[0],
      {
        docs: userAuth?.docs,
        pdp: userAuth?.pdp,
        authEnabled: access.authEnabled,
      },
    );

    // Aggregated docs — /openapi-merged.json + /docs-all
    registerAggregatedDocsRoutes(
      scope as unknown as Parameters<typeof registerAggregatedDocsRoutes>[0],
      config,
      serviceTransport,
      cache,
      { authEnabled: access.authEnabled },
    );

    registerInternalRoutes(
      scope as unknown as Parameters<typeof registerInternalRoutes>[0],
      effectiveInternalSecret,
      hostRegistry,
      cache,
    );

    // Webhook admin routes — provision / list / revoke (auth required, inside scope).
    // Registered unconditionally when the resource broker is available so that the
    // admin API (GET /api/v1/webhooks, POST /api/v1/webhooks/provision, DELETE) works
    // even in environments where no webhook-enabled plugins are currently installed.
    if (webhookHistoryStore) {
      const webhookBaseUrl =
        resolvePublicUrl(config.port);
      // Thin adapter: globalDispatcher.call() requires namespaceId — threaded via optional field
      const provisionBackend = {
        async execute({
          handlerRef,
          pluginRoot,
          input,
          namespaceId,
        }: {
          handlerRef: string;
          pluginRoot: string;
          input: unknown;
          namespaceId?: string;
        }): Promise<unknown> {
          if (!namespaceId) {
            return;
          }
          const hostId = globalDispatcher.firstHostWithCapability(
            namespaceId,
            "execution",
          );
          if (!hostId) {
            return;
          }
          return globalDispatcher.call(
            namespaceId,
            hostId,
            "execution",
            "execute",
            [{ handlerRef, pluginRoot, input }],
          );
        },
      };
      registerWebhookAdminRoutes(
        scope as unknown as Parameters<typeof registerWebhookAdminRoutes>[0],
        {
          cache,
          logger,
          backend: provisionBackend,
          manifests: webhookManifests ?? [],
          baseUrl: webhookBaseUrl,
          broker: platform.resourceBroker,
          historyStore: webhookHistoryStore,
        },
      );
      if (connectionStore && eventInboxStore && subscriptionStore && asyncDocs) {
        registerConnectionRoutes(
          scope as unknown as Parameters<typeof registerConnectionRoutes>[0],
          {
            connectionStore,
            eventInboxStore,
            historyStore: webhookHistoryStore,
            docs: asyncDocs,
            baseUrl: webhookBaseUrl,
            securedMode: access.authEnabled,
            logger,
          },
        );
        registerEventEmitRoutes(
          scope as unknown as Parameters<typeof registerEventEmitRoutes>[0],
          {
            eventInboxStore,
            platformApps: userAuth?.platformApps,
            projectEventManifests: distributedExecution?.projectEventManifests ?? (() => []),
            securedMode: access.authEnabled,
            logger,
          },
        );
        registerTriggerRoutes(
          scope as unknown as Parameters<typeof registerTriggerRoutes>[0],
          {
            subscriptions: {
              create: (input) => subscriptionStore.create(input),
              getById: (id) => subscriptionStore.getById(id),
              list: async (filter) => {
                if (filter?.tenantId && filter?.projectId) {
                  return subscriptionStore.listByProject(filter.tenantId, filter.projectId, {
                    includeDeleted: filter.includeDeleted,
                  });
                }
                const docs = await asyncDocs.find<BaseDocument & { subscriptionId?: string; tenantId?: string; projectId?: string; deletedAt?: number }>(
                  "event_subscriptions",
                  filter?.tenantId ? { tenantId: { $eq: filter.tenantId } } : {},
                );
                const records: Awaited<ReturnType<typeof subscriptionStore.getById>>[] = [];
                for (const doc of docs) {
                  if (!doc.subscriptionId) {
                    continue;
                  }
                  const rec = await subscriptionStore.getById(doc.subscriptionId);
                  if (rec && (filter?.includeDeleted || rec.deletedAt === undefined)) {
                    if (!filter?.projectId || rec.projectId === filter.projectId) {
                      records.push(rec);
                    }
                  }
                }
                return records.filter((r): r is NonNullable<typeof r> => r !== null);
              },
              update: async (id, patch, options) => {
                const expectedRevision =
                  options?.expectedRevision ?? (await subscriptionStore.getById(id))?.revision ?? 0;
                return subscriptionStore.update(id, patch, { expectedRevision });
              },
              softDelete: async (id) => {
                const deleted = await subscriptionStore.delete(id);
                if (!deleted) {
                  return null;
                }
                return subscriptionStore.getById(id);
              },
            },
            subscriptionStore,
            eventInbox: eventInboxStore,
            correlationRollup: correlationRollupStore,
            projectEventManifests: distributedExecution?.projectEventManifests ?? (() => []),
            resolveAllowedProjectIds: async (auth, correlationId) => {
              if (auth.patAllowedProjectIds !== undefined) {
                return auth.projectId !== undefined
                  ? auth.patAllowedProjectIds.filter((pid) => pid === auth.projectId)
                  : auth.patAllowedProjectIds;
              }
              if (auth.projectId !== undefined) {
                return [auth.projectId];
              }
              if (!access.authEnabled || auth.permissions.includes('*')) {
                const runDocs = await asyncDocs.find<
                  BaseDocument & { tenantId?: string; correlationId?: string; projectId?: string }
                >(CORRELATION_RUNS_COLLECTION, {
                  tenantId: { $eq: auth.namespaceId },
                  correlationId: { $eq: correlationId },
                });
                return [
                  ...new Set(
                    runDocs
                      .map((d) => d.projectId)
                      .filter((pid): pid is string => typeof pid === 'string' && pid.length > 0),
                  ),
                ];
              }
              return [];
            },
            automationGrants: userAuth?.automationGrants
              ? {
                  upsertGrant: async (grant) => {
                    const record = await userAuth.automationGrants!.upsertGrant(grant);
                    return {
                      grantId: record.grantId,
                      projectId: record.projectId,
                      automationId: record.automationId,
                      trigger: record.trigger,
                      allowedPluginIds: record.allowedPluginIds,
                      allowedPermissions: record.allowedPermissions,
                      ...(record.shell !== undefined ? { shell: record.shell } : {}),
                      configuredByUserId: record.configuredByUserId,
                      revision: record.revision,
                    };
                  },
                  createGrantOnly: async (grant) => {
                    const record = await userAuth.automationGrants!.createGrantOnly(grant);
                    return {
                      grantId: record.grantId,
                      projectId: record.projectId,
                      automationId: record.automationId,
                      trigger: record.trigger,
                      allowedPluginIds: record.allowedPluginIds,
                      allowedPermissions: record.allowedPermissions,
                      ...(record.shell !== undefined ? { shell: record.shell } : {}),
                      configuredByUserId: record.configuredByUserId,
                      revision: record.revision,
                    };
                  },
                  updateGrantIfRevision: async (tenantId, grantId, expectedRevision, grant) => {
                    const record = await userAuth.automationGrants!.updateGrantIfRevision(
                      tenantId,
                      grantId,
                      expectedRevision,
                      grant,
                    );
                    if (!record) {
                      return null;
                    }
                    return {
                      grantId: record.grantId,
                      projectId: record.projectId,
                      automationId: record.automationId,
                      trigger: record.trigger,
                      allowedPluginIds: record.allowedPluginIds,
                      allowedPermissions: record.allowedPermissions,
                      ...(record.shell !== undefined ? { shell: record.shell } : {}),
                      configuredByUserId: record.configuredByUserId,
                      revision: record.revision,
                    };
                  },
                  getGrant: async (tenantId, grantId) => {
                    const record = await userAuth.automationGrants!.getGrant(tenantId, grantId);
                    if (!record) {
                      return null;
                    }
                    return {
                      grantId: record.grantId,
                      projectId: record.projectId,
                      automationId: record.automationId,
                      trigger: record.trigger,
                      allowedPluginIds: record.allowedPluginIds,
                      allowedPermissions: record.allowedPermissions,
                      ...(record.shell !== undefined ? { shell: record.shell } : {}),
                      configuredByUserId: record.configuredByUserId,
                      revision: record.revision,
                    };
                  },
                  deleteGrant: async (tenantId, grantId) => {
                    return userAuth.automationGrants!.deleteGrant(tenantId, grantId);
                  },
                  deleteGrantIfRevision: async (tenantId, grantId, expectedRevision) => {
                    return userAuth.automationGrants!.deleteGrantIfRevision(
                      tenantId,
                      grantId,
                      expectedRevision,
                    );
                  },
                  restoreGrantIfRevision: async (
                    tenantId,
                    grantId,
                    expectedRevision,
                    snapshot,
                  ) => {
                    return userAuth.automationGrants!.restoreGrantIfRevision(
                      tenantId,
                      grantId,
                      expectedRevision,
                      snapshot,
                    );
                  },
                }
              : undefined,
            auditLog: userAuth?.securityAudit
              ? {
                  append: (entry) => userAuth.securityAudit!.append(entry),
                }
              : {
                  append: async (entry) => {
                    logger.info("Trigger audit event", {
                      tenantId: entry.tenantId,
                      action: entry.action,
                      actorId: entry.actorId,
                      targetId: entry.targetId,
                      outcome: entry.outcome,
                      code: entry.code,
                      details: entry.details,
                    });
                  },
                },
            securedMode: access.authEnabled,
            logger,
          },
        );
        if (triggerProposalStore) {
          registerTriggerProposalRoutes(
            scope as unknown as Parameters<typeof registerTriggerProposalRoutes>[0],
            {
              proposals: triggerProposalStore,
              subscriptions: {
                create: (input) => subscriptionStore.create(input),
                getById: (id) => subscriptionStore.getById(id),
                list: async (filter) => {
                  if (filter?.tenantId && filter?.projectId) {
                    return subscriptionStore.listByProject(filter.tenantId, filter.projectId, {
                      includeDeleted: filter.includeDeleted,
                    });
                  }
                  const docs = await asyncDocs.find<
                    BaseDocument & { subscriptionId?: string; tenantId?: string }
                  >(
                    "event_subscriptions",
                    filter?.tenantId ? { tenantId: { $eq: filter.tenantId } } : {},
                  );
                  const records: Awaited<ReturnType<typeof subscriptionStore.getById>>[] = [];
                  for (const doc of docs) {
                    if (!doc.subscriptionId) {
                      continue;
                    }
                    const rec = await subscriptionStore.getById(doc.subscriptionId);
                    if (rec && (filter?.includeDeleted || rec.deletedAt === undefined)) {
                      if (!filter?.projectId || rec.projectId === filter.projectId) {
                        records.push(rec);
                      }
                    }
                  }
                  return records.filter((r): r is NonNullable<typeof r> => r !== null);
                },
                update: async (id, patch, options) => {
                  const expectedRevision =
                    options?.expectedRevision ?? (await subscriptionStore.getById(id))?.revision ?? 0;
                  return subscriptionStore.update(id, patch, { expectedRevision });
                },
                softDelete: async (id) => {
                  const deleted = await subscriptionStore.delete(id);
                  if (!deleted) {
                    return null;
                  }
                  return subscriptionStore.getById(id);
                },
              },
              automationGrants: userAuth?.automationGrants
                ? {
                    upsertGrant: async (grant) => {
                      const record = await userAuth.automationGrants!.upsertGrant(grant);
                      return {
                        grantId: record.grantId,
                        allowedPluginIds: record.allowedPluginIds,
                        allowedPermissions: record.allowedPermissions,
                      };
                    },
                    getGrant: async (tenantId, grantId) => {
                      const record = await userAuth.automationGrants!.getGrant(tenantId, grantId);
                      if (!record) {
                        return null;
                      }
                      return {
                        grantId: record.grantId,
                        allowedPluginIds: record.allowedPluginIds,
                        allowedPermissions: record.allowedPermissions,
                      };
                    },
                    deleteGrant: async (tenantId, grantId) => {
                      return userAuth.automationGrants!.deleteGrant(tenantId, grantId);
                    },
                  }
                : undefined,
              securedMode: access.authEnabled,
              logger,
            },
          );
        }
      }
    }
  });

  // ── Internal Event Inbox query (ADR-0071 / P0-5) ──────────────────────────
  if (eventInboxStore) {
    app.post<{
      Body: {
        tenantId?: unknown;
        projectId?: unknown;
        eventType?: unknown;
        correlationKey?: unknown;
        sinceMs?: unknown;
        limit?: unknown;
      };
    }>("/api/v1/internal/events/query", { config: { ux: "raw", authScope: 'internal-service' } }, async (request, reply) => {
      const provided = request.headers[INTERNAL_SECRET_HEADER];
      if (!provided) {
        return sendAuthError(
          reply,
          401,
          undefined,
          "Internal secret required.",
          "KB_AUTH_REQUIRED",
        );
      }
      if (!internalSecretMatches(effectiveInternalSecret, provided)) {
        return sendAuthError(
          reply,
          403,
          undefined,
          "Invalid internal secret.",
          "KB_AUTH_FORBIDDEN",
        );
      }

      const body =
        request.body && typeof request.body === "object" && !Array.isArray(request.body)
          ? request.body
          : undefined;
      const eventType =
        typeof body?.eventType === "string" ? body.eventType.trim() : "";
      const correlationKey =
        typeof body?.correlationKey === "string" ? body.correlationKey.trim() : "";
      if (!eventType || !correlationKey) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
            message: "eventType and correlationKey must be non-empty strings.",
          }),
        });
      }
      const tenantId =
        typeof body?.tenantId === "string" && body.tenantId.trim()
          ? body.tenantId.trim()
          : undefined;
      const projectId =
        typeof body?.projectId === "string" && body.projectId.trim()
          ? body.projectId.trim()
          : undefined;
      const sinceMs =
        typeof body?.sinceMs === "number" && Number.isFinite(body.sinceMs)
          ? body.sinceMs
          : undefined;
      const limit =
        typeof body?.limit === "number" && Number.isInteger(body.limit) && body.limit > 0
          ? body.limit
          : undefined;

      let allowedSources: Set<string> | undefined;
      if (projectId !== undefined && tenantId !== undefined && subscriptionStore) {
        const projectSubs = await subscriptionStore.listByProject(tenantId, projectId);
        allowedSources = new Set<string>();
        for (const sub of projectSubs) {
          if (sub.deletedAt === undefined && sub.enabled && sub.source !== "*") {
            allowedSources.add(sub.source);
          }
        }
      }

      const events = await eventInboxStore.findRecentEvents({
        ...(tenantId !== undefined ? { tenantId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(allowedSources !== undefined ? { allowedSources } : {}),
        eventType,
        correlationKey,
        ...(sinceMs !== undefined ? { sinceMs } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return reply.code(200).send({ ok: true, events });
    });
  }

  // ── Production TriggerDispatcher (ADR-0071 / P0-1, P0-2, P0-5, P1-9) ─────
  if (eventInboxStore && subscriptionStore && asyncDocs) {
    const dispatchTransport = projectServiceTransport ?? serviceTransport;
    const submitTimeoutMs = config.projectRequestTimeoutMs ?? 30_000;
    const triggerLoopGuard = new TriggerLoopGuard({ docs: asyncDocs, now: asyncNow });
    const dispatcherLoopGuard: ITriggerLoopGuard = {
      checkAndRecord: ({ subscription, event, deliveryId }) =>
        triggerLoopGuard.checkAndRecord({
          tenantId: subscription.tenantId,
          projectId: subscription.projectId,
          subscriptionId: subscription.subscriptionId,
          event,
          deliveryId,
          ...(subscription.cooldownMs !== undefined ? { cooldownMs: subscription.cooldownMs } : {}),
          ...(subscription.maxRunsPerWindow !== undefined
            ? { maxRunsPerWindow: subscription.maxRunsPerWindow }
            : {}),
          ...(subscription.windowMs !== undefined ? { windowMs: subscription.windowMs } : {}),
          ...(subscription.maxCausationDepth !== undefined
            ? { maxCausationDepth: subscription.maxCausationDepth }
            : {}),
        }),
    };
    const dispatchSubscriptions = {
      getById: (id: string) => subscriptionStore.getById(id),
      list: async (filter?: {
        tenantId?: string;
        projectId?: string;
        includeDeleted?: boolean;
      }) => {
        if (filter?.tenantId && filter?.projectId) {
          return subscriptionStore.listByProject(filter.tenantId, filter.projectId, {
            includeDeleted: filter.includeDeleted,
          });
        }
        const docs = await asyncDocs.find<
          BaseDocument & { subscriptionId?: string; tenantId?: string; projectId?: string }
        >(
          "event_subscriptions",
          filter?.tenantId ? { tenantId: { $eq: filter.tenantId } } : {},
        );
        const records: Awaited<ReturnType<typeof subscriptionStore.getById>>[] = [];
        for (const doc of docs) {
          if (!doc.subscriptionId) {
            continue;
          }
          const rec = await subscriptionStore.getById(doc.subscriptionId);
          if (rec && (filter?.includeDeleted || rec.deletedAt === undefined)) {
            if (!filter?.projectId || rec.projectId === filter.projectId) {
              records.push(rec);
            }
          }
        }
        return records.filter((r): r is NonNullable<typeof r> => r !== null);
      },
    };

    const postUpstreamJson = async (
      upstream: ProjectServiceConnectionInfo,
      path: string,
      headers: Record<string, string>,
      body: Record<string, unknown>,
    ): Promise<{ statusCode: number; bodyText: string }> => {
      const targetUrl = new URL(`${upstream.baseUrl}${upstream.pathPrefix ?? ""}${path}`);
      const serialized = JSON.stringify(body);
      const isHttps = targetUrl.protocol === "https:" && !upstream.socketPath;
      const reqFn = isHttps ? httpsRequest : httpRequest;

      return new Promise((resolve, reject) => {
        const req = reqFn(
          {
            protocol: isHttps ? "https:" : "http:",
            hostname: upstream.socketPath ? "localhost" : targetUrl.hostname,
            port: upstream.socketPath ? undefined : (targetUrl.port || (isHttps ? 443 : 80)),
            socketPath: upstream.socketPath,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: "POST",
            headers: {
              ...upstream.headers,
              ...headers,
              "content-length": String(Buffer.byteLength(serialized)),
            },
            timeout: submitTimeoutMs,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode ?? 0,
                bodyText: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("timeout", () => {
          req.destroy(new Error(`Workflow request (${path}) timed out after ${submitTimeoutMs}ms`));
        });
        req.on("error", reject);
        req.end(serialized);
      });
    };

    const postAutomationSubmit = async (
      upstream: ProjectServiceConnectionInfo,
      headers: Record<string, string>,
      body: Record<string, unknown>,
    ): Promise<{ statusCode: number; bodyText: string }> =>
      postUpstreamJson(upstream, "/api/v1/automations/submit", headers, body);

    const deliverWaitObligation = async (
      obligation: WaitForwardObligation,
      ts: number,
    ): Promise<void> => {
      if (!waitForwardStore) {
        return;
      }
      const upstream = await dispatchTransport.resolveProjectService(
        obligation.projectId,
        "workflow",
      );
      if (!upstream) {
        gatewayLogger.warn("Workflow service unavailable for wait-deliver forwarding", {
          projectId: obligation.projectId,
          eventId: obligation.eventId,
          eventType: obligation.eventType,
          obligationId: obligation.obligationId,
        });
        await waitForwardStore.markFailed(
          obligation.obligationId,
          `Workflow service unavailable for project "${obligation.projectId}"`,
          ts,
        );
        return;
      }
      try {
        const { statusCode, bodyText } = await postUpstreamJson(
          upstream,
          "/api/v1/events/wait-deliver",
          {
            "content-type": "application/json",
            "x-kb-project-id": obligation.projectId,
            "x-kb-tenant-id": obligation.tenantId,
            ...(effectiveInternalSecret
              ? { [INTERNAL_SECRET_HEADER]: effectiveInternalSecret }
              : {}),
          },
          {
            tenantId: obligation.tenantId,
            projectId: obligation.projectId,
            eventType: obligation.eventType,
            correlationKey: obligation.correlationKey,
            eventId: obligation.eventId,
            ...(obligation.payload !== undefined ? { payload: obligation.payload } : {}),
            ...(obligation.receivedAtMs !== undefined
              ? { receivedAtMs: obligation.receivedAtMs }
              : {}),
          },
        );
        if (statusCode < 200 || statusCode >= 300) {
          gatewayLogger.warn("Workflow wait-deliver forwarding returned non-2xx", {
            projectId: obligation.projectId,
            eventId: obligation.eventId,
            obligationId: obligation.obligationId,
            statusCode,
            body: bodyText.slice(0, 300),
          });
          await waitForwardStore.markFailed(
            obligation.obligationId,
            `HTTP ${statusCode}: ${bodyText.slice(0, 300)}`,
            ts,
          );
          return;
        }
        await waitForwardStore.markDelivered(obligation.obligationId, ts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        gatewayLogger.warn("Workflow wait-deliver forwarding failed", {
          projectId: obligation.projectId,
          eventId: obligation.eventId,
          obligationId: obligation.obligationId,
          error: message,
        });
        await waitForwardStore.markFailed(obligation.obligationId, message, ts);
      } finally {
        upstream.release?.();
      }
    };

    const resolveWaitForwardProjectIds = async (event: PlatformEvent): Promise<Set<string>> => {
      const targetProjectIds = new Set<string>();
      if (event.projectId) {
        targetProjectIds.add(event.projectId);
      } else {
        // Projectless webhooks (e.g. GitHub `workflow_run.completed`) route strictly to
        // projects holding an active subscription for the exact (tenantId, source).
        const tenantSubs = await dispatchSubscriptions.list({ tenantId: event.tenantId });
        for (const sub of tenantSubs) {
          if (
            sub.projectId &&
            sub.deletedAt === undefined &&
            sub.enabled &&
            sub.tenantId === event.tenantId &&
            sub.source === event.source &&
            sub.source !== "*"
          ) {
            targetProjectIds.add(sub.projectId);
          }
        }
      }
      return targetProjectIds;
    };

    const triggerDispatcher = new TriggerDispatcher({
      eventInbox: eventInboxStore,
      subscriptions: dispatchSubscriptions,
      loopGuard: dispatcherLoopGuard,
      eventBus: userAuth?.eventBus,
      workerId: `gateway-dispatcher-${bootId}`,
      logger,
      now: asyncNow,
      onPersistWaitObligations: waitForwardStore
        ? async (event, eventId, receivedAtMs) => {
            const correlationKey = extractEventCorrelationKey(event);
            if (!event.tenantId || !event.type || !correlationKey) {
              return;
            }
            const targetProjectIds = await resolveWaitForwardProjectIds(event);
            const ts = asyncNow();
            for (const projectId of targetProjectIds) {
              await waitForwardStore.enqueue({
                tenantId: event.tenantId,
                projectId,
                eventId,
                eventType: event.type,
                correlationKey,
                ...(event.data !== undefined ? { payload: event.data } : {}),
                ...(receivedAtMs !== undefined ? { receivedAtMs } : {}),
                now: ts,
              });
            }
          }
        : undefined,
      onEventReconciled: waitForwardStore
        ? async (_event, eventId) => {
            const ts = asyncNow();
            const obligations = await waitForwardStore.list({ eventId, status: "pending" });
            for (const obligation of obligations) {
              if (obligation.nextAttemptAt <= ts) {
                await deliverWaitObligation(obligation, ts);
              }
            }
          }
        : undefined,
      onDrainWaitObligations: waitForwardStore
        ? async (ts) => {
            await waitForwardStore.expireOverdue(ts);
            const due = await waitForwardStore.listDue(ts);
            for (const obligation of due) {
              await deliverWaitObligation(obligation, ts);
            }
          }
        : undefined,
      submitAutomation: async (input): Promise<SubmitAutomationResult> => {
        const upstream = await dispatchTransport.resolveProjectService(input.projectId, "workflow");
        if (!upstream) {
          throw new Error(`Workflow service unavailable for project "${input.projectId}"`);
        }
        try {
          const eventData =
            input.event.data &&
            typeof input.event.data === "object" &&
            !Array.isArray(input.event.data)
              ? input.event.data
              : undefined;
          const { statusCode, bodyText } = await postAutomationSubmit(
            upstream,
            {
              "content-type": "application/json",
              "x-kb-project-id": input.projectId,
              "x-kb-tenant-id": input.tenantId,
              ...(effectiveInternalSecret
                ? { [INTERNAL_SECRET_HEADER]: effectiveInternalSecret }
                : {}),
            },
            {
              workflowId: input.workflowRef,
              inputs: input.inputs,
              trigger: "event",
              grantId: input.grantId,
              automationId: input.subscriptionId,
              correlationId: input.correlationId,
              eventId: input.eventId,
              deliveryId: input.deliveryId,
              idempotencyKey: input.idempotencyKey,
              concurrencyKey: input.concurrencyGroup,
              concurrencyPolicy: input.concurrencyPolicy,
              tenantId: input.tenantId,
              projectId: input.projectId,
              ...(input.trustedRef !== undefined ? { trustedRef: input.trustedRef } : {}),
              ...(input.sourceRef !== undefined ? { sourceRef: input.sourceRef } : {}),
              ...(input.causationId !== undefined ? { causationId: input.causationId } : {}),
              ...(input.causationDepth !== undefined
                ? { causationDepth: input.causationDepth }
                : {}),
              ...(eventData !== undefined ? { eventData } : {}),
            },
          );
          if (statusCode < 200 || statusCode >= 300) {
            throw new Error(
              `Workflow automation submit failed (${statusCode}): ${bodyText.slice(0, 300)}`,
            );
          }
          const parsed = JSON.parse(bodyText) as Record<string, unknown>;
          const nestedData =
            parsed.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)
              ? (parsed.data as Record<string, unknown>)
              : undefined;
          const status = parsed.status ?? nestedData?.status;
          if (status === "suppressed") {
            const reason = parsed.reason ?? nestedData?.reason;
            return {
              status: "suppressed",
              ...(typeof reason === "string" ? { reason } : {}),
            };
          }
          const runId = parsed.runId ?? nestedData?.runId;
          if (typeof runId !== "string" || runId.trim().length === 0) {
            throw new Error("Workflow automation submit response is missing runId");
          }
          if (status === "reused") {
            return { status: "reused", runId };
          }
          if (status === "queued") {
            return { status: "queued", runId };
          }
          return { status: "admitted", runId };
        } finally {
          upstream.release?.();
        }
      },
      onRunAdmitted: correlationRollupStore
        ? async (info) => {
            await correlationRollupStore.recordRunLink({
              correlationId: info.correlationId,
              tenantId: info.tenantId,
              projectId: info.projectId,
              runId: info.runId,
              workflowId: info.workflowId,
              status: "running",
              startedAt: info.startedAt,
            });
          }
        : undefined,
    });
    triggerDispatcher.start(5_000);
    app.addHook("onClose", async () => {
      triggerDispatcher.stop();
    });
    gatewayLogger.info("TriggerDispatcher started (interval=5000ms)");
  }

  // ── Webhook delivery routes (outside gatewayRoutes — no auth middleware) ──────
  // Registered in a separate Fastify scope so both user-auth and machine-token
  // middleware (which live only inside gatewayRoutes) are bypassed automatically.
  // Delivery auth is handled by the webhook router itself (secret / hmac / custom).
  if ((webhookManifests?.length || durableWebhookBridge) && webhookHistoryStore) {
    const webhookBaseUrl =
      resolvePublicUrl(config.port, effectivePublicUrl);
    await app.register(async (webhookScope) => {
      await registerWebhookRoutes(webhookScope, {
        cache,
        broker: platform.resourceBroker,
        logger,
        manifests: webhookManifests ?? [],
        baseUrl: webhookBaseUrl,
        historyStore: webhookHistoryStore,
        ...(durableWebhookBridge
          ? {
              connections: durableWebhookBridge.connections,
              eventIngestor: durableWebhookBridge.eventIngestor,
            }
          : {}),
      });
    });
  }

  // ── Gateway WebSocket endpoints ────────────────────────────────────
  // Must be after ready() so http-proxy's upgrade listener is registered.
  // attachGatewayWs captures it, removes it, and installs a unified handler
  // that dispatches gateway WS paths to raw ws handlers and delegates
  // everything else (upstream WS proxy) to http-proxy.
  await app.ready();
  attachGatewayWs(
    app.server,
    cache,
    jwtConfig,
    logger,
    hostRegistry,
    socketWsUpstreams,
    projectWsServer,
    {
      authEnabled: access.authEnabled,
      allowHelloProjectScope: !access.authEnabled,
      publicUrl: effectivePublicUrl,
      internalSecret: effectiveInternalSecret,
      ...(userAuth ? {
        userAuth: {
          users: userAuth.users,
          sessions: userAuth.sessions,
          apiTokens: userAuth.apiTokens,
          pdp: userAuth.pdp,
          tenantResolver: userAuth.tenantResolver,
          bootstrapTenantId: userAuth.bootstrapTenantId,
          kv: userAuth.kv,
          eventBus: userAuth.eventBus,
          getProviders: userAuth.getProviders ?? (() => userAuth.providers),
          providers: userAuth.providers,
          accountResolver: userAuth.accountResolver,
          authProviderInstances: userAuth.authProviderInstances,
          trustedProxyCidrs: userAuth.trustedProxyCidrs ?? config.auth?.trustedProxyCidrs,
          provisioning: userAuth.provisioning ?? config.auth?.provisioning,
          getProvisioning: userAuth.getProvisioning,
          ensureAuthConfigFresh: userAuth.ensureAuthConfigFresh,
        },
      } : {}),
    },
  );

  return app;
}
