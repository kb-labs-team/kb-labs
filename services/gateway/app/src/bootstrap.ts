import { randomUUID } from "node:crypto";
import {
  GATEWAY_SERVICE_NETWORK,
  PlatformAuditStore,
  createErrorEnvelope,
  ErrorEnvelopeError,
  logDiagnosticEvent,
  readInstalledPlatformIdentity,
  type IServiceTransport,
} from "@kb-labs/core-platform";
import { requireProjectContext, resolveDeploymentTopology } from "@kb-labs/core-runtime";
import { loadEffectiveConfig, readLivePlatformConfigRevision } from "@kb-labs/core-config";
import {
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from "@kb-labs/core-platform/inmemory";
import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { requireEnvironmentSecret, runService, type ServiceContext } from "@kb-labs/shared-daemon";
import type {
  IHostStore,
  AuthConfig,
  GatewayConfig,
} from "@kb-labs/gateway-contracts";
import type { ProjectServiceDeclaration } from "@kb-labs/plugin-contracts";
import type { IContextLogger } from "@kb-labs/core-platform";
import type { IDocumentDatabase, IDocumentTransaction, IKVStore } from "@kb-labs/core-platform/adapters";
import { HostStore } from "@kb-labs/gateway-core";
import {
  AccountResolver,
  ApiTokensStore,
  AuthProviderInstancesStore,
  AuthService,
  AuthTransactionStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  IdpGroupMappingsStore,
  InvitesStore,
  KvAssertionReplayGuard,
  MembershipsStore,
  OAuthStateStore,
  PasswordResetStore,
  PlatformAppsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  RbacPluginCatalogStore,
  RecoveryTokensStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createTenantResolver,
  createUserAuthService,
  ensureBootstrapAdmin,
  ensureBootstrapCliCredentials,
  evaluateAuthReadiness,
  loadIdentityProviders,
  runRbacStartupMigration,
  sweepExpiredOwnerRecoveryArtifacts,
  type AuthReadiness,
  type BootstrapStatus,
} from "@kb-labs/gateway-auth";
import { loadGatewayConfig } from "./config.js";
import { assertDeploymentAuth, resolveAccess, resolveBootstrapTenantId } from "./access.js";
import { resolveGatewayPressureConfig } from "@kb-labs/gateway-contracts";
import { createServer, type GatewayPlatformAdminOptions, type UserAuthServerDeps } from "./server.js";
import { HostRegistry } from "./hosts/registry.js";
import { registerPressureLimits } from "./pressure/index.js";
import type { WebhookManifestEntry } from "./webhook/router.js";
import type { ProjectRouting } from "./project-routing.js";
import type { HostRoutes } from "./host-routes.js";
import { syncCatalogFromEntityRegistry } from "./auth/rbac-admin-routes.js";

export async function bootstrap(
  repoRoot: string = process.cwd(),
): Promise<void> {
  requireEnvironmentSecret("GATEWAY_INTERNAL_SECRET");
  await runService({
    appId: "gateway",
    ...GATEWAY_SERVICE_NETWORK,
    projectScope: "required",
    startDir: repoRoot,
    platform: {
      assemblyHook: makeAssemblyHook(),
    },
    setup,
  });
}

export async function setup(
  ctx: ServiceContext,
): Promise<() => Promise<void>> {
  return startGateway(ctx, {});
}

export interface GatewayEmbedOptions {
  /** Selects whether the gateway's config and plugin discovery use platform or project roots. */
  configScope?: 'platform' | 'project';
  /**
   * Called with the validated gateway config before anything is derived from
   * it (bind host, access mode, upstreams). May throw to refuse startup.
   */
  configure?: (config: GatewayConfig) => GatewayConfig;
  /**
   * Serves `/api/v1/projects/{projectId}/*` from the runtime of that project
   * (dynamic upstreams). Without it the gateway only routes to the static
   * `upstreams` of its config.
   */
  projectRouting?: ProjectRouting;
  /** Project route IDs and internal bases derived from service manifests. */
  projectServices?: readonly ProjectServiceDeclaration[];
  /** Project-aware connection resolver; local hosts bind it to runtime leases. */
  projectServiceTransport?: Pick<IServiceTransport, "resolveProjectService">;
  /**
   * Machine-level API routes of the host, mounted after the global auth hooks
   * (so they need no auth of their own).
   */
  hostRoutes?: HostRoutes;
  /** Private loopback control endpoint reported only through readiness. */
  readinessControlAddress?: string;
  /** Host-managed secret for the internal loopback state-daemon upstream. */
  stateDaemonSecret?: string;
  /** Internal forwarding secret between Gateway and internal modules/runtimes. */
  internalSecret?: string;
  /** Optional shared documentDatabase injected by embedding host when fallback in-memory DB is shared. */
  documentDatabase?: IDocumentDatabase;
  /** Optional project existence check backed by the embedding host's project registry (`R3-H7`). */
  projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
  /** Callback invoked once ADR-0063 stores and PolicyPDP are initialized so embedding host routes share them. */
  onUserAuthReady?: (userAuth: UserAuthServerDeps) => void;
  /** Optional host-supplied bootId, activeConfigRevision, and live admin capabilities metadata (ADR-0065). */
  platformAdmin?: GatewayPlatformAdminOptions;
}

/** Select the config root using the same scope contract for preflight and startup. */
export function resolveGatewayConfigRoot(
  roots: Pick<ServiceContext, 'platformRoot'> & { projectRoot?: string },
  configScope: GatewayEmbedOptions['configScope'] = 'project',
): string {
  return configScope === 'platform'
    ? roots.platformRoot
    : requireProjectContext(roots.projectRoot);
}

/** Gateway service body with embedding hooks; {@link setup} is the no-hook case. */
export async function startGateway(
  {
    platform,
    projectRoot,
    platformRoot,
    port: listenPort,
    logger: serviceLogger,
    runtime,
  }: ServiceContext,
  options: GatewayEmbedOptions,
): Promise<() => Promise<void>> {
  const configRoot = resolveGatewayConfigRoot({ projectRoot, platformRoot }, options.configScope);
  const logger = serviceLogger
    .forComponent("gateway-bootstrap")
    .forOperation("gateway.bootstrap");
  logger.info("Platform initialized", { projectRoot, platformRoot });

  // 2. Load gateway config from the selected service scope.
  const loadedConfig = await loadGatewayConfig(platformRoot);
  const config = options.configure
    ? options.configure(loadedConfig)
    : loadedConfig;
  const access = resolveAccess(config);
  assertDeploymentAuth(resolveDeploymentTopology(runtime.effectiveConfig), config);
  logger.info("Gateway config loaded", {
    port: listenPort,
    upstreams: Object.keys(config.upstreams),
    configRoot,
    platformRoot,
    configProviderIds: config.auth?.providers
      ? Object.keys(config.auth.providers)
      : [],
  });

  // 3. Create persistent host store backed by the platform document database.
  const configuredDocs =
    options.documentDatabase ?? platform.getAdapter<IDocumentDatabase>("documentDatabase");
  const docs: IDocumentDatabase =
    configuredDocs ?? createInMemoryDocumentDatabase();
  const hostStore: IHostStore = new HostStore(docs);
  if (configuredDocs) {
    logger.info("Host store: documentDatabase-backed (persistent)");
  } else {
    logger.warn("documentDatabase: in-memory fallback (data lost on restart)");
    logger.warn("Host store: in-memory (hosts will be lost on restart)");
  }

  // 3b. User auth & ADR-0063 RBAC infrastructure.
  let userAuth: UserAuthServerDeps | undefined;
  {
    const {
      accessTtlSec,
      refreshTtlSec,
      graceWindowMs,
      bcryptCost,
      cookieSecure,
    } = resolveAuthRuntimeConfig(config.auth, process.env);
    const tenantPattern = config.tenants?.pattern ?? "{tenant}.kblabs.ru";
    const bootstrapTenantId = resolveBootstrapTenantId(config, process.env);

    const configuredKv = platform.getAdapter<IKVStore>("kvStore");
    const kv = configuredKv ?? createInMemoryKVStore();
    const rateLimiter = createRateLimiter(kv);
    if (!configuredKv) {
      logger.warn(
        "kvStore adapter not configured — auth rate limiting using in-memory KV (counters reset on restart)",
      );
    }

    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, {
      refreshTtlMs: refreshTtlSec * 1000,
      graceWindowMs,
    });
    const apiTokens = new ApiTokensStore(docs);
    const platformApps = new PlatformAppsStore(docs);
    const invites = new InvitesStore(docs);
    const passwordResets = new PasswordResetStore(docs);
    const authAudit = new PlatformAuditStore(docs);

    // ADR-0063 stores
    const policyRevisions = new PolicyRevisionsStore(docs, {
      kv,
      eventBus: platform.eventBus,
    });
    const securityAudit = new SecurityAuditStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, {
      policyRevisions,
      legacyMemberships: memberships,
    });
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, {
      roles,
      policyRevisions,
    });
    const authProviderInstances = new AuthProviderInstancesStore(docs, {
      policyRevisions,
      audit: securityAudit,
    });
    const userIdentities = new UserIdentitiesStore(docs);
    const authTransactions = new AuthTransactionStore(kv);
    const replayGuard = new KvAssertionReplayGuard(kv);
    const recoveryTokens = new RecoveryTokensStore(docs);

    // Sweep expired local recovery code files at startup (`S-400.15`, secured mode only).
    if (access.authEnabled) {
      await sweepExpiredOwnerRecoveryArtifacts(recoveryTokens, platformRoot).catch(() => undefined);
    }

    const providerDeps = {
      users,
      credentials,
      tenantId: bootstrapTenantId,
      bcryptCost,
      logger,
      replayGuard,
    };

    let activeProviders = await loadIdentityProviders(
      config.auth?.providers,
      providerDeps,
      {
        platformRoot,
        authProviderInstances,
        audit: securityAudit,
        users,
        packagePolicy: config.auth?.adapterPackagePolicy,
      },
    );
    const getProviders = () => activeProviders;
    const setProviders = (next: typeof activeProviders) => {
      activeProviders = next;
    };

    const passwordPolicy = createPasswordPolicy({
      minLength: config.auth?.passwordPolicy?.minLength ?? 8,
      maxLength: config.auth?.passwordPolicy?.maxLength ?? 256,
      hibpEnabled: config.auth?.passwordPolicy?.hibpEnabled ?? true,
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      pluginCatalog: rbacPluginCatalog,
      automationGrants,
      userIdentities,
      apiTokens,
      sessions,
      platformApps,
      legacyMemberships: memberships,
      localMode: !access.authEnabled,
    });

    const accountResolver = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit: securityAudit,
      ...(options.projectExists ? { projectExists: options.projectExists } : {}),
    });

    const tenantResolver = createTenantResolver({ pattern: tenantPattern });

    const userAuthService = createUserAuthService({
      users,
      credentials,
      memberships,
      sessions,
      invites,
      passwordResets,
      providers: activeProviders,
      passwordPolicy,
      jwtConfig: {
        secret:
          process.env.GATEWAY_JWT_SECRET ?? "dev-insecure-secret-change-me",
      },
      accessTtlSec,
      refreshTtlSec,
      bcryptCost,
      docs,
      pdp,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      securityAudit,
      ...(options.projectExists ? { projectExists: options.projectExists } : {}),
    });

    let bootstrapStatus: BootstrapStatus = "not-configured";
    const adminEmail =
      config.auth?.bootstrap?.adminEmail ??
      process.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL;

    if (!access.authEnabled) {
      // Local realm seeding (`tenantId: "local"`): completely isolated from secured
      // owner bootstrap/migration so `local-admin` never contaminates `owner-ambiguous`
      // or secured Owner accounts when transitioning `local` -> `secured`.
      try {
        await roles.ensureBuiltInRoles("local");
        const existingLocalAdmin = await users.getById("local-admin");
        if (!existingLocalAdmin) {
          await users.create({
            userId: "local-admin",
            tenantId: "local",
            username: "local-admin",
            displayName: "Local Admin",
            status: "active",
            isOwner: true,
            bootstrapManaged: true,
          });
        } else if (existingLocalAdmin.tenantId !== "local") {
          throw new Error(
            `Cannot seed local-admin: existing user "local-admin" belongs to tenant "${existingLocalAdmin.tenantId}", expected reserved tenant "local".`,
          );
        } else if (existingLocalAdmin.status !== "active") {
          await users.setStatus("local-admin", "active");
        }
        const existingBindings = await roleBindings.listBindingsForUser("local", "local-admin", {
          scopeType: "organization",
        });
        const hasOwnerBinding = existingBindings.some(
          (b) => b.scopeType === "organization" && b.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER,
        );
        if (!hasOwnerBinding) {
          await roleBindings.addBinding({
            tenantId: "local",
            scopeType: "organization",
            userId: "local-admin",
            roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
            originType: "system",
            originRef: "local-system-owner",
            grantedBy: "system",
          });
        }
        await syncCatalogFromEntityRegistry("local", rbacPluginCatalog, runtime.catalog);
      } catch (err) {
        logger.error(
          "Local RBAC realm seeding failed (non-fatal)",
          err instanceof Error ? err : new Error(String(err)),
          { tenantId: "local" },
        );
      }
    } else {
    if (bootstrapTenantId === "local") {
      throw new Error(
        'Secured mode cannot use reserved tenantId "local". Configure a separate tenantId.',
      );
    }
    // Seed bootstrap admin account (step 1.14). Idempotent.
    const adminPassword = process.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
    bootstrapStatus = await ensureBootstrapAdmin({
      bootstrap:
        adminEmail && adminPassword
          ? { adminEmail, adminPassword, tenantId: bootstrapTenantId }
          : undefined,
      users,
      credentials,
      memberships,
      providers: await activeProviders.operationalList(),
      bcryptCost,
      logger,
    }).catch((err): BootstrapStatus => {
      logger.error(
        "Bootstrap admin seed failed (non-fatal)",
        err instanceof Error ? err : new Error(String(err)),
        { tenantId: bootstrapTenantId },
      );
      return "failed";
    });

    // Passwordless SSO/Directory Owner bootstrap (`config.auth.bootstrap.ownerIdentity`, `S-400.14`)
    const ownerIdentityCfg = config.auth?.bootstrap?.ownerIdentity;
    if (ownerIdentityCfg) {
      try {
        await roles.ensureBuiltInRoles(bootstrapTenantId);
        const existingUsers = await users.listByTenant(bootstrapTenantId);
        const existingOwner = existingUsers.find((u) => u.isOwner === true);
        if (!existingOwner) {
          const inst = await authProviderInstances.getByProviderId(
            bootstrapTenantId,
            ownerIdentityCfg.providerId,
          );
          const providerNamespaceId =
            ownerIdentityCfg.providerNamespaceId ??
            inst?.providerNamespaceId ??
            `${bootstrapTenantId}:${ownerIdentityCfg.providerId}`;

          const existingBinding = await userIdentities.findByExternalSubject(
            bootstrapTenantId,
            providerNamespaceId,
            ownerIdentityCfg.externalId,
          );
          let ownerUserId: string;
          if (existingBinding) {
            ownerUserId = existingBinding.userId;
            await users.setOwner(bootstrapTenantId, ownerUserId);
            await users.setStatus(ownerUserId, "active");
          } else {
            const createdOwner = await users.create({
              userId: randomUUID(),
              tenantId: bootstrapTenantId,
              ...(ownerIdentityCfg.email ? { email: ownerIdentityCfg.email } : {}),
              username: ownerIdentityCfg.username ?? ownerIdentityCfg.externalId,
              ...(ownerIdentityCfg.displayName
                ? { displayName: ownerIdentityCfg.displayName }
                : {}),
              status: "active",
              isOwner: true,
              bootstrapManaged: true,
            });
            ownerUserId = createdOwner.userId;
            await userIdentities.create({
              tenantId: bootstrapTenantId,
              userId: ownerUserId,
              providerNamespaceId,
              providerId: ownerIdentityCfg.providerId,
              externalId: ownerIdentityCfg.externalId,
              ...(ownerIdentityCfg.email ? { externalEmail: ownerIdentityCfg.email } : {}),
              ...(ownerIdentityCfg.username
                ? { externalUsername: ownerIdentityCfg.username }
                : {}),
            });
          }
          await roleBindings.addBinding({
            tenantId: bootstrapTenantId,
            scopeType: "organization",
            userId: ownerUserId,
            roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
            originType: "system",
            originRef: "bootstrap-owner",
            grantedBy: "system",
          });
          await memberships.addMembership({
            userId: ownerUserId,
            tenantId: bootstrapTenantId,
            groupId: "tenant-admin",
          }).catch(() => undefined);
          if (bootstrapStatus === "not-configured") {
            bootstrapStatus = "provisioned";
          }
        }
      } catch (err) {
        logger.error(
          "Passwordless Owner identity bootstrap failed (non-fatal)",
          err instanceof Error ? err : new Error(String(err)),
          { tenantId: bootstrapTenantId },
        );
      }
    }

    // Safe idempotent startup RBAC migration (`S-400.16`)
    await runRbacStartupMigration({
      docs,
      users,
      credentials,
      memberships,
      roles,
      roleBindings,
      policyRevisions,
      authProviderInstances,
      userIdentities,
      audit: securityAudit,
      tenantIds: [bootstrapTenantId],
    }).catch((err) => {
      logger.error(
        "RBAC startup migration failed (non-fatal)",
        err instanceof Error ? err : new Error(String(err)),
        { tenantId: bootstrapTenantId },
      );
    });

    // Sync discovered plugin permissions into RBAC catalog (`S-402.1`, `S-403.1`)
    await syncCatalogFromEntityRegistry(bootstrapTenantId, rbacPluginCatalog, runtime.catalog);
    }

    const inviteTtlMs = process.env.AUTH_INVITE_TTL_MS
      ? parseInt(process.env.AUTH_INVITE_TTL_MS, 10)
      : (config.auth?.inviteTtlMs ?? 7 * 24 * 60 * 60 * 1000);

    const loginPerIpPerMinute = process.env.AUTH_LOGIN_RATE_LIMIT_PER_IP
      ? parseInt(process.env.AUTH_LOGIN_RATE_LIMIT_PER_IP, 10)
      : (config.auth?.rateLimit?.loginPerIpPerMinute ?? 10);
    const loginPerEmailPerMinute = process.env.AUTH_LOGIN_RATE_LIMIT_PER_EMAIL
      ? parseInt(process.env.AUTH_LOGIN_RATE_LIMIT_PER_EMAIL, 10)
      : (config.auth?.rateLimit?.loginPerEmailPerMinute ?? 5);

    const oauthState = new OAuthStateStore(kv);

    const hasRedirectProvider = activeProviders
      .list()
      .some((p) => p.kind === "redirect");
    if (hasRedirectProvider && !configuredKv) {
      logger.warn(
        "OAuth requires a shared kvStore (Redis) in multi-process/HA; in-memory state is per-process and callbacks may land on a different worker",
      );
    }

    const authReadiness = async () =>
      evaluateAuthReadiness({
        authEnabled: access.authEnabled,
        loopbackOnly: isLoopbackHost(access.bindHost),
        tenantId: bootstrapTenantId,
        jwtSecretIsDefault: !process.env.GATEWAY_JWT_SECRET,
        bootstrap: { status: bootstrapStatus, email: adminEmail },
        users,
        memberships,
        credentials,
        providers: await activeProviders.operationalList(),
      });
    await logAuthReadiness(authReadiness, logger);

    userAuth = {
      userAuthService,
      users,
      memberships,
      sessions,
      apiTokens,
      platformApps,
      invites,
      authAudit,
      providers: activeProviders,
      getProviders,
      setProviders,
      providerDeps,
      pdp,
      tenantResolver,
      bootstrapTenantId,
      cookieSecure,
      accessTtlSec,
      refreshTtlSec,
      inviteTtlMs,
      rateLimiter,
      authRateLimit: { loginPerIpPerMinute, loginPerEmailPerMinute },
      oauthState,
      authReadiness,
      docs,
      kv,
      eventBus: platform.eventBus,
      platformRoot,
      catalog: runtime.catalog,
      policyRevisions,
      securityAudit,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      automationGrants,
      rbacPluginCatalog,
      authProviderInstances,
      userIdentities,
      authTransactions,
      recoveryTokens,
      accountResolver,
      trustedProxyCidrs: config.auth?.trustedProxyCidrs,
      provisioning: config.auth?.provisioning,
      adapterPackagePolicy: config.auth?.adapterPackagePolicy,
      ...(options.projectExists ? { projectExists: options.projectExists } : {}),
    };

    options.onUserAuthReady?.(userAuth);

    logger.info("User auth & ADR-0063 RBAC infrastructure initialised", {
      tenantPattern,
      bootstrapTenantId,
      cookieSecure,
      persistent: !!configuredDocs,
    });
  }

  // 4. Create host registry with cache + store
  const cache = platform.cache;
  const registry = new HostRegistry(cache, hostStore);

  // 5. Restore persisted hosts into cache
  let restoredCount = 0;
  try {
    restoredCount = await registry.restore();
  } catch (error) {
    logDiagnosticEvent(platform.logger, {
      domain: "registry",
      event: "gateway.hosts.restore",
      level: "error",
      reasonCode: "registry_restore_failed",
      message: "Failed to restore gateway host registry",
      outcome: "failed",
      error: error instanceof Error ? error : new Error(String(error)),
      serviceId: "gateway",
      evidence: {
        persistentStore: !!hostStore,
      },
    });
  }
  if (restoredCount > 0) {
    logger.info("Restored hosts from store", { count: restoredCount });
  }

  // 5b. Discover plugin manifests for webhook route registration.
  let webhookManifests: WebhookManifestEntry[] = [];
  try {
    const snapshot = runtime.catalog.snapshot();
    webhookManifests = snapshot.manifests
      .filter((entry) => (entry.manifest.webhooks?.handlers?.length ?? 0) > 0)
      .map((entry) => ({
        pluginId: entry.pluginId,
        manifest: entry.manifest,
        pluginRoot: entry.pluginRoot,
      }));
    if (webhookManifests.length > 0) {
      logger.info("Webhook manifests discovered", {
        count: webhookManifests.length,
      });
    }
  } catch (err) {
    logger.warn("Webhook manifest discovery failed — webhook routes disabled", {
      error: err instanceof Error ? err.message : String(err),
    });
    webhookManifests = [];
  }

  // 6. Build JWT config
  const DEV_JWT_SECRET = "dev-insecure-secret-change-me";
  const jwtSecret = process.env.GATEWAY_JWT_SECRET;
  const isProduction = process.env.NODE_ENV === "production";
  if (!jwtSecret && isProduction) {
    throw new Error(
      "GATEWAY_JWT_SECRET must be set in production. " +
        "Generate one with: node -e \"console.log(require('crypto').randomBytes(64).toString('hex'))\"",
    );
  }
  if (!jwtSecret) {
    logger.warn(
      "GATEWAY_JWT_SECRET not set — using insecure default (dev only, never use in production!)",
    );
  }
  const jwtConfig = { secret: jwtSecret ?? DEV_JWT_SECRET };

  // 7. Auto-provision the CLI's first credential for non-local installs (#271).
  if (config.auth?.bootstrap?.provisionCliCredentials === true) {
    const bootstrapAuthService = new AuthService(cache, jwtConfig);
    await ensureBootstrapCliCredentials({
      enabled: true,
      authService: bootstrapAuthService,
      gatewayUrl: `http://127.0.0.1:${listenPort}`,
      logger,
    }).catch((err: unknown) => {
      logger.warn("Bootstrap CLI credentials provisioning failed (non-fatal)", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // 8. Register HTTP pressure-control limits (ADR-0056).
  if (platform.hasResourceBroker) {
    registerPressureLimits(
      platform.resourceBroker,
      resolveGatewayPressureConfig(config, access.authEnabled),
      platform.logger,
    );
  } else {
    logger.warn("Resource broker unavailable — pressure control disabled");
  }

  // 9. Get service transport from platform adapter.
  const serviceTransport =
    platform.getAdapter<IServiceTransport>("serviceTransport");
  if (!serviceTransport) {
    throw new Error(
      "Gateway requires the serviceTransport adapter. " +
        "Configure it in kb.config.json:\n" +
        '  "adapters": { "serviceTransport": "@kb-labs/adapters-service-transport-http" },\n' +
        '  "adapterOptions": { "serviceTransport": { "services": { "rest": { "url": "http://127.0.0.1:5050" }, ... } } }',
    );
  }

  // 10. Create server
  const installedIdentity = await readInstalledPlatformIdentity(platformRoot);
  const installationId = process.env.KB_INSTALLATION_ID;
  if (installedIdentity && !installationId) {
    throw new ErrorEnvelopeError(createErrorEnvelope("KB_INSTALL_RECEIPT_UNAVAILABLE", {
      cause: "The installed Gateway launcher did not provide KB_INSTALLATION_ID.",
      hint: `Run \"kb-create update --platform-root ${platformRoot}\" or reinstall the platform, then retry.`,
    }));
  }
  if (installedIdentity && installationId !== installedIdentity.id) {
    throw new ErrorEnvelopeError(createErrorEnvelope("KB_INSTALL_RECEIPT_UNAVAILABLE", {
      cause: "The installed Gateway identity does not match the active platform receipt.",
      hint: `Run \"kb-create update --platform-root ${platformRoot}\" or reinstall the platform, then retry.`,
    }));
  }

  const liveRevision = await readLivePlatformConfigRevision(platformRoot)
    .then((snap) => snap.revision)
    .catch(() => undefined);
  const server = await createServer(
    { ...config, port: listenPort },
    cache,
    platform.logger,
    jwtConfig,
    registry,
    serviceTransport,
    userAuth,
    webhookManifests,
    options.projectRouting,
    options.hostRoutes,
    undefined,
    { installationId: installationId ?? installedIdentity?.id },
    options.projectServices,
    options.projectServiceTransport,
    options.readinessControlAddress,
    (await loadEffectiveConfig({ platformRoot }))?.data,
    options.stateDaemonSecret,
    options.internalSecret,
    {
      ...options.platformAdmin,
      activeConfigRevision: options.platformAdmin?.activeConfigRevision ?? liveRevision,
    },
  );

  // 11. Listen
  const { authEnabled, bindHost } = access;

  if (!authEnabled && !isLoopbackHost(bindHost)) {
    throw new Error(
      `Refusing to start: auth is disabled but the gateway binds to "${bindHost}" ` +
        `(not loopback). A no-auth platform reachable on the network grants full ` +
        `access to anyone. Either set gateway.auth.enabled = true, or bind to ` +
        `127.0.0.1 (gateway.host) for solo/local use.`,
    );
  }

  const address = await server.listen({ port: listenPort, host: bindHost });
  logger.info("Gateway listening", {
    address,
    authEnabled,
  });

  return async () => {
    await server.close();
    logger.info("Gateway service resources closed");
  };
}

export function resolveAuthRuntimeConfig(
  authConfig: AuthConfig | undefined,
  env: NodeJS.ProcessEnv,
): {
  accessTtlSec: number;
  refreshTtlSec: number;
  graceWindowMs: number;
  bcryptCost: number;
  cookieSecure: boolean;
} {
  const accessTtlSec = env.AUTH_ACCESS_TTL_SEC
    ? parseInt(env.AUTH_ACCESS_TTL_SEC, 10)
    : (authConfig?.sessionAccessTtlSec ?? 900);
  const refreshTtlSec = env.AUTH_REFRESH_TTL_SEC
    ? parseInt(env.AUTH_REFRESH_TTL_SEC, 10)
    : (authConfig?.sessionRefreshTtlSec ?? 30 * 24 * 3600);
  const graceWindowMs = (authConfig?.refreshGraceWindowSec ?? 5) * 1000;
  const bcryptCost = authConfig?.bcryptCost ?? 12;
  const cookieSecure =
    env.AUTH_COOKIE_SECURE === "false"
      ? false
      : (authConfig?.cookieSecure ?? true);

  return {
    accessTtlSec,
    refreshTtlSec,
    graceWindowMs,
    bcryptCost,
    cookieSecure,
  };
}

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return (
    h === "127.0.0.1" ||
    h === "localhost" ||
    h === "::1" ||
    h === "[::1]" ||
    h.startsWith("127.")
  );
}

export async function logAuthReadiness(
  evaluate: () => Promise<AuthReadiness>,
  logger: IContextLogger,
): Promise<void> {
  try {
    const readiness = await evaluate();
    for (const issue of readiness.issues) {
      const meta = { code: issue.code, hint: issue.hint };
      if (issue.severity === "error") {
        logger.error(`auth-readiness: ${issue.message}`, undefined, meta);
      } else {
        logger.warn(`auth-readiness: ${issue.message}`, meta);
      }
    }
    if (readiness.ok && readiness.issues.length === 0) {
      logger.info("auth-readiness: ok", {
        authEnabled: readiness.authEnabled,
        activeAdmins: readiness.activeAdmins,
      });
    }
  } catch (err) {
    logger.warn("auth-readiness: check failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
