/**
 * @module @kb-labs/workflow-daemon/server
 * HTTP API server for workflow daemon management
 */

import {
  HttpObservabilityCollector,
  createDaemonServer,
  createServiceReadyResponse,
  metricLine,
} from '@kb-labs/shared-http';
import type { FastifyInstance } from 'fastify';
import { verifyActivityReferenceRequest } from '@kb-labs/shared-daemon';
import { createUxSuccessResult } from '@kb-labs/core-platform/ux-result';
import { resolveWorkflowActivityReference } from './activity-references.js';
import {
  WaitEventStore,
  type WorkflowEngine,
  type WorkflowService,
} from '@kb-labs/workflow-engine';
import type { IDocumentDatabase, ILogger } from '@kb-labs/core-platform';
import type { ObservabilityCheck, ServiceHealthStatus, ServiceOperationSample } from '@kb-labs/core-contracts';
import type { WorkflowHealthResponse } from '@kb-labs/workflow-contracts';
import type { JobBroker } from './job-broker.js';
import type { CronScheduler } from './cron-scheduler.js';
import type { CronDiscovery } from './cron-discovery.js';
import { WorkflowHostService, type WorkflowEngineMetrics } from './host/workflow-host-service.js';
import { registerJobsAPI } from './api/jobs-api.js';
import { registerCronAPI } from './api/cron-api.js';
import { registerWorkflowsAPI } from './api/workflows-api.js';
import { registerApprovalsAPI } from './api/approvals-api.js';
import { registerAuthoringAPI } from './api/authoring-api.js';
import { registerPinDataAPI } from './api/pin-data-api.js';
import { registerAiProposalsAPI } from './api/ai-proposals-api.js';
import { registerAutomationsAPI } from './api/automations-api.js';
import { registerStatsAPI } from './api/stats-api.js';
import type { WorkflowDaemonRbacDeps } from './rbac-deps.js';
import type { WorkflowAdmission } from './workflow-admission.js';
import { settleWaitEventStep } from './worker.js';

export interface CreateServerOptions {
  projectId?: string;
  workspaceRoot?: string;
  documentDatabase?: IDocumentDatabase;
  engine: WorkflowEngine;
  jobBroker: JobBroker;
  workflowService?: WorkflowService;
  cronScheduler?: CronScheduler;
  cronDiscovery?: CronDiscovery;
  logger: ILogger;
  isStopping?: () => boolean;
  admission?: WorkflowAdmission;
  rbac?: WorkflowDaemonRbacDeps;
  waitEventStore?: WaitEventStore;
  waitEventSweepIntervalMs?: number;
}

/**
 * Create Fastify HTTP server for workflow daemon.
 * Provides endpoints for job management and monitoring.
 */
