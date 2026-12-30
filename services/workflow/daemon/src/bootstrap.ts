/**
 * @module @kb-labs/workflow-daemon/bootstrap
 * Bootstrap workflow daemon - initialize platform, engine, worker, and HTTP server
 */

import { createConfiguredActivityService, type LogRetentionPolicy } from "@kb-labs/core-platform";
import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import {
  WaitEventStore,
  WorkflowEngine,
  WorkflowRuntimeLeaseLostError,
  WorkflowService,
  DAEMON_LEASE_HEARTBEAT_INTERVAL_MS,
  createDefaultSecretProvider,
  requireWorkflowProjectId,
  type WaitEventCandidate,
} from "@kb-labs/workflow-engine";
import { getListenOptions, publishTcpListenAddress } from "@kb-labs/shared-http";
import { runService, type ServiceContext } from "@kb-labs/shared-daemon";
import { createWorkflowWorker } from "./worker.js";
import { JobBroker } from "./job-broker.js";
import { CronScheduler } from "./cron-scheduler.js";
import { CronDiscovery } from "./cron-discovery.js";
import { WorkflowFileWatcher } from "./file-watcher.js";
import { createServer } from "./server.js";
import { requireProjectContext } from "@kb-labs/core-runtime";
import { createProjectRegistry, PROJECT_RUNTIME_REGISTRATION_ENV } from "@kb-labs/core-project-registry";
import { createProjectWorkflowAdmission } from "./project-workflow-admission.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createWorkflowActiveWorkProvider } from "./active-work.js";
import { importLegacyWorkflowHistory } from "./legacy-history-importer.js";
import { inspectLegacyProjectStorageOrigin } from "./legacy-storage-origin.js";
import { shutdownWorkflowComponents } from "./shutdown-components.js";
import { WorkflowAdmission } from "./workflow-admission.js";
import { createWorkflowDaemonRbacDeps, syncWorkflowRbacPluginCatalog } from "./rbac-deps.js";
import { isWorkflowSecuredMode } from "./api/auth-guard.js";

/**
 * Bootstrap workflow daemon.
 * Initializes platform, engine, worker, and HTTP server.
 */
export async function bootstrap(_cwd: string = process.cwd()): Promise<void> {
  await runService({
    appId: "workflow-daemon",
    projectScope: "required",
    projectId: process.env["KB_PROJECT_ID"],
    startDir: _cwd,
    // serviceId in the transport map / devservices is 'workflow' (≠ appId).
    serviceId: "workflow",
    defaultPort: 7778,
    portEnvVar: "WORKFLOW_PORT",
    defaultHost: "127.0.0.1",
    hostEnvVar: "WORKFLOW_HOST",
    platform: {
      assemblyHook: makeAssemblyHook(),
    },
    setup,
  });
}

/**
 * Workflow daemon service body. Importable and side-effect-free: it only
 * starts work when called with a resolved {@link ServiceContext} (by
 * `runService` here, or by `runHost` in a project runtime).
 */
