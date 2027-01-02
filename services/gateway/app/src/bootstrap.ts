import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  GATEWAY_SERVICE_NETWORK,
  PlatformAuditStore,
  createErrorEnvelope,
  ErrorEnvelopeError,
  logDiagnosticEvent,
  readInstalledPlatformIdentity,
  type IPlatformAdapters,
  type IServiceTransport,
} from "@kb-labs/core-platform";
import { requireProjectContext, resolveDeploymentTopology } from "@kb-labs/core-runtime";
import { loadEffectiveConfig, readLivePlatformConfigRevision } from "@kb-labs/core-config";
import {
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from "@kb-labs/core-platform/inmemory";
import { makeAssemblyHook, runInSubprocess } from "@kb-labs/plugin-runtime";
import { requireEnvironmentSecret, runService, type ServiceContext } from "@kb-labs/shared-daemon";
import type {
  IHostStore,
  AuthConfig,
  GatewayConfig,
} from "@kb-labs/gateway-contracts";
import type { PluginContextDescriptor, ProjectServiceDeclaration } from "@kb-labs/plugin-contracts";
import type { IContextLogger } from "@kb-labs/core-platform";
import type {
  IDocumentDatabase,
  IDocumentTransaction,
  IKVStore,
  LogRetentionPolicy,
} from "@kb-labs/core-platform/adapters";
import { ExecutionLeaseQueue, ExecutionMeteringJournal, HostStore } from "@kb-labs/gateway-core";
import {
  AccountResolver,
  ApiTokensStore,
  AuthConfigurationService,
  AuthorHandlesStore,
  AuthorRecoveryCodesStore,
  AuthProviderConfigsStore,
  AuthProviderInstancesStore,
  AuthService,
  AuthSettingsStore,
  AuthTransactionStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  GatewayAuthError,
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
  RuntimeAuthConfigManager,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  buildCandidateProviderRegistry,
  classifyTenantRevisionState,
  createAuthSecretCipher,
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createRegistryAuthorService,
  createTenantResolver,
  createUserAuthService,
  deterministicBuiltInEmailPasswordIssuer,
  deterministicBuiltInEmailPasswordNamespaceId,
  ensureBootstrapAdmin,
  ensureBootstrapCliCredentials,
  evaluateAuthReadiness,
  runInDocumentTransaction,
  runRbacStartupMigration,
  sweepExpiredOwnerRecoveryArtifacts,
  type AuthReadiness,
  type BootstrapStatus,
} from "@kb-labs/gateway-auth";
import { loadGatewayConfig } from "./config.js";
import { assertDeploymentAuth, resolveAccess, resolveBootstrapTenantId } from "./access.js";
import { resolveGatewayPressureConfig } from "@kb-labs/gateway-contracts";
import { createServer, type DistributedExecutionServerOptions, type GatewayPlatformAdminOptions, type UserAuthServerDeps } from "./server.js";
import { HostRegistry } from "./hosts/registry.js";
import { globalDispatcher } from "./hosts/dispatcher.js";
import { resolveRegistryAuthorRateLimitFromEnv } from "./auth/registry-author-routes.js";
import { stripPreviewTokenFromUrl } from "./preview/routes.js";
import { registerPressureLimits } from "./pressure/index.js";
import type { WebhookManifestEntry } from "./webhook/router.js";
import type { ProjectRouting } from "./project-routing.js";
import type { HostRoutes } from "./host-routes.js";
import { syncCatalogFromEntityRegistry } from "./auth/rbac-admin-routes.js";

export async function bootstrap(
  repoRoot: string = process.cwd(),
): Promise<void> {
  requireEnvironmentSecret("GATEWAY_INTERNAL_SECRET");
  const scope = resolveGatewayStandaloneScope(process.env.GATEWAY_PROJECT_SCOPE);
  await runService({
    appId: "gateway",
    ...GATEWAY_SERVICE_NETWORK,
    projectScope: scope.projectScope,
    startDir: repoRoot,
    platform: {
      assemblyHook: makeAssemblyHook(),
    },
    setup: scope.configScope === "project"
      ? setup
      : (ctx) => startGateway(ctx, { configScope: scope.configScope }),
  });
}

/** Standalone Gateway defaults to project mode; platform mode is explicit for global API deployments. */
export function resolveGatewayStandaloneScope(
  value: string | undefined,
): { projectScope: "required" | "platform"; configScope: "project" | "platform" } {
  if (value === undefined || value === "project") {
    return { projectScope: "required", configScope: "project" };
  }
  if (value === "platform") {
    return { projectScope: "platform", configScope: "platform" };
  }
  throw new Error("GATEWAY_PROJECT_SCOPE must be 'project' or 'platform'");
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
  /** Whether the injected `documentDatabase` is backed by persistent storage (`P2-1`). */
  readonly persistentDocumentDatabase?: boolean;
  /** Optional project existence check backed by the embedding host's project registry (`R3-H7`). */
  projectExists?: (
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ) => Promise<boolean>;
  /** Callback invoked once ADR-0063 stores and PolicyPDP are initialized so embedding host routes share them. */
  onUserAuthReady?: (userAuth: UserAuthServerDeps) => void;
  /** Optional host-supplied bootId, activeConfigRevision, and live admin capabilities metadata (ADR-0066). */
  platformAdmin?: GatewayPlatformAdminOptions;
  /** Optional project residency lookup (`local-only` / `prefer-local` / `prefer-cloud`). */
  resolveProjectResidency?: DistributedExecutionServerOptions['resolveProjectResidency'];
  /** Optional project root lookup used for fail-closed project plugin trust verification. */
  resolveProjectRoot?: DistributedExecutionServerOptions['resolveProjectRoot'];
  /** Optional project-scoped plugin manifests supplying `exports.events` declarations. */
  projectEventManifests?: DistributedExecutionServerOptions['projectEventManifests'];
  /** Optional host-attested container isolation flag for untrusted execution. */
  containerIsolationVerified?: DistributedExecutionServerOptions['containerIsolationVerified'];
  /** Optional override for control-plane `workspace: 'none'` execution. */
  controlPlaneExecutor?: DistributedExecutionServerOptions['controlPlaneExecutor'];
  /** Optional override for preview domain upstream forwarding. */
  previewProxy?: DistributedExecutionServerOptions['previewProxy'];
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

  // 2b. Fail fast on missing required serviceTransport before initializing
  // auth/RBAC/host/pressure stores and background handles.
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

  const distributedFlag = process.env.KB_DISTRIBUTED_EXECUTION === "true";
  const allowEphemeralDistributedQueue =
    process.env.KB_ALLOW_EPHEMERAL_DISTRIBUTED_QUEUE === "true";
  const isPersistentDocs =
    Boolean(configuredDocs) &&
    options.persistentDocumentDatabase !== false &&
    configuredDocs?.constructor?.name !== "InMemoryDocumentDatabase";
  if (distributedFlag && !isPersistentDocs && !allowEphemeralDistributedQueue) {
    throw new Error(
      "Refusing to start distributed execution (KB_DISTRIBUTED_EXECUTION=true) without a persistent documentDatabase adapter configured. Configure documentDatabase or set KB_ALLOW_EPHEMERAL_DISTRIBUTED_QUEUE=true for ephemeral local testing.",
    );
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
    const auditRetention = (
      runtime.effectiveConfig as {
        platform?: {
          adapterOptions?: {
            logPersistence?: { retention?: LogRetentionPolicy };
          };
        };
      }
    )?.platform?.adapterOptions?.logPersistence?.retention;
    const authAudit = new PlatformAuditStore(
      docs,
      auditRetention ? { retention: auditRetention } : undefined,
    );

    // ADR-0063 stores
    const policyRevisions = new PolicyRevisionsStore(docs, {
      kv,
      eventBus: platform.eventBus,
    });
    const securityAudit = new SecurityAuditStore(
      docs,
      auditRetention ? { retention: auditRetention } : undefined,
    );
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
    const authProviderConfigs = new AuthProviderConfigsStore(docs);
    const authSettings = new AuthSettingsStore(docs);
    const secretCipher = createAuthSecretCipher();
    const allowedSecretEnvPrefixes = config.auth?.allowedSecretEnvPrefixes;
    const userIdentities = new UserIdentitiesStore(docs);
    const authTransactions = new AuthTransactionStore(kv);
    const replayGuard = new KvAssertionReplayGuard(kv);
    const recoveryTokens = new RecoveryTokensStore(docs);
    const authorHandles = new AuthorHandlesStore(docs);
    const authorRecoveryCodes = new AuthorRecoveryCodesStore(docs);

    // Sweep expired local recovery code files at startup (`S-400.15`, secured mode only).
    if (access.authEnabled) {
      await sweepExpiredOwnerRecoveryArtifacts(recoveryTokens, platformRoot).catch(() => undefined);
    }

    // ── Step A: 3-state tenant classification BEFORE ensureBuiltInRoles or provider loading (Plan v7 P1-1)
    let tenantRevisionState: "fresh" | "pre-adr" | "initialized" | "initialized-missing-revision" =
      "fresh";
    let syncedRolePermissionsRevision: number | undefined;
    if (access.authEnabled) {
      if (bootstrapTenantId === "local") {
        throw new Error(
          'Secured mode cannot use reserved tenantId "local". Configure a separate tenantId.',
        );
      }
      tenantRevisionState = await runInDocumentTransaction(
        docs,
        [
          () => roles.ensureSchema(),
          () => authProviderInstances.ensureSchema(),
          () => authProviderConfigs.ensureSchema(),
          () => authSettings.ensureSchema(),
          () => securityAudit.ensureSchema(),
          () => policyRevisions.ensureSchema(),
          () => users.ensureSchema(),
          () => memberships.ensureSchema(),
        ],
        async (tx) => {
          const state = await classifyTenantRevisionState(tx, bootstrapTenantId, policyRevisions);
          if (state === "initialized-missing-revision") {
            throw new GatewayAuthError(
              "KB_AUTH_CONFIG_SYNC_FAILED",
              `Initialized tenant "${bootstrapTenantId}" is missing its authoritative policy revision document. Refusing to start or silently reseed.`,
            );
          }
          if (state === "fresh") {
            const declProviders = config.auth?.providers;
            const hasDecl = declProviders !== undefined && Object.keys(declProviders).length > 0;
            const emailPwdActive = !hasDecl || (declProviders["email-password"] !== undefined && declProviders["email-password"].enabled !== false);
            await policyRevisions.initializeForNewTenant(bootstrapTenantId, tx);
            await roles.ensureBuiltInRoles(bootstrapTenantId, tx);
            await authProviderInstances.registerOrVerifyInstance(
              {
                providerNamespaceId: deterministicBuiltInEmailPasswordNamespaceId(bootstrapTenantId),
                tenantId: bootstrapTenantId,
                providerId: "email-password",
                adapterPackageId: "builtin:email-password",
                issuerOrDirectoryId: deterministicBuiltInEmailPasswordIssuer(bootstrapTenantId),
                status: emailPwdActive ? "active" : "disabled",
              },
              { tx, bumpRevision: false },
            );
          } else if (state === "initialized") {
            await roles.ensureBuiltInRoles(bootstrapTenantId, tx);
            const changed = await roles.syncBuiltInRolePermissions(bootstrapTenantId, tx);
            if (changed) {
              syncedRolePermissionsRevision = await policyRevisions.bumpRevision(
                bootstrapTenantId,
                { tx, deferPublish: true },
              );
            }
          }
          return state;
        },
      );
      if (syncedRolePermissionsRevision !== undefined) {
        await policyRevisions.publishRevisionUpdate(
          bootstrapTenantId,
          syncedRolePermissionsRevision,
        );
      }
    }

    const providerDeps = {
      users,
      credentials,
      tenantId: bootstrapTenantId,
      bcryptCost,
      logger,
      replayGuard,
    };
    const buildProviderDeps = (tenantId: string) => ({
      users,
      credentials,
      tenantId,
      bcryptCost,
      logger,
      replayGuard,
    });

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      authProviderInstances,
      pluginCatalog: rbacPluginCatalog,
      automationGrants,
      userIdentities,
      apiTokens,
      sessions,
      platformApps,
      legacyMemberships: memberships,
      localMode: !access.authEnabled,
    });

    const runtimeAuthConfig = new RuntimeAuthConfigManager({
      docs,
      providerConfigs: authProviderConfigs,
      providerInstances: authProviderInstances,
      settings: authSettings,
      policyRevisions,
      secretCipher,
      declarativeProviders: config.auth?.providers,
      buildProviderDeps,
      allowedSecretEnvPrefixes,
      platformRoot,
      packagePolicy: config.auth?.adapterPackagePolicy,
      pdp,
      audit: securityAudit,
    });

    const authConfigurationService = new AuthConfigurationService({
      docs,
      providerConfigs: authProviderConfigs,
      providerInstances: authProviderInstances,
      settings: authSettings,
      idpGroupMappings,
      users,
      credentials,
      userIdentities,
      policyRevisions,
      secretCipher,
      runtimeManager: runtimeAuthConfig,
      declarativeProviders: config.auth?.providers,
      buildProviderDeps,
      allowedSecretEnvPrefixes,
      platformRoot,
      packagePolicy: config.auth?.adapterPackagePolicy,
      pdp,
      roles,
      audit: securityAudit,
      isNonPersistentStorage: !configuredDocs,
    });

    // Register declarative external provider instances idempotently (quarantining conflicts)
    // and mark removed or disabled declarative instances as `disabled` so `idp-sync` grants
    // are immediately revoked across Gateway and Workflow Daemon PDPs (`M3`, `S-507.11`).
    if (access.authEnabled) {
      const declMap = config.auth?.providers ?? {};
      const hasDeclMap = Object.keys(declMap).length > 0;
      const dbCfgList = await authProviderConfigs.listByTenant(bootstrapTenantId);
      const dbCfgById = new Map(dbCfgList.map((c) => [c.providerId, c]));

      for (const [providerId, entry] of Object.entries(declMap)) {
        if (entry.enabled === false) {
          const existingInst = await authProviderInstances.getByProviderId(bootstrapTenantId, providerId);
          if (existingInst && existingInst.status === "active") {
            await authProviderInstances.setStatus(bootstrapTenantId, providerId, "disabled", {
              bumpRevision: false,
            });
          }
          continue;
        }
        const adapterPackageId =
          entry.type === "email-password" || entry.type === "oidc"
            ? `builtin:${entry.type}`
            : entry.type;
        const issuerOrDirectoryId =
          typeof entry.issuer === "string" && entry.issuer.trim() !== ""
            ? entry.issuer
            : typeof entry.directoryId === "string" && entry.directoryId.trim() !== ""
              ? entry.directoryId
              : entry.type === "email-password"
                ? deterministicBuiltInEmailPasswordIssuer(bootstrapTenantId)
                : `${entry.type}:${providerId}:${bootstrapTenantId}`;
        try {
          await authProviderInstances.registerOrVerifyInstance({
            ...(typeof entry.providerNamespaceId === "string"
              ? { providerNamespaceId: entry.providerNamespaceId }
              : entry.type === "email-password"
                ? { providerNamespaceId: deterministicBuiltInEmailPasswordNamespaceId(bootstrapTenantId) }
                : {}),
            tenantId: bootstrapTenantId,
            providerId,
            adapterPackageId,
            issuerOrDirectoryId,
            ...(entry.assurance ? { assurancePolicy: entry.assurance } : {}),
            status: "active",
          }, { bumpRevision: false });
        } catch (err) {
          if (err instanceof GatewayAuthError && err.code === "KB_AUTH_IDENTITY_CONFLICT") {
            logger.warn("Quarantining conflicting declarative auth provider", {
              providerId,
              tenantId: bootstrapTenantId,
            });
            await securityAudit.append({
              tenantId: bootstrapTenantId,
              action: "auth.provider.namespace_conflict",
              outcome: "conflict",
              code: "KB_AUTH_IDENTITY_CONFLICT",
              details: { providerId, adapterPackageId, issuerOrDirectoryId },
            });
          } else {
            throw err;
          }
        }
      }

      const existingInstances = await authProviderInstances.listByTenant(bootstrapTenantId);
      for (const inst of existingInstances) {
        if (inst.status !== "active") {
          continue;
        }
        const declEntry = declMap[inst.providerId];
        if (declEntry !== undefined) {
          continue; // Handled above
        }
        const dbEntry = dbCfgById.get(inst.providerId);
        if (dbEntry !== undefined) {
          if (!dbEntry.enabled) {
            await authProviderInstances.setStatus(bootstrapTenantId, inst.providerId, "disabled", {
              bumpRevision: false,
            });
          }
          continue;
        }
        // Not in declarative config and not in DB configs: only built-in email-password stays active when no declarative map is set.
        if (inst.providerId === "email-password" && !hasDeclMap) {
          continue;
        }
        await authProviderInstances.setStatus(bootstrapTenantId, inst.providerId, "disabled", {
          bumpRevision: false,
        });
      }
    }

    let initialProviders = (
      await buildCandidateProviderRegistry(config.auth?.providers, providerDeps, {
        platformRoot,
        packagePolicy: config.auth?.adapterPackagePolicy,
        allowEmpty: config.auth?.providers !== undefined,
        tolerateProviderErrors: true,
      })
    ).registry;
    if (access.authEnabled && tenantRevisionState !== "pre-adr") {
      const startupSnap = await runtimeAuthConfig.initializeForStartup(bootstrapTenantId);
      initialProviders = startupSnap.registry;
    }

    const getProviders = (tenantId: string = bootstrapTenantId) =>
      runtimeAuthConfig.getRegistry(tenantId) ?? initialProviders;
    const getProvisioning = (tenantId: string = bootstrapTenantId) => {
      const stored = runtimeAuthConfig.getSettings(tenantId);
      return stored.updatedAt > 0
        ? runtimeAuthConfig.getProvisioning(tenantId)
        : (config.auth?.provisioning ?? runtimeAuthConfig.getProvisioning(tenantId));
    };
    const activeProviders = getProviders();

    const passwordPolicy = createPasswordPolicy({
      minLength: config.auth?.passwordPolicy?.minLength ?? 8,
      maxLength: config.auth?.passwordPolicy?.maxLength ?? 256,
      hibpEnabled: config.auth?.passwordPolicy?.hibpEnabled ?? true,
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
      getProvisioning: async (tenantId) => getProvisioning(tenantId),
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
      getProviders,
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

    const registryAuthorService = createRegistryAuthorService({
      docs,
      users,
      credentials,
      roles,
      roleBindings,
      sessions,
      apiTokens,
      authorHandles,
      authorRecoveryCodes,
      passwordPolicy,
      bcryptCost,
      policyRevisions,
      securityAudit,
    });
    const publicSignupEnabled = process.env.GATEWAY_ALLOW_PUBLIC_SIGNUP === "true";

    let bootstrapStatus: BootstrapStatus = "not-configured";
    const adminEmail =
      config.auth?.bootstrap?.adminEmail ??
      process.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL;

    if (!access.authEnabled) {
      // Local realm seeding (`tenantId: "local"`): completely isolated from secured
      // owner bootstrap/migration so `local-admin` never contaminates `owner-ambiguous`
      // or secured Owner accounts when transitioning `local` -> `secured`.
      try {
        await policyRevisions.initializeForNewTenant("local");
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
    // ── Step B: Unified per-tenant bootstrap completion gate (Plan v7 P1-2)
    const bootstrapFailedTenants = new Set<string>();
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
      providers: await getProviders().operationalList(),
      bcryptCost,
      logger,
    }).catch((err): BootstrapStatus => {
      bootstrapFailedTenants.add(bootstrapTenantId);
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
        bootstrapFailedTenants.add(bootstrapTenantId);
        bootstrapStatus = "failed";
        logger.error(
          "Passwordless Owner identity bootstrap failed (non-fatal)",
          err instanceof Error ? err : new Error(String(err)),
          { tenantId: bootstrapTenantId },
        );
      }
    }

    // ── Step C: Per-tenant gated startup RBAC migration (`S-400.16`, Plan v7 P1-2)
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
      skipOwnerPromotionTenants: bootstrapFailedTenants,
    });

    if (tenantRevisionState === "pre-adr") {
      await runtimeAuthConfig.initializeForStartup(bootstrapTenantId);
    }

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
    const registryAuthorRateLimit = resolveRegistryAuthorRateLimitFromEnv(process.env);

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
      providerDeps,
      credentials,
      runtimeAuthConfig,
      authConfigurationService,
      getProvisioning,
      ensureAuthConfigFresh: (tenantId: string) => runtimeAuthConfig.ensureFresh(tenantId),
      pdp,
      tenantResolver,
      bootstrapTenantId: access.authEnabled ? bootstrapTenantId : "local",
      cookieSecure,
      accessTtlSec,
      refreshTtlSec,
      inviteTtlMs,
      rateLimiter,
      authRateLimit: { loginPerIpPerMinute, loginPerEmailPerMinute },
      ...(Object.keys(registryAuthorRateLimit).length > 0 ? { registryAuthorRateLimit } : {}),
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
      authorRecoveryCodes,
      registryAuthorService,
      publicSignupEnabled,
      isPublicSignupSuspended: () => process.env.GATEWAY_SUSPEND_PUBLIC_SIGNUP === "true",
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

  // 7. Read installed platform identity once and align public/bootstrap URLs.
  // Keep the CLI credential loopback fallback separate from the public origin
  // passed to createServer: secured HTTPS / TLS-proxied deployments without an
  // explicit GATEWAY_PUBLIC_URL or installed receipt must keep request-host +
  // https:// rather than promoting http://127.0.0.1:<port>.
  const installedIdentity = await readInstalledPlatformIdentity(platformRoot);
  const resolvedCookieSecure =
    userAuth?.cookieSecure ?? resolveAuthRuntimeConfig(config.auth, process.env).cookieSecure;
  const resolvedBootstrapGatewayUrl = resolveBootstrapGatewayUrl({
    installedGatewayUrl: installedIdentity?.gatewayUrl,
    bindHost: access.bindHost,
    listenPort,
    authEnabled: access.authEnabled,
    cookieSecure: resolvedCookieSecure,
  });

  // Auto-provision the CLI's first credential for non-local installs (#271).
  if (config.auth?.bootstrap?.provisionCliCredentials === true) {
    const bootstrapAuthService = new AuthService(cache, jwtConfig);
    await ensureBootstrapCliCredentials({
      enabled: true,
      authService: bootstrapAuthService,
      gatewayUrl:
        process.env.GATEWAY_PUBLIC_URL?.trim() ||
        installedIdentity?.gatewayUrl?.trim() ||
        `http://127.0.0.1:${listenPort}`,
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

  // 9. Create server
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

  const previewDomain = process.env.KB_PREVIEW_DOMAIN?.trim() || undefined;
  const studioDomain = process.env.KB_STUDIO_DOMAIN?.trim() || undefined;
  const leaseQueue = distributedFlag ? new ExecutionLeaseQueue({ docs }) : undefined;
  const meteringJournal = distributedFlag ? new ExecutionMeteringJournal({ docs }) : undefined;
  const leaseSweepTimer = leaseQueue
    ? setInterval(() => {
        void leaseQueue.expireStaleLeases().catch(() => undefined);
      }, 15_000)
    : undefined;
  leaseSweepTimer?.unref();

  const defaultControlPlaneExecutor: NonNullable<DistributedExecutionServerOptions["controlPlaneExecutor"]> = async (
    payload,
  ) => {
    const descriptor =
      typeof payload.descriptor === "object" && payload.descriptor !== null && !Array.isArray(payload.descriptor)
        ? (payload.descriptor as Record<string, unknown>)
        : undefined;
    const hostType = descriptor?.hostType;
    const projectId =
      typeof descriptor?.projectId === "string" && descriptor.projectId.trim() !== ""
        ? descriptor.projectId.trim()
        : undefined;
    const pluginId = typeof payload.pluginId === "string" ? payload.pluginId.trim() : "";
    const handlerRef = typeof payload.handlerRef === "string" ? payload.handlerRef : "";

    // Prefer sandboxed subprocess execution with an empty read-only workspace when the plugin is in the catalog (`P1-4`).
    const catalogEntry = pluginId
      ? runtime.catalog.snapshot().manifests.find(
          (entry) => entry.pluginId === pluginId || entry.manifest.id === pluginId,
        )
      : undefined;
    if (catalogEntry && descriptor) {
      const hashIdx = handlerRef.indexOf("#");
      const cleanHandlerRef = (hashIdx >= 0 ? handlerRef.slice(0, hashIdx) : handlerRef).trim();
      const exportSuffix = hashIdx >= 0 ? handlerRef.slice(hashIdx).trim() : "";
      const pluginRoot = resolve(catalogEntry.pluginRoot);
      const handlerPath = resolve(pluginRoot, cleanHandlerRef);
      if (
        !cleanHandlerRef ||
        (!handlerPath.startsWith(`${pluginRoot}${sep}`))
      ) {
        throw new ErrorEnvelopeError(
          createErrorEnvelope("KB_AUTH_FORBIDDEN", {
            details: { permission: "plugin_handler_path" },
            message: `Handler "${handlerRef}" escapes plugin root for "${pluginId}".`,
          }),
        );
      }
      const subprocessHandlerPath = exportSuffix ? `${handlerPath}${exportSuffix}` : handlerPath;
      const emptyCwd = await mkdtemp(join(tmpdir(), "kb-cp-none-"));
      try {
        await chmod(emptyCwd, 0o500);
        const runResult = await runInSubprocess({
          cwd: emptyCwd,
          platform: platform as unknown as IPlatformAdapters,
          descriptor: descriptor as unknown as PluginContextDescriptor,
          handlerPath: subprocessHandlerPath,
          input: payload.input,
          ...(typeof payload.timeoutMs === "number" && Number.isFinite(payload.timeoutMs) && payload.timeoutMs > 0
            ? { timeoutMs: payload.timeoutMs }
            : {}),
        });
        return runResult.data;
      } finally {
        await chmod(emptyCwd, 0o700).catch(() => undefined);
        await rm(emptyCwd, { recursive: true, force: true }).catch(() => undefined);
      }
    }

    if (hostType === "rest" && handlerRef.startsWith("/")) {
      const restUpstream = Object.values(config.upstreams).find(
        (u) => u.serviceId === "rest" || handlerRef.startsWith(u.prefix),
      );
      if (projectId && options.projectServiceTransport?.resolveProjectService && restUpstream) {
        const resolved = await options.projectServiceTransport.resolveProjectService(
          projectId,
          restUpstream.serviceId,
        );
        if (resolved) {
          try {
            const pathPrefix = resolved.pathPrefix ?? "";
            const url = `${resolved.baseUrl.replace(/\/+$/, "")}${pathPrefix}${handlerRef}`;
            const res = await fetch(url, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(resolved.headers ?? {}),
              },
              body: JSON.stringify(payload.input ?? {}),
            });
            const text = await res.text();
            if (!res.ok) {
              throw new ErrorEnvelopeError(
                createErrorEnvelope("KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE", {
                  message: `Control-plane REST upstream returned HTTP ${res.status}.`,
                }),
              );
            }
            try {
              return text ? JSON.parse(text) : null;
            } catch {
              return text;
            }
          } finally {
            resolved.release?.();
          }
        }
      }
      if (restUpstream) {
        const res = await serviceTransport.call(restUpstream.serviceId, {
          path: handlerRef,
          payload: payload.input,
        });
        if (!res.ok) {
          throw new ErrorEnvelopeError(
            createErrorEnvelope("KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE", {
              message: `Control-plane REST upstream returned HTTP ${res.statusCode}.`,
            }),
          );
        }
        return res.payload;
      }
    }

    throw new ErrorEnvelopeError(
      createErrorEnvelope("KB_RUNTIME_EXECUTION_HOST_UNAVAILABLE", {
        message: "Control-plane executor has no in-process handler for this surface.",
      }),
    );
  };

  const defaultPreviewProxy: NonNullable<DistributedExecutionServerOptions["previewProxy"]> = async (
    ctx,
  ) => {
    if (!ctx.tunnel.hostId || ctx.tunnel.hostId === "local") {
      return ctx.reply.code(403).send({
        ok: false,
        error: createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: "preview_remote_host" },
          message: "Preview proxy requires an assigned remote execution host.",
        }),
      });
    }

    const targetHost = await registry.get(ctx.tunnel.hostId, ctx.tunnel.namespaceId);
    const assigned = Boolean(
      targetHost &&
        (targetHost.projectId === ctx.tunnel.projectId ||
          (Array.isArray(targetHost.projectIds) &&
            targetHost.projectIds.includes(ctx.tunnel.projectId))),
    );
    if (!assigned) {
      return ctx.reply.code(403).send({
        ok: false,
        error: createErrorEnvelope("KB_AUTH_FORBIDDEN", {
          details: { permission: "preview_host_assignment" },
          message: `Host "${ctx.tunnel.hostId}" is not currently assigned to project "${ctx.tunnel.projectId}".`,
        }),
      });
    }

    const forwardedHeadersRecord: Record<string, string | string[]> = {};
    for (const [key, value] of Object.entries(ctx.sanitizedHeaders)) {
      const lower = key.toLowerCase();
      if (
        value === undefined ||
        lower === "host" ||
        lower === "connection" ||
        lower === "content-length" ||
        lower === "transfer-encoding" ||
        lower === "keep-alive" ||
        lower === "upgrade"
      ) {
        continue;
      }
      forwardedHeadersRecord[lower] = value;
    }

    const method = ctx.request.method.toUpperCase();
    const hasBody = method !== "GET" && method !== "HEAD" && ctx.request.body !== undefined;
    const bodyBuffer = hasBody
      ? Buffer.isBuffer(ctx.request.body)
        ? ctx.request.body
        : typeof ctx.request.body === "string"
          ? Buffer.from(ctx.request.body, "utf8")
          : Buffer.from(JSON.stringify(ctx.request.body), "utf8")
      : undefined;

    let remoteRes: unknown;
    try {
      remoteRes = await globalDispatcher.call(
        ctx.tunnel.namespaceId,
        ctx.tunnel.hostId,
        "preview",
        "request",
        [
          {
            tunnelId: ctx.tunnel.tunnelId,
            projectId: ctx.tunnel.projectId,
            targetPort: ctx.tunnel.targetPort,
            method,
            path: stripPreviewTokenFromUrl(ctx.request.raw.url ?? "/"),
            headers: forwardedHeadersRecord,
            ...(bodyBuffer ? { bodyBase64: bodyBuffer.toString("base64") } : {}),
          },
        ],
      );
    } catch {
      return ctx.reply.code(502).send({
        ok: false,
        error: createErrorEnvelope("KB_HOST_UNREACHABLE", {
          details: { address: `host:${ctx.tunnel.hostId}:${ctx.tunnel.targetPort}` },
          message: "Preview upstream host is unreachable.",
        }),
      });
    }

    const resRecord =
      typeof remoteRes === "object" && remoteRes !== null && !Array.isArray(remoteRes)
        ? (remoteRes as {
            status?: unknown;
            headers?: unknown;
            setCookies?: unknown;
            bodyBase64?: unknown;
          })
        : {};
    const status = typeof resRecord.status === "number" ? resRecord.status : 502;
    ctx.reply.code(status);

    if (
      typeof resRecord.headers === "object" &&
      resRecord.headers !== null &&
      !Array.isArray(resRecord.headers)
    ) {
      for (const [key, val] of Object.entries(resRecord.headers as Record<string, unknown>)) {
        const lower = key.toLowerCase();
        if (
          lower === "transfer-encoding" ||
          lower === "content-encoding" ||
          lower === "content-length" ||
          lower === "connection" ||
          lower === "set-cookie"
        ) {
          continue;
        }
        if (typeof val === "string" || Array.isArray(val)) {
          ctx.reply.header(key, val);
        }
      }
    }

    if (Array.isArray(resRecord.setCookies) && resRecord.setCookies.length > 0) {
      ctx.reply.header("set-cookie", resRecord.setCookies);
    }
    const payload =
      typeof resRecord.bodyBase64 === "string" && resRecord.bodyBase64.length > 0
        ? Buffer.from(resRecord.bodyBase64, "base64")
        : Buffer.alloc(0);
    return ctx.reply.send(payload);
  };

  const controlPlaneExecutor =
    options.controlPlaneExecutor ?? (distributedFlag ? defaultControlPlaneExecutor : undefined);
  const previewProxy =
    options.previewProxy ?? (previewDomain ? defaultPreviewProxy : undefined);

  const distributedExecution: DistributedExecutionServerOptions | undefined =
    distributedFlag ||
    Boolean(previewDomain) ||
    Boolean(options.resolveProjectResidency) ||
    Boolean(options.resolveProjectRoot) ||
    Boolean(options.projectEventManifests) ||
    Boolean(options.controlPlaneExecutor)
      ? {
          ...(leaseQueue ? { leaseQueue } : {}),
          ...(meteringJournal ? { meteringJournal } : {}),
          ...(controlPlaneExecutor ? { controlPlaneExecutor } : {}),
          ...(previewDomain ? { previewDomain } : {}),
          ...(studioDomain ? { studioDomain } : {}),
          ...(previewProxy ? { previewProxy } : {}),
          ...(options.projectExists ? { projectExists: options.projectExists } : {}),
          ...(options.resolveProjectResidency
            ? { resolveProjectResidency: options.resolveProjectResidency }
            : {}),
          ...(options.resolveProjectRoot
            ? { resolveProjectRoot: options.resolveProjectRoot }
            : {}),
          ...(options.projectEventManifests
            ? { projectEventManifests: options.projectEventManifests }
            : {}),
          ...(options.containerIsolationVerified !== undefined
            ? { containerIsolationVerified: options.containerIsolationVerified }
            : {}),
          docs,
        }
      : undefined;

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
    {
      installationId: installationId ?? installedIdentity?.id,
      ...(resolvedBootstrapGatewayUrl ? { gatewayUrl: resolvedBootstrapGatewayUrl } : {}),
    },
    options.projectServices,
    options.projectServiceTransport,
    options.readinessControlAddress,
    (await loadEffectiveConfig({ platformRoot }))?.data,
    options.stateDaemonSecret,
    options.internalSecret,
    distributedExecution,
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
    if (leaseSweepTimer) {
      clearInterval(leaseSweepTimer);
    }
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
      : env.AUTH_COOKIE_SECURE === "true"
        ? true
        : (authConfig?.cookieSecure ?? true);

  return {
    accessTtlSec,
    refreshTtlSec,
    graceWindowMs,
    bcryptCost,
    cookieSecure,
  };
}

export function resolveBootstrapGatewayUrl(input: {
  installedGatewayUrl?: string;
  bindHost: string;
  listenPort: number;
  authEnabled: boolean;
  cookieSecure: boolean;
}): string | undefined {
  const installedUrl = input.installedGatewayUrl?.trim();
  if (installedUrl) {
    return installedUrl;
  }
  if (isLoopbackHost(input.bindHost) && (!input.authEnabled || !input.cookieSecure)) {
    return `http://127.0.0.1:${input.listenPort}`;
  }
  return undefined;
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