export async function createServer(options: CreateServerOptions): Promise<FastifyInstance> {
  const { engine, jobBroker, workflowService, cronScheduler, cronDiscovery, logger } = options;
  const hostService = new WorkflowHostService({
    engine,
    jobBroker,
    workflowService,
    cronScheduler,
    cronDiscovery,
    logger,
  });

  const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(',') ?? [
    'http://localhost:3000',
    'http://localhost:5173',
  ];

  const observability = new HttpObservabilityCollector({
    serviceId: 'workflow',
    serviceType: 'workflow-daemon',
    version: '1.0.0',
    logsSource: 'workflow',
    dependencies: [
      { serviceId: 'state-daemon', required: false, description: 'Workflow run and job state storage' },
    ],
  });

  return createDaemonServer({
    serviceId: 'workflow',
    logger,
    observability,
    bodyLimit: 1048576,
    onRequest: async (_request, reply) => {
      if (options.isStopping?.() || options.admission?.isOpen === false) {
        await reply.code(503).send({ ok: false, error: 'Workflow daemon is stopping' });
      }
    },
    skipStandardRoutes: true,
    openapi: {
      title: 'KB Labs Workflow Daemon',
      description: 'Background job execution and workflow orchestration API',
    },
    cors: {
      origin: (origin: string | undefined, callback: (err: Error | null, allow: boolean) => void) => {
        if (!origin) {
          callback(null, true);
          return;
        }
        if (allowedOrigins.includes(origin)) { callback(null, true); } else { callback(null, false); }
      },
    },

    registerRoutes: async (server) => {
      const admission = options.admission;
      if (admission) {
        server.addHook('onRoute', (route) => {
          const methods = Array.isArray(route.method) ? route.method : [route.method];
          if (!methods.some((method) => !['GET', 'HEAD', 'OPTIONS'].includes(method))) { return; }
          const handler = route.handler;
          route.handler = function (request, reply) {
            // A request can pass onRequest before shutdown and enter its
            // handler afterwards. Check again immediately before side effects.
            if (!admission.isOpen) {
              return reply.code(503).send({ ok: false, error: 'Workflow daemon is stopping' });
            }
            return admission.run(async () => handler.call(this, request, reply));
          };
        });
      }

      server.post('/api/v1/activity/references/resolve', async (request, reply) => {
        const verified = verifyActivityReferenceRequest(request.headers, request.body, options.projectId, 'workflows:read');
        if (!verified || !['workflow-run', 'workflow-step', 'workflow-cron'].includes(verified.reference.entityRef?.kind ?? '')) {
          return reply.code(403).send({ ok: false });
        }
        const result = await resolveWorkflowActivityReference(verified.reference, verified.context, async id => engine.getRun(id), id => cronScheduler?.getJob(id));
        return createUxSuccessResult(result);
      });

      // Business routes
      registerJobsAPI({ server, hostService, logger, observability, projectId: options.projectId });
      registerCronAPI({ server, hostService, logger, observability, projectId: options.projectId });

      if (workflowService) {
        registerWorkflowsAPI({
          server,
          hostService,
          engine,
          workflowService,
          logger,
          observability,
          projectId: options.projectId,
        });
      }

      registerApprovalsAPI({
        server,
        hostService,
        engine,
        logger,
        observability,
        projectId: options.projectId,
        rbac: options.rbac,
      });
      const resolvedWorkspaceRoot =
        options.workspaceRoot ?? process.env.KB_PROJECT_ROOT ?? process.cwd();
      const resolvedDocumentDatabase = options.documentDatabase ?? options.rbac?.docs;

      registerAuthoringAPI({
        server,
        workspaceRoot: resolvedWorkspaceRoot,
        logger,
        observability,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(workflowService ? { workflowService } : {}),
        ...(resolvedDocumentDatabase ? { documentDatabase: resolvedDocumentDatabase } : {}),
      });
      registerPinDataAPI({
        server,
        workspaceRoot: resolvedWorkspaceRoot,
        logger,
        observability,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(resolvedDocumentDatabase ? { documentDatabase: resolvedDocumentDatabase } : {}),
      });
      registerAiProposalsAPI({
        server,
        workspaceRoot: resolvedWorkspaceRoot,
        logger,
        observability,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(resolvedDocumentDatabase ? { documentDatabase: resolvedDocumentDatabase } : {}),
      });
      registerStatsAPI({ server, hostService, cronScheduler, logger, projectId: options.projectId });
      const waitEventStore =
        options.waitEventStore ??
        (options.rbac?.docs ? new WaitEventStore(options.rbac.docs) : undefined);

      registerAutomationsAPI({
        server,
        ...(options.projectId ? { projectId: options.projectId } : {}),
        ...(options.rbac ? { rbac: options.rbac } : {}),
        engine,
        ...(workflowService ? { workflowService } : {}),
        ...(waitEventStore ? { waitEventStore } : {}),
        onWaitMatched: async (item) => {
          const settled = await settleWaitEventStep({
            engine,
            runId: item.runId,
            stepId: item.stepId,
            waitId: item.waitId,
            output: item.output,
          });
          if (settled && waitEventStore) {
            await waitEventStore.confirmSettled(item.waitId, item.revision);
          }
        },
      });

      const sweepIntervalMs = options.waitEventSweepIntervalMs ?? 5_000;
      if (waitEventStore && sweepIntervalMs > 0) {
        const reclaimAndSettleStuckWaits = async () => {
          if (options.isStopping?.() || options.admission?.isOpen === false) {
            return;
          }
          const reclaimed = await waitEventStore.reclaimStuckSettling();
          for (const item of reclaimed) {
            if (options.isStopping?.() || options.admission?.isOpen === false) {
              return;
            }
            const settled = await settleWaitEventStep({
              engine,
              runId: item.runId,
              stepId: item.stepId,
              waitId: item.waitId,
              output: item.output,
              ...(item.kind === 'timed_out' ? { onTimeout: item.onTimeout } : {}),
            });
            if (settled) {
              await waitEventStore.confirmSettled(item.waitId, item.revision);
            }
          }
        };

        void reclaimAndSettleStuckWaits().catch((error: unknown) => {
          logger.warn('[wait-event] Startup stuck-settling reclaim failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        });

        const waitSweepTimer = setInterval(() => {
          if (options.isStopping?.() || options.admission?.isOpen === false) {
            return;
          }
          void reclaimAndSettleStuckWaits()
            .then(async () => {
              if (options.isStopping?.() || options.admission?.isOpen === false) {
                return;
              }
              const timedOut = await waitEventStore.sweepTimeouts();
              for (const item of timedOut) {
                const settled = await settleWaitEventStep({
                  engine,
                  runId: item.runId,
                  stepId: item.stepId,
                  waitId: item.waitId,
                  output: item.output,
                  onTimeout: item.onTimeout,
                });
                if (settled) {
                  await waitEventStore.confirmSettled(item.waitId, item.revision);
                }
              }
            })
            .catch((error: unknown) => {
              logger.warn('[wait-event] Timeout sweep failed', {
                error: error instanceof Error ? error.message : String(error),
              });
            });
        }, sweepIntervalMs);
        waitSweepTimer.unref?.();
        server.addHook('onClose', async () => {
          clearInterval(waitSweepTimer);
        });
      }

      // Custom observability routes (workflow-specific data from hostService)
      server.get('/health', async () => {
        const metrics = await hostService.getMetrics();
        const checks = buildWorkflowChecks({ workflowService, cronScheduler, metrics });
        const health: WorkflowHealthResponse = {
          status: checks.some((entry) => entry.status === 'error') ? 'degraded' : 'ok',
          service: 'workflow',
          ts: Date.now(),
        };
        return health;
      });

      server.get('/ready', async () => {
        const metrics = await hostService.getMetrics();
        const checks = buildWorkflowReadinessChecks({ workflowService, cronScheduler, metrics });
        const hasErrors = checks.some((entry) => entry.status === 'error');
        const hasWarnings = checks.some((entry) => entry.status === 'warn');
        return createServiceReadyResponse({
          ready: !hasErrors,
          status: hasErrors ? 'initializing' : hasWarnings ? 'degraded' : 'ready',
          reason: hasErrors ? 'workflow_checks_failed' : 'ready',
          components: {
            workflowEngine: { ready: true },
            workflowCatalog: { ready: Boolean(workflowService) },
            cronScheduler: { ready: Boolean(cronScheduler) },
          },
        });
      });

      server.get('/metrics', async (_request, reply) => {
        const metrics = await hostService.getMetrics();
        const healthStatus = resolveWorkflowHealthStatus(metrics);
        reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
        return observability.renderPrometheusMetrics(
          healthStatus,
          buildWorkflowMetricLines(metrics),
        );
      });

      server.get('/observability/describe', async () => observability.buildDescribe());

      server.get('/observability/health', async () => {
        const metrics = await hostService.getMetrics();
        const checks = buildWorkflowChecks({ workflowService, cronScheduler, metrics });
        return observability.buildHealth({
          status: resolveWorkflowHealthStatus(metrics),
          checks,
          topOperations: buildWorkflowTopOperations(metrics, observability.getTopOperations(3)),
          meta: {
            workflowServiceEnabled: Boolean(workflowService),
            cronSchedulerEnabled: Boolean(cronScheduler),
            cronDiscoveryEnabled: Boolean(cronDiscovery),
            runs: metrics.runs,
            jobs: metrics.jobs,
          },
        });
      });
    },
  });
}

type WorkflowMetrics = WorkflowEngineMetrics;

function resolveWorkflowHealthStatus(metrics: WorkflowMetrics): ServiceHealthStatus {
  void metrics;
  return 'healthy';
}

function buildWorkflowChecks(input: {
  workflowService?: WorkflowService;
  cronScheduler?: CronScheduler;
  metrics: WorkflowMetrics;
}): ObservabilityCheck[] {
  return [
    ...buildWorkflowReadinessChecks(input),
    {
      id: 'workflow-failures',
      status: input.metrics.runs.failed > 0 || input.metrics.jobs.failed > 0 ? 'warn' : 'ok',
      message:
        input.metrics.runs.failed > 0 || input.metrics.jobs.failed > 0
          ? `${input.metrics.runs.failed} failed runs, ${input.metrics.jobs.failed} failed jobs retained in history`
          : 'No failed workflow runs or jobs in retained history',
    },
  ];
}

function buildWorkflowReadinessChecks(input: {
  workflowService?: WorkflowService;
  cronScheduler?: CronScheduler;
  metrics: WorkflowMetrics;
}): ObservabilityCheck[] {
  return [
    {
      id: 'workflow-engine',
      status: 'ok',
      message: `${input.metrics.runs.total} runs tracked`,
    },
    {
      id: 'workflow-catalog',
      status: input.workflowService ? 'ok' : 'warn',
      message: input.workflowService ? 'Workflow service available' : 'Workflow service not configured',
    },
    {
      id: 'cron-scheduler',
      status: input.cronScheduler ? 'ok' : 'warn',
      message: input.cronScheduler ? 'Cron scheduler available' : 'Cron scheduler not configured',
    },
  ];
}

function buildWorkflowTopOperations(
  metrics: WorkflowMetrics,
  httpOperations: ServiceOperationSample[],
): ServiceOperationSample[] {
  return [
    ...httpOperations,
    { operation: 'workflow.runs', count: metrics.runs.total, errorCount: metrics.runs.failed + metrics.runs.cancelled + metrics.runs.dlq },
    { operation: 'workflow.jobs', count: metrics.jobs.total, errorCount: metrics.jobs.failed },
  ].slice(0, 5);
}

function buildWorkflowMetricLines(metrics: WorkflowMetrics): string[] {
  return [
    '# HELP workflow_runs_total Total workflow runs grouped by status',
    '# TYPE workflow_runs_total gauge',
    metricLine('workflow_runs_total', metrics.runs.total, { status: 'total' }),
    metricLine('workflow_runs_total', metrics.runs.queued, { status: 'queued' }),
    metricLine('workflow_runs_total', metrics.runs.running, { status: 'running' }),
    metricLine('workflow_runs_total', metrics.runs.success, { status: 'success' }),
    metricLine('workflow_runs_total', metrics.runs.failed, { status: 'failed' }),
    metricLine('workflow_runs_total', metrics.runs.cancelled, { status: 'cancelled' }),
    metricLine('workflow_runs_total', metrics.runs.dlq, { status: 'dlq' }),
    '# HELP workflow_jobs_total Total workflow jobs grouped by status',
    '# TYPE workflow_jobs_total gauge',
    metricLine('workflow_jobs_total', metrics.jobs.total, { status: 'total' }),
    metricLine('workflow_jobs_total', metrics.jobs.queued, { status: 'queued' }),
    metricLine('workflow_jobs_total', metrics.jobs.running, { status: 'running' }),
    metricLine('workflow_jobs_total', metrics.jobs.success, { status: 'success' }),
    metricLine('workflow_jobs_total', metrics.jobs.failed, { status: 'failed' }),
    metricLine('service_operation_total', metrics.runs.total, { operation: 'workflow.runs', status: 'ok' }),
    metricLine('service_operation_total', metrics.runs.failed + metrics.runs.cancelled + metrics.runs.dlq, { operation: 'workflow.runs', status: 'error' }),
    metricLine('service_operation_total', metrics.jobs.total, { operation: 'workflow.jobs', status: 'ok' }),
    metricLine('service_operation_total', metrics.jobs.failed, { operation: 'workflow.jobs', status: 'error' }),
  ];
}