export async function setup({
  platform,
  runtime,
  port,
  host,
  projectRoot,
  projectId: contextProjectId,
  platformRoot,
  activeWork,
  logger: serviceLogger,
  publishListenAddress,
}: ServiceContext): Promise<() => Promise<void>> {
  const projectId = requireWorkflowProjectId(contextProjectId);
  // KB_PROJECT_ROOT is injected by kb-dev when invoked from a project dir with separate platform.
  const workspaceRoot = requireProjectContext(process.env["KB_PROJECT_ROOT"] ?? projectRoot);
  const projectAdmission = await createProjectWorkflowAdmission(
    createProjectRegistry(), projectId, workspaceRoot, process.env[PROJECT_RUNTIME_REGISTRATION_ENV],
  );

  const startupRequestId = `workflow-startup-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const startupTraceId = randomUUID();
  const startupSpanId = randomUUID();
  const bootstrapLogger = serviceLogger
    .forComponent("workflow-bootstrap")
    .forOperation("workflow.bootstrap", {
      requestId: startupRequestId,
      traceId: startupTraceId,
      spanId: startupSpanId,
    })
    .with({ invocationId: startupSpanId, executionId: startupSpanId });

  if (!platform.isConfigured("workspace")) {
    bootstrapLogger.warn("Workspace adapter is not configured", {
      impact: "Workflows using balanced or strict isolation will fail.",
      remediation:
        "Configure platform.adapters.workspace or use relaxed isolation.",
    });
  }

  if (
    !platform.isConfigured("environment") &&
    platform.isConfigured("workspace")
  ) {
    bootstrapLogger.warn("Environment adapter is not configured", {
      impact: "Workflows using strict isolation will fail.",
      remediation: "Configure platform.adapters.environment.",
    });
  }

  const debugMode = process.env["WORKFLOW_DEBUG"] === "true";
  bootstrapLogger.info("Workflow daemon starting", {
    projectRoot: workspaceRoot,
    debugMode,
  });

  if (debugMode) {
    bootstrapLogger.warn(
      "[WORKFLOW_DEBUG=true] Verbose debug logging is ON — step inputs, outputs, and expr contexts will be logged. " +
        "Disable in production (unset WORKFLOW_DEBUG or set to false).",
    );
  }

  const legacyStorageOrigin = await inspectLegacyProjectStorageOrigin(runtime, projectId);
  const trustedLegacyStorageRoot = legacyStorageOrigin.storageRoot;
  if (trustedLegacyStorageRoot) {
    const migration = await importLegacyWorkflowHistory(trustedLegacyStorageRoot, projectId);
    if (migration.status === 'retryable-failure' || migration.status === 'blocked' || migration.status === 'conflict' ||
        migration.skipped > 0 || migration.conflicts > 0) {
      bootstrapLogger.warn('Legacy workflow history import did not fully migrate every record', {
        status: migration.status,
        imported: migration.imported,
        alreadyPresent: migration.alreadyPresent,
        alreadyDecided: migration.alreadyDecided,
        skipped: migration.skipped,
        conflicts: migration.conflicts,
        ...(migration.reason ? { reason: migration.reason } : {}),
      });
      if (migration.status === 'retryable-failure' || migration.status === 'blocked') {
        throw new Error('Workflow legacy history migration could not complete safely; refusing to start.');
      }
    } else if (migration.status === 'imported' && migration.imported > 0) {
      bootstrapLogger.info('Imported legacy workflow history into project-scoped storage', {
        imported: migration.imported,
        alreadyPresent: migration.alreadyPresent,
        alreadyDecided: migration.alreadyDecided,
      });
    }
  } else {
    bootstrapLogger.info('Skipping legacy workflow history import because its storage origin was not proven', {
      reason: legacyStorageOrigin.refusalReason,
    });
  }

  const createWorkflowLogger = (
    service: string,
    operation: string,
    bindings?: Record<string, unknown>,
  ) =>
    serviceLogger
      .forComponent(`workflow-${service}`)
      .forOperation(operation)
      .with(bindings ?? {});

  bootstrapLogger.info("Loading plugin registry snapshot");
  const cliApi = runtime.catalog;
  const plugins = await cliApi.listPlugins();
  bootstrapLogger.info("Plugin registry snapshot loaded", {
    pluginsFound: plugins.length,
    pluginIds: plugins.map((p) => `${p.id}@${p.version}`),
  });

  const isSecuredMode = isWorkflowSecuredMode();
  if (isSecuredMode && !platform.documentDatabase) {
    throw new Error(
      "Workflow daemon cannot start in secured mode without platform.documentDatabase.",
    );
  }

  bootstrapLogger.info("Creating WorkflowEngine");
  const secretProvider = createDefaultSecretProvider();
  const activityService = await createConfiguredActivityService(platform.documentDatabase, platform.config);
  const activityProducers = new WorkflowAdmission();
  const leaseRenewals = new WorkflowAdmission();
  const workflowLogRetention = (
    runtime.effectiveConfig as {
      platform?: {
        adapterOptions?: {
          logPersistence?: { retention?: LogRetentionPolicy };
        };
      };
    }
  )?.platform?.adapterOptions?.logPersistence?.retention;
  const engine = new WorkflowEngine({
    activityService,
    // Standalone local installations have a single trusted namespace.
    ...(isWorkflowSecuredMode() ? {} : { activityTenantId: "local" }),
    cache: platform.cache,
    storage: platform.storage,
    documentDatabase: platform.documentDatabase,
    ...(workflowLogRetention ? { logRetention: workflowLogRetention } : {}),
    events: platform.eventBus,
    logger: createWorkflowLogger("engine", "workflow.engine"),
    analytics: platform.analytics,
    secretProvider,
    snapshotManager: platform.snapshotManager,
    workspaceRoot,
    projectId,
    projectAdmission,
  });
  await engine.recoverActivityApprovals();
  const activityDelivery = setInterval(() => {
    if (!activityProducers.isOpen) { return; }
    activityProducers.run(async () => {
      await engine.deliverActivityControls();
      await engine.deliverActivityApprovals();
    }).catch(error => {
      bootstrapLogger.warn("Workflow Activity delivery failed", { err: error instanceof Error ? error.message : String(error) });
    });
  }, 5000);
  activityDelivery.unref();
  const unregisterActiveWork = activeWork.register(
    "workflow",
    createWorkflowActiveWorkProvider(engine.getStateStore(), projectAdmission.registrationId),
  );

  bootstrapLogger.info(
    "Cleaning up stale runs from previous daemon process",
  );
  await engine.cleanupStaleRuns();

  // Keep this instance's daemon liveness lease fresh for as long as the
  // process stays up — cleanupStaleRuns (on any future daemon launch
  // against this same store, including a stray/duplicate one) uses a
  // still-fresh lease under a different instanceId as its sole signal
  // that it must not touch this daemon's runs.
  let leaseFailureReported = false;
  let renewalRunning = false;
  let reconciliationRunning = false;
  const leaseHeartbeat = setInterval(() => {
    if (!leaseRenewals.isOpen || renewalRunning) { return; }
    renewalRunning = true;
    leaseRenewals.run(() => engine.renewDaemonLease()).then(() => {
      if (!leaseRenewals.isOpen || reconciliationRunning) { return; }
      reconciliationRunning = true;
      void leaseRenewals.run(() => engine.reconcileAbandonedRuns()).catch((error) => {
        bootstrapLogger.warn("Workflow recovery will be retried", {
          err: error instanceof Error ? error.message : String(error),
        });
      }).finally(() => { reconciliationRunning = false; });
    }).catch((error) => {
      bootstrapLogger.warn("Failed to renew daemon liveness lease", {
        err: error instanceof Error ? error.message : String(error),
      });
      if (error instanceof WorkflowRuntimeLeaseLostError && !leaseFailureReported) {
        leaseFailureReported = true;
        process.kill(process.pid, "SIGTERM");
      }
    }).finally(() => { renewalRunning = false; });
  }, DAEMON_LEASE_HEARTBEAT_INTERVAL_MS);
  leaseHeartbeat.unref?.();

  bootstrapLogger.info("Resuming interrupted jobs");
  await engine.resumeInterruptedJobs();

  bootstrapLogger.info("Reconciling persisted child workflow invocations");
  const reconciledChildren = await engine.reconcileChildInvocations();
  if (reconciledChildren > 0) {
    bootstrapLogger.info("Reconciled child workflow invocations", { count: reconciledChildren });
  }

  bootstrapLogger.info("Creating JobBroker");
  const jobBroker = new JobBroker(
    engine,
    createWorkflowLogger("job-broker", "workflow.job-broker"),
    platform,
  );

  bootstrapLogger.info("Creating CronScheduler");
  const cronScheduler = new CronScheduler({
    jobBroker,
    workflowEngine: engine,
    logger: createWorkflowLogger(
      "cron-scheduler",
      "workflow.cron-scheduler",
    ),
    timezone: process.env.WORKFLOW_CRON_TIMEZONE,
  });

  bootstrapLogger.info("Creating WorkflowService");
  const workflowService = new WorkflowService({
    cliApi,
    platform,
    workspaceRoot,
  });

  bootstrapLogger.info("Discovering cron jobs");
  const cronDiscovery = new CronDiscovery({
    cliApi,
    scheduler: cronScheduler,
    logger: createWorkflowLogger(
      "cron-discovery",
      "workflow.cron-discovery",
    ),
    workspaceRoot,
    workflowService,
  });
  const discovered = await cronDiscovery.discoverAll();
  bootstrapLogger.info("Cron job discovery complete", discovered);

  workflowService
    .listAll()
    .catch((err: unknown) =>
      bootstrapLogger.warn("Manifest scanner warmup failed", { err }),
    );

  bootstrapLogger.info("Starting WorkflowFileWatcher");
  const fileWatcher = new WorkflowFileWatcher({
    watchDirs: [
      join(workspaceRoot, ".kb", "workflows"),
      join(workspaceRoot, ".kb", "crons"),
    ],
    workflowService,
    cronDiscovery,
    cronScheduler,
    logger: createWorkflowLogger("file-watcher", "workflow.file-watcher"),
  });

  bootstrapLogger.info("Creating HTTP server");
  const rbacDeps = (isSecuredMode || Boolean(process.env.GATEWAY_INTERNAL_SECRET)) && platform.documentDatabase
    ? createWorkflowDaemonRbacDeps(platform.documentDatabase, platform.eventBus, {
        localMode: !isSecuredMode,
      })
    : undefined;
  if (rbacDeps) {
    await syncWorkflowRbacPluginCatalog(rbacDeps, cliApi).catch((err: unknown) => {
      bootstrapLogger.warn("Failed to sync RBAC plugin catalog on workflow startup", {
        err: err instanceof Error ? err.message : String(err),
      });
    });
  }

  const waitEventDatabase = platform.documentDatabase ?? rbacDeps?.docs;
  const waitEventStore = waitEventDatabase ? new WaitEventStore(waitEventDatabase) : undefined;
  const gatewayUrl =
    process.env.KB_GATEWAY_URL?.trim() ||
    (process.env.GATEWAY_PORT?.trim()
      ? `http://127.0.0.1:${process.env.GATEWAY_PORT.trim()}`
      : undefined);
  const fetchPreArrivalEvents = gatewayUrl
    ? async (query: {
        tenantId: string;
        projectId: string;
        eventType: string;
        correlationKey: string;
        sinceMs?: number;
        limit?: number;
      }): Promise<WaitEventCandidate[]> => {
        const secret = process.env.GATEWAY_INTERNAL_SECRET;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          ...(secret ? { "x-internal-secret": secret } : {}),
        };
        try {
          const response = await fetch(
            `${gatewayUrl.replace(/\/+$/, "")}/api/v1/internal/events/query`,
            {
              method: "POST",
              headers,
              body: JSON.stringify(query),
            },
          );
          if (!response.ok) {
            bootstrapLogger.warn("[wait-event] Pre-arrival event query returned non-OK status", {
              status: response.status,
              eventType: query.eventType,
              projectId: query.projectId,
            });
            return [];
          }
          const json = (await response.json()) as { events?: WaitEventCandidate[] };
          return Array.isArray(json.events) ? json.events : [];
        } catch (error) {
          bootstrapLogger.warn("[wait-event] Pre-arrival event query failed; falling back to parking", {
            err: error instanceof Error ? error.message : String(error),
            eventType: query.eventType,
            projectId: query.projectId,
          });
          return [];
        }
      }
    : undefined;

  const admission = new WorkflowAdmission();
  const server = await createServer({
    projectId,
    workspaceRoot,
    ...(platform.documentDatabase ? { documentDatabase: platform.documentDatabase } : {}),
    engine,
    jobBroker,
    workflowService,
    cronScheduler,
    cronDiscovery,
    logger: createWorkflowLogger("api", "workflow.api"),
    admission,
    ...(rbacDeps ? { rbac: rbacDeps } : {}),
    ...(waitEventStore ? { waitEventStore } : {}),
  });

  await server.listen(getListenOptions(port, host));
  await publishTcpListenAddress(server.server.address(), host, publishListenAddress, "Workflow daemon");
  bootstrapLogger.info("HTTP API listening", { port });

  bootstrapLogger.info("Creating WorkflowWorker");
  const worker = await createWorkflowWorker({
    engine,
    secretProvider,
    workflowService,
    cliApi,
    logger: createWorkflowLogger("worker", "workflow.worker"),
    analytics: platform.analytics,
    platform,
    workspaceRoot,
    platformRoot,
    projectRoot,
    projectId,
    concurrency: parseInt(process.env.WORKFLOW_CONCURRENCY ?? "5", 10),
    debugMode,
    ...(rbacDeps ? { rbac: rbacDeps } : {}),
    ...(waitEventStore ? { waitEventStore } : {}),
    ...(fetchPreArrivalEvents ? { fetchPreArrivalEvents } : {}),
  });

  bootstrapLogger.info("Starting WorkflowWorker");
  worker.start().catch((error) => {
    bootstrapLogger.error(
      "Worker crashed - shutting down daemon",
      error instanceof Error ? error : undefined,
    );
    process.kill(process.pid, "SIGTERM");
  });

  bootstrapLogger.info("Starting CronScheduler");
  await cronScheduler.start();

  bootstrapLogger.info("Workflow daemon started successfully", { port });

  return async () => {
    bootstrapLogger.warn("Stopping workflow daemon components");
    await shutdownWorkflowComponents({
      closeAdmission: async () => {
        admission.close();
        activityProducers.close();
        clearInterval(activityDelivery);
      },
      stopCron: async () => {
        fileWatcher.close();
        await cronScheduler.stop();
      },
      stopWorker: () => worker.stop(),
      drainHttp: async () => { await Promise.all([admission.drain(), activityProducers.drain()]); },
      drainWorker: () => worker.waitForDrain(),
      disposeEngine: () => engine.dispose(),
      closeServer: () => server.close(),
      releaseLiveness: async () => {
        leaseRenewals.close();
        clearInterval(leaseHeartbeat);
        await leaseRenewals.drain();
        unregisterActiveWork();
      },
      onTimeout: () => bootstrapLogger.error("Workflow shutdown deadline exceeded; waiting for active work"),
    });
    // Platform shutdown is owned by runService after this callback returns.
  };
}
