/**
 * @module @kb-labs/workflow-daemon/worker
 * WorkflowWorker implementation - processes jobs from WorkflowEngine.
 *
 * The worker orchestrates job/step execution but delegates all code execution
 * to the execution plane (backend.execute). It knows nothing about containers,
 * environments, or workspace provisioning — that's the platform's responsibility.
 */

import { continuesAfterFailure } from "./step-failure.js";
import { WorkflowJobClaims } from "./workflow-job-claims.js";
import type { JobQueueEntry, WorkflowEngine } from "@kb-labs/workflow-engine";
import type { WorkflowService } from "@kb-labs/workflow-engine";
import {
  WaitEventStore,
  createMissingSecretError,
  redactSecretsDeep,
  type WaitEventCandidate,
  type WaitEventOutput,
} from "@kb-labs/workflow-engine";
import type { SecretProvider } from "@kb-labs/workflow-engine";
import type { IEntityRegistry, PluginCallerDescriptor } from '@kb-labs/plugin-contracts';
import {
  permissionSetAllows,
  pluginAccessPermissionId,
  type AuthenticatedPrincipal,
  type InitiatingPrincipalRef,
} from '@kb-labs/core-contracts';
import type { WorkflowDaemonRbacDeps } from './rbac-deps.js';
import { isWorkflowSecuredMode } from './api/auth-guard.js';
import { isRetryableWorkflowAdmissionError } from './project-workflow-admission.js';
import { logDiagnosticEvent } from "@kb-labs/core-platform";
import { assertTransition, isTerminal } from "@kb-labs/workflow-constants";
import {
  WaitEventStepInputSchema,
  getJobSecretNames,
  getStepSecretNames,
  requireWorkflowId,
} from "@kb-labs/workflow-contracts";
import type {
  ExecutionTarget,
  IDocumentDatabase,
  ILogger,
  IAnalytics,
  IWorkspaceProvider,
} from "@kb-labs/core-platform";
import type {
  ExpressionContext,
  StepSpec,
  WorkflowRun,
  JobRun,
  StepRun,
} from "@kb-labs/workflow-contracts";
import type { ExecutionBackend } from "@kb-labs/plugin-execution";
import { createContextLogger, registerProcessSensitiveValues } from "@kb-labs/core-platform";
import path from 'node:path';
import {
  buildShellSafeCommand,
  interpolateObject,
  interpolateString,
  evaluateExpression,
  resolveExpression,
  coerceToString,
} from "@kb-labs/workflow-contracts";
import type { GateInput } from "@kb-labs/workflow-steps";
import { GateHandler, type GateDecision } from "@kb-labs/workflow-steps";
import {
  projectStepEnvironment,
  SandboxRunner,
  summarizeWorkflowInput,
  createFileSystemArtifactClient,
  type StepExecutionResult,
} from "@kb-labs/workflow-runtime";
import { writeWorkspacePatchArtifact } from './workspace-patch-artifact.js';
import { workspaceSourceRefMismatch } from './workspace-source-ref.js';

const LIVE_LOG_PUBLICATION_DRAIN_TIMEOUT_MS = 2_000;
const MAX_QUEUED_LIVE_LOG_PUBLICATIONS = 256;

const BLOCKED_WORKFLOW_STEP_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "NODE_REPL_EXTERNAL_MODULE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "IFS",
  "CDPATH",
  "GIT_SSH_COMMAND",
  "GIT_SSH",
  "GIT_ASKPASS",
  "GIT_EXEC_PATH",
  "GIT_EXTERNAL_DIFF",
  "LESSOPEN",
  "LESSCLOSE",
]);

const PLATFORM_MASTER_SECRET_ENV_PATTERN =
  /^(GATEWAY_INTERNAL_SECRET|KB_INTERNAL_SECRET|GATEWAY_JWT_SECRET|KB_AUTH_SECRET|KB_STATE_DAEMON_SECRET|KB_HOST_CONTROL_TOKEN|KB_REGISTRY_SIGNING_KEY|KB_PLATFORM_SOCKET_TOKEN|SOPS_AGE_KEY.*|.*_INTERNAL_SECRET)$/i;

export function filterUnsafeWorkflowStepEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!env) {
    return undefined;
  }
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      BLOCKED_WORKFLOW_STEP_ENV_KEYS.has(key.toUpperCase()) ||
      PLATFORM_MASTER_SECRET_ENV_PATTERN.test(key)
    ) {
      continue;
    }
    filtered[key] = value;
  }
  return filtered;
}

interface StepSpecRaw {
  name: string;
  run?: string;
  uses?: string;
  summary?: string;
  with?: Record<string, unknown>;
  [key: string]: unknown;
}

interface Platform {
  readonly executionBackend: ExecutionBackend;
  readonly hasExecutionBackend: boolean;
  readonly documentDatabase?: IDocumentDatabase;
  getAdapter<T = unknown>(name: string): T | undefined;
}

export interface CreateWorkflowWorkerOptions {
  engine: WorkflowEngine;
  secretProvider: SecretProvider;
  /** Resolves workspace child workflows for `uses: workflow:workspace:<id>`. */
  workflowService?: WorkflowService;
  cliApi: IEntityRegistry;
  logger: ILogger;
  platform: Platform;
  workspaceRoot: string;
  platformRoot?: string;
  projectRoot?: string;
  projectId: string;
  concurrency?: number;
  /** Minimum idle poll delay (ms) for the shared queue dispatcher. Default: 1000 */
  idlePollMinMs?: number;
  /** Maximum idle poll delay (ms) for the shared queue dispatcher backoff. Default: 10000 */
  idlePollMaxMs?: number;
  /** Default timeout for step execution (ms). Default: 120000 (2 minutes) */
  defaultTimeout?: number;
  /** Platform analytics adapter (OPTIONAL) */
  analytics?: IAnalytics;
  /**
   * Enable verbose debug logging (inputs, expr context, interpolation details).
   * Defaults to WORKFLOW_DEBUG env var. Pass true to force-enable.
   */
  debugMode?: boolean;
  /** Optional ADR-0063 RBAC stores & PolicyPDP for step authority continuity (`S-402.7`, `S-403.7`). */
  rbac?: Partial<WorkflowDaemonRbacDeps> & Pick<WorkflowDaemonRbacDeps, 'pdp' | 'users'>;
  /** Optional durable `WaitEventStore` for `builtin:wait-event` steps (`P0-5`). */
  waitEventStore?: WaitEventStore;
  /** Optional pre-arrival event inbox query for `builtin:wait-event` lookback (`P0-5`). */
  fetchPreArrivalEvents?: (query: {
    tenantId: string;
    projectId: string;
    eventType: string;
    correlationKey: string;
    sinceMs?: number;
    limit?: number;
  }) => Promise<WaitEventCandidate[]>;
}

export interface WaitEventSettlementInput {
  readonly engine: WorkflowEngine;
  readonly runId: string;
  readonly stepId: string;
  readonly output: WaitEventOutput;
  readonly onTimeout?: 'fail' | 'continue';
  readonly waitId?: string;
}

/**
 * Atomically settle a parked `builtin:wait-event` step (either matched event or timeout)
 * and re-enqueue its job (or cascade downstream cancellation, finalize run, and release
 * concurrency when `onTimeout === 'fail'`, `V3-07`).
 *
 * Idempotent on crash recovery (`P0-5-D`): if the step is already out of `waiting_child`
 * with a matching `metadata.waitId` and in terminal `success` or `failed` status, ensure
 * downstream continuation / completion / concurrency release has happened and return `true`
 * so the caller can confirm the wait record.
 */
export async function settleWaitEventStep(input: WaitEventSettlementInput): Promise<boolean> {
  const { engine, runId, stepId, output, onTimeout = 'fail', waitId } = input;
  const shouldFail = output.timedOut && onTimeout === 'fail';
  const timeoutMessage = 'Wait-event step timed out awaiting event';
  let jobToEnqueue: JobRun | undefined;
  let failedJobInfo: { id: string; jobName: string; message: string } | undefined;
  let alreadySettled:
    | {
        job: JobRun;
        stepStatus: 'success' | 'failed';
        runStatus: WorkflowRun['status'];
        errorMessage?: string;
      }
    | undefined;

  const updated = await engine.getStateStore().updateRunIfRetrying(runId, (run) => {
    const job = run.jobs.find((candidate) => candidate.steps.some((step) => step.id === stepId));
    const step = job?.steps.find((candidate) => candidate.id === stepId);
    if (!job || !step) {
      return false;
    }

    const storedWaitId = step.metadata?.['waitId'];
    const waitIdMatches = waitId !== undefined && storedWaitId === waitId;

    if (job.status !== 'waiting_child' || step.status !== 'waiting_child') {
      if (waitIdMatches && (step.status === 'success' || step.status === 'failed')) {
        alreadySettled = {
          job: { ...job },
          stepStatus: step.status,
          runStatus: run.status,
          ...(step.error?.message ? { errorMessage: step.error.message } : {}),
        };
      }
      return false;
    }

    if (isTerminal(run.status, 'run')) {
      return false;
    }
    if (waitId !== undefined && typeof storedWaitId === 'string' && storedWaitId !== waitId) {
      return false;
    }

    const now = new Date().toISOString();
    assertTransition('step', step.status, shouldFail ? 'failed' : 'success');
    step.status = shouldFail ? 'failed' : 'success';
    step.outputs = { ...output };
    step.finishedAt = now;
    step.eventSequence = run.eventSequence;
    if (shouldFail) {
      step.error = { code: 'WAIT_EVENT_TIMEOUT', message: timeoutMessage };
      assertTransition('job', job.status, 'failed');
      job.status = 'failed';
      job.error = { code: 'WAIT_EVENT_TIMEOUT', message: timeoutMessage };
      job.finishedAt = now;
      job.attempt += 1;
      job.eventSequence = run.eventSequence;
      failedJobInfo = { id: job.id, jobName: job.jobName, message: timeoutMessage };
      return true;
    }
    assertTransition('job', job.status, 'queued');
    job.status = 'queued';
    job.finishedAt = undefined;
    job.eventSequence = run.eventSequence;
    jobToEnqueue = job;
    return true;
  });

  if (!updated) {
    if (!alreadySettled) {
      return false;
    }
    if (alreadySettled.stepStatus === 'failed') {
      try {
        if (alreadySettled.job.status === 'failed') {
          await engine.reconcileFailedJobOutcome(
            runId,
            alreadySettled.job.id,
            alreadySettled.job.jobName,
            alreadySettled.errorMessage ?? timeoutMessage,
          );
        }
        await engine.ensureConcurrencyReleased(runId);
        return true;
      } catch {
        return false;
      }
    }
    if (alreadySettled.job.status === 'queued') {
      try {
        const leaseOk = await engine.ensureConcurrencyLease(runId);
        if (leaseOk === false) {
          return false;
        }
        await engine.getScheduler().enqueueJob(
          runId,
          alreadySettled.job,
          alreadySettled.job.priority ?? 'normal',
        );
      } catch {
        return false;
      }
    } else if (alreadySettled.job.status === 'success' && !isTerminal(alreadySettled.runStatus, 'run')) {
      try {
        await engine.reconcileCompletedJobOutcome(runId, alreadySettled.job.id);
        await engine.ensureConcurrencyReleased(runId);
      } catch {
        return false;
      }
    } else if (isTerminal(alreadySettled.runStatus, 'run')) {
      try {
        await engine.ensureConcurrencyReleased(runId);
      } catch {
        return false;
      }
    }
    return true;
  }

  if (jobToEnqueue) {
    try {
      const leaseOk = await engine.ensureConcurrencyLease(runId);
      if (leaseOk === false) {
        return false;
      }
      await engine.getScheduler().enqueueJob(runId, jobToEnqueue, jobToEnqueue.priority ?? 'normal');
    } catch {
      return false;
    }
  }
  if (failedJobInfo) {
    try {
      await engine.reconcileFailedJobOutcome(
        runId,
        failedJobInfo.id,
        failedJobInfo.jobName,
        failedJobInfo.message,
      );
    } catch {
      return false;
    }
  }
  return true;
}

export function buildWorkflowStepEnvironment(input: {
  platformRoot?: string;
  projectRoot?: string;
  projectId?: string;
  workspaceRoot: string;
  runEnv?: Record<string, string>;
}): Record<string, string> {
  return {
    ...input.runEnv,
    ...(input.platformRoot ? { KB_PLATFORM_ROOT: input.platformRoot } : {}),
    ...(input.projectRoot ? { KB_PROJECT_ROOT: input.projectRoot } : {}),
    ...(input.projectId ? { KB_PROJECT_ID: input.projectId } : {}),
    KB_WORKSPACE_ROOT: input.workspaceRoot,
  };
}

export interface WorkflowWorker {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Wait until all work accepted before stop has actually settled. */
  waitForDrain(): Promise<void>;
}

/**
 * Create a workflow worker that processes jobs from the queue.
 * Uses SandboxRunner with ExecutionBackend for plugin execution.
 *
 * The worker is a pure orchestrator:
 * - Picks jobs from queue, iterates steps sequentially
 * - Delegates execution to backend.execute() (execution plane)
 * - Handles results, marks status, manages retry/failure
 *
 * All provisioning (workspace, environment, cleanup) is handled by the
 * execution plane transparently — the worker doesn't know or care.
 */
export async function createWorkflowWorker(
  options: CreateWorkflowWorkerOptions,
): Promise<WorkflowWorker> {
  const {
    engine,
    workflowService,
    cliApi,
    logger,
    platform,
    workspaceRoot,
    platformRoot = process.env["KB_PLATFORM_ROOT"],
    projectRoot = process.env["KB_PROJECT_ROOT"] ?? workspaceRoot,
    projectId,
    concurrency = 5,
    idlePollMinMs = 1000,
    idlePollMaxMs = 10_000,
    defaultTimeout,
    analytics,
    debugMode = process.env["WORKFLOW_DEBUG"] === "true",
    rbac,
  } = options;
  const waitEventStore =
    options.waitEventStore ??
    (platform.documentDatabase ? new WaitEventStore(platform.documentDatabase) : undefined);
  const workerLogger = createContextLogger(logger, {
    applicationId: "workflow-daemon",
    serviceId: "workflow",
    instanceId: `${process.pid}`,
    layer: "service",
  }).forComponent("workflow-worker").with({ projectId });

  // Report retained worktrees so users can recover changes after restart.
  const wsProvider = platform.getAdapter<IWorkspaceProvider>("workspace");
  if (typeof wsProvider?.startupCleanup === "function") {
    try {
      const preserved = await wsProvider.startupCleanup(projectRoot);
      for (const workspace of preserved) {
        workerLogger.warn("Preserved workflow worktree for recovery", {
          workspaceId: workspace.workspaceId,
          status: workspace.status,
          path: workspace.path,
          reason: workspace.reason,
        });
      }
    } catch (error: unknown) {
      workerLogger.warn("Workflow worktree startup cleanup failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  let isRunning = false;
  let stopRequested = false;
  let dequeueController = new AbortController();
  let stopping: Promise<void> | undefined;
  let drain: Promise<PromiseSettledResult<unknown>[]> | undefined;

  // Track running jobs for graceful shutdown
  const runningJobs = new Map<string, Promise<void>>();
  // Includes pending dequeues and setup before a job enters runningJobs.
  const processingJobs = new Set<Promise<boolean>>();
  // Active dispatched job executions capped at `concurrency`.
  const activeExecutions = new Set<Promise<boolean>>();
  type WakeResult = { kind: "timeout" } | { kind: "work" } | { kind: "abort" };
  let wakeWaiter:
    | {
        deadlineAt: number;
        wakeNow: () => void;
        shortenTo: (deadlineAt: number) => void;
      }
    | undefined;
  const pendingWorkDeadlines = new Set<number>();
  let unsubscribeWorkAvailable: (() => void) | undefined;

  const recordWorkDeadline = (deadlineAt: number): void => {
    if (pendingWorkDeadlines.size > 64) {
      const now = Date.now();
      for (const value of pendingWorkDeadlines) {
        if (value <= now) {
          pendingWorkDeadlines.delete(value);
        }
      }
    }
    pendingWorkDeadlines.add(deadlineAt);
  };

  const popEarliestPendingDeadline = (now: number): number | undefined => {
    let minValue = Infinity;
    for (const value of pendingWorkDeadlines) {
      if (value < minValue) {
        minValue = value;
      }
    }
    if (minValue === Infinity) {
      return undefined;
    }
    if (minValue <= now) {
      for (const value of pendingWorkDeadlines) {
        if (value <= now) {
          pendingWorkDeadlines.delete(value);
        }
      }
    }
    return minValue;
  };

  const wakeDispatcher = (delayMs?: number): void => {
    const normalized = delayMs !== undefined && Number.isFinite(delayMs) ? Math.max(0, delayMs) : 0;
    const deadlineAt = Date.now() + normalized;
    if (wakeWaiter) {
      if (normalized <= 0) {
        wakeWaiter.wakeNow();
        return;
      }
      if (deadlineAt < wakeWaiter.deadlineAt) {
        wakeWaiter.shortenTo(deadlineAt);
        return;
      }
      // Current waiter expires sooner than this future work deadline; preserve
      // the future deadline so subsequent idle backoff does not overshoot it.
      recordWorkDeadline(deadlineAt);
      return;
    }
    recordWorkDeadline(deadlineAt);
  };

  // Hold a dequeued entry until an earlier execution releases the same job.
  // Resume and gate restart can enqueue while the previous worker is unwinding.
  const claimedJobs = new WorkflowJobClaims();

  // ExecutionBackend from platform — unified across all hosts (CLI, REST API, workflow)
  // In container mode this is a RoutingBackend; in standard mode — in-process/worker-pool.
  const executionBackend = platform.executionBackend;
  const secretProvider = options.secretProvider;

  // Create SandboxRunner with ExecutionBackend
  const runner = new SandboxRunner({
    backend: executionBackend,
    cliApi,
    workspaceRoot,
    platformRoot,
    defaultTimeout,
  });

  const isCredentialStillActive = async (ref: InitiatingPrincipalRef): Promise<boolean> => {
    if (!rbac) {
      return !isWorkflowSecuredMode();
    }
    const isSecuredMode = isWorkflowSecuredMode();
    if (ref.principalKind === 'pat') {
      if (!rbac.apiTokens) {
        return false;
      }
      const token = await rbac.apiTokens.findActiveById(
        ref.credentialId,
        ref.tenantId,
        undefined,
        isSecuredMode ? 'secured' : 'local',
      );
      if (!token) {
        return false;
      }
      const owner = await rbac.users.getById(ref.initiatorUserId ?? token.userId);
      return Boolean(owner && owner.status === 'active' && owner.tenantId === ref.tenantId);
    }
    if (ref.principalKind === 'proxy-session') {
      const userId = ref.initiatorUserId ?? ref.principalId;
      const user = await rbac.users.getById(userId);
      if (!user || user.status !== 'active' || user.tenantId !== ref.tenantId) {
        return false;
      }
      const authorityValidUntil =
        'authorityValidUntil' in ref && typeof ref.authorityValidUntil === 'number'
          ? ref.authorityValidUntil
          : undefined;
      return (
        authorityValidUntil !== undefined &&
        Number.isFinite(authorityValidUntil) &&
        Date.now() < authorityValidUntil
      );
    }
    if (ref.principalKind === 'human') {
      const userId = ref.initiatorUserId ?? ref.principalId;
      const user = await rbac.users.getById(userId);
      if (!user || user.status !== 'active' || user.tenantId !== ref.tenantId) {
        return false;
      }
      if (ref.credentialId.startsWith('proxy:') || ref.credentialId.startsWith('user:')) {
        const authorityValidUntil =
          'authorityValidUntil' in ref && typeof ref.authorityValidUntil === 'number'
            ? ref.authorityValidUntil
            : undefined;
        return (
          authorityValidUntil !== undefined &&
          Number.isFinite(authorityValidUntil) &&
          Date.now() < authorityValidUntil
        );
      }
      if (!rbac.sessions) {
        return false;
      }
      return rbac.sessions.hasActiveFamily(ref.credentialId, userId);
    }
    if (ref.principalKind === 'local') {
      return !isSecuredMode;
    }
    return false;
  };

  const SHELL_META_RE = /[;&|`$<>()\r\n]/;
  const isCommandAllowedByShellGrant = (
    command: string,
    allowList: readonly string[],
  ): boolean => {
    const trimmed = command.trim();
    if (!trimmed || SHELL_META_RE.test(trimmed)) {
      return false;
    }
    for (const rawPattern of allowList) {
      const pattern = rawPattern.trim();
      if (!pattern || pattern === '*') {
        continue;
      }
      if (trimmed === pattern) {
        return true;
      }
      if (trimmed.startsWith(`${pattern} `)) {
        return true;
      }
    }
    return false;
  };

  const evaluateRunStepAuthority = async (params: {
    currentRun: WorkflowRun;
    spec?: StepSpec;
    effectiveTenantId?: string;
  }): Promise<
    | {
        readonly allow: true;
        readonly caller?: PluginCallerDescriptor;
        readonly effectivePermissions?: readonly string[];
        readonly sandboxRequired?: boolean;
      }
    | { readonly allow: false; readonly code: string; readonly message: string }
  > => {
    const isSecured = isWorkflowSecuredMode();
    const runMeta = (params.currentRun.metadata ?? {}) as Record<string, unknown>;
    const rawExecutionAuthority = runMeta.executionAuthority as
      | (
          | { readonly kind: 'interactive'; readonly principal: InitiatingPrincipalRef }
          | {
              readonly kind: 'automation';
              readonly grantId: string;
              readonly automationId: string;
              readonly trigger: 'cron' | 'webhook' | 'event';
            }
        )
      | undefined;
    const initiatingRef =
      rawExecutionAuthority?.kind === 'interactive'
        ? rawExecutionAuthority.principal
        : (runMeta.initiatingPrincipal as InitiatingPrincipalRef | undefined);
    const stepTarget =
      params.spec && typeof runner.inspectStepRbacTarget === 'function'
        ? runner.inspectStepRbacTarget(params.spec)
        : { kind: 'unresolved' as const };
    const isShellStep =
      params.spec?.uses === 'builtin:shell' ||
      (typeof params.spec?.run === 'string' && !params.spec?.uses) ||
      (stepTarget.kind === 'builtin' && stepTarget.builtinId === 'builtin:shell');
    const parentExecutionAuthority = Array.isArray(runMeta.parentExecutionAuthority)
      ? (runMeta.parentExecutionAuthority as string[])
      : undefined;

    const verifyAutomationShellGrant = async (input: {
      grantId?: string;
      automationId: string;
      triggerKind: 'cron' | 'webhook' | 'event';
      tenantId: string;
    }): Promise<
      | { readonly allow: true; readonly sandboxRequired: true }
      | { readonly allow: false; readonly code: string; readonly message: string }
    > => {
      if (!rbac?.automationGrants) {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          message: `Automation "${input.automationId}" shell step denied: AutomationGrantsStore is unavailable on project "${projectId}".`,
        };
      }
      const liveGrant = input.grantId
        ? await rbac.automationGrants.getGrant(input.tenantId, input.grantId)
        : await rbac.automationGrants.findByAutomation(
            input.tenantId,
            projectId,
            input.automationId,
            input.triggerKind,
          );
      if (
        !liveGrant ||
        liveGrant.projectId !== projectId ||
        liveGrant.automationId !== input.automationId ||
        liveGrant.trigger !== input.triggerKind
      ) {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          message: `Automation "${input.automationId}" shell step denied: live AutomationGrant is missing or revoked on project "${projectId}".`,
        };
      }
      const withBlock = (params.spec?.with ?? {}) as Record<string, unknown>;
      const rawCommand = withBlock.command ?? withBlock.run ?? withBlock.script ?? params.spec?.run;
      const command = typeof rawCommand === 'string' ? rawCommand : '';
      if (
        !liveGrant.shell ||
        liveGrant.shell.runtime !== 'sandbox' ||
        liveGrant.shell.allow.length === 0 ||
        !isCommandAllowedByShellGrant(command, liveGrant.shell.allow)
      ) {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          message: `Automation "${input.automationId}" shell step denied: command is not permitted by an explicit sandbox AutomationGrant.shell.allow.`,
        };
      }
      return { allow: true, sandboxRequired: true };
    };

    // Enforce autonomous `builtin:shell` deny-by-default BEFORE local-mode or missing-RBAC early return (`P0-3`, `S-440.4`).
    const earlyTriggerType = params.currentRun.trigger?.type;
    const isNonInteractiveTrigger =
      earlyTriggerType === 'schedule' ||
      earlyTriggerType === 'webhook' ||
      earlyTriggerType === 'event' ||
      runMeta.scheduledBy === 'cron' ||
      typeof runMeta.cronId === 'string' ||
      typeof runMeta.cronJobId === 'string';
    const hasInteractiveInitiator =
      initiatingRef?.principalKind === 'human' || initiatingRef?.principalKind === 'pat';
    const isAutonomousRun =
      rawExecutionAuthority?.kind === 'automation' ||
      (isNonInteractiveTrigger && !hasInteractiveInitiator);

    let precheckedSandboxRequired = false;
    if (isAutonomousRun && isShellStep) {
      const tenantId = params.effectiveTenantId ?? rbac?.defaultTenantId ?? 'default';
      const triggerKind: 'cron' | 'webhook' | 'event' =
        rawExecutionAuthority?.kind === 'automation'
          ? rawExecutionAuthority.trigger
          : earlyTriggerType === 'webhook'
            ? 'webhook'
            : earlyTriggerType === 'event'
              ? 'event'
              : 'cron';
      const automationId = String(
        (rawExecutionAuthority?.kind === 'automation'
          ? rawExecutionAuthority.automationId
          : (runMeta.automationId ??
            runMeta.cronId ??
            runMeta.cronJobId ??
            runMeta.workflowId ??
            params.currentRun.name)) ?? 'unknown',
      );
      const grantId =
        rawExecutionAuthority?.kind === 'automation' ? rawExecutionAuthority.grantId : undefined;
      const shellCheck = await verifyAutomationShellGrant({
        ...(grantId ? { grantId } : {}),
        automationId,
        triggerKind,
        tenantId,
      });
      if (!shellCheck.allow) {
        return shellCheck;
      }
      precheckedSandboxRequired = true;
    }

    if (!rbac) {
      if (isSecured) {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          message: 'Workflow step denied: RBAC store (documentDatabase) is unavailable in secured mode.',
        };
      }
      if (initiatingRef?.principalKind === 'pat') {
        return {
          allow: false,
          code: 'KB_AUTH_FORBIDDEN',
          message: 'Workflow step denied: RBAC store (documentDatabase) is unavailable to verify PAT authority.',
        };
      }
      return precheckedSandboxRequired
        ? { allow: true, sandboxRequired: true }
        : { allow: true };
    }
    if (!isSecured && initiatingRef?.principalKind !== 'pat') {
      return precheckedSandboxRequired
        ? { allow: true, sandboxRequired: true }
        : { allow: true };
    }

    // 1. Check persisted `executionAuthority` FIRST (ADR-0071), then legacy `initiatingPrincipal` (`S-403.7`)
    if (initiatingRef) {
      const decision = await rbac.pdp.evaluateWorkflowStepAuthority(initiatingRef, {
        projectId,
        ...(stepTarget.kind === 'plugin'
          ? {
              pluginId: stepTarget.pluginId,
              requiredPermissions: stepTarget.requiredPermissions,
            }
          : {}),
        ...(parentExecutionAuthority ? { parentExecutionAuthority } : {}),
        isCredentialActive: isCredentialStillActive,
      });
      if (!decision.allow) {
        return {
          allow: false,
          code: decision.code ?? 'KB_AUTH_FORBIDDEN',
          message: `Workflow step blocked by authority continuity check (${decision.reason}).`,
        };
      }
      const caller: PluginCallerDescriptor = {
        authenticated: true,
        principalType: initiatingRef.principalKind === 'pat' ? 'pat' : 'user',
        principalId: initiatingRef.principalId,
        ...(initiatingRef.initiatorUserId ? { userId: initiatingRef.initiatorUserId } : {}),
        tenantId: initiatingRef.tenantId,
        projectId,
        permissions: decision.effectivePermissions,
        policyRevision: decision.policyRevision,
      };
      return {
        allow: true,
        caller,
        effectivePermissions: decision.effectivePermissions,
      };
    }

    // 2. Non-interactive `executionAuthority: { kind: 'automation' }` or legacy `schedule`/`cron`/`webhook`/`event` run
    // governed by `AutomationGrant` (`S-402.7`, `S-403.7`, `S-440.3`, `S-440.4`).
    // `_system` NEVER grants `'*'`!
    const triggerType = params.currentRun.trigger?.type;
    const isAutomationTrigger =
      rawExecutionAuthority?.kind === 'automation' ||
      triggerType === 'schedule' ||
      triggerType === 'webhook' ||
      triggerType === 'event' ||
      runMeta.scheduledBy === 'cron' ||
      typeof runMeta.cronId === 'string' ||
      typeof runMeta.cronJobId === 'string';

    if (isAutomationTrigger) {
      const triggerKind: 'cron' | 'webhook' | 'event' =
        rawExecutionAuthority?.kind === 'automation'
          ? rawExecutionAuthority.trigger
          : triggerType === 'webhook'
            ? 'webhook'
            : triggerType === 'event'
              ? 'event'
              : 'cron';
      const rawAutomationId =
        rawExecutionAuthority?.kind === 'automation'
          ? rawExecutionAuthority.automationId
          : (runMeta.automationId ??
            runMeta.cronId ??
            runMeta.cronJobId ??
            runMeta.workflowId ??
            params.currentRun.name);
      const automationId = String(rawAutomationId ?? 'unknown');
      const grantId =
        rawExecutionAuthority?.kind === 'automation' ? rawExecutionAuthority.grantId : undefined;
      const tenantId = params.effectiveTenantId ?? rbac.defaultTenantId ?? 'default';

      const automationPrincipal: AuthenticatedPrincipal = {
        kind: 'automation',
        ...(grantId ? { grantId } : {}),
        automationId,
        tenantId,
        projectId,
        trigger: triggerKind,
        assurance: 'none',
      };
      const scoped = await rbac.pdp.enumerateScopedPermissions(automationPrincipal, { projectId });
      let effective = scoped.permissions;
      if (parentExecutionAuthority) {
        const parentSet = new Set(parentExecutionAuthority);
        effective = effective.filter((p) => parentSet.has(p));
      }

      let sandboxRequired = precheckedSandboxRequired;
      if (isShellStep && !precheckedSandboxRequired) {
        const shellCheck = await verifyAutomationShellGrant({
          ...(grantId ? { grantId } : {}),
          automationId,
          triggerKind,
          tenantId,
        });
        if (!shellCheck.allow) {
          return shellCheck;
        }
        sandboxRequired = true;
      }

      if (stepTarget.kind === 'plugin') {
        const accessPerm = pluginAccessPermissionId(stepTarget.pluginId);
        if (!permissionSetAllows(effective, accessPerm)) {
          return {
            allow: false,
            code: 'KB_AUTH_FORBIDDEN',
            message: `Automation "${automationId}" lacks AutomationGrant permission "${accessPerm}" on project "${projectId}".`,
          };
        }
        for (const reqPerm of stepTarget.requiredPermissions) {
          if (!permissionSetAllows(effective, reqPerm)) {
            return {
              allow: false,
              code: 'KB_AUTH_FORBIDDEN',
              message: `Automation "${automationId}" lacks AutomationGrant permission "${reqPerm}" on project "${projectId}".`,
            };
          }
        }
      }

      const caller: PluginCallerDescriptor = {
        authenticated: true,
        principalType: 'automation',
        principalId: `automation:${projectId}:${automationId}`,
        tenantId,
        projectId,
        permissions: effective,
        policyRevision: scoped.policyRevision,
      };
      return {
        allow: true,
        caller,
        effectivePermissions: effective,
        ...(sandboxRequired ? { sandboxRequired: true } : {}),
      };
    }

    // 3. Unverified provenance (e.g. `_system` without AutomationGrant or InitiatingPrincipalRef)
    if (stepTarget.kind === 'plugin' || isShellStep) {
      return {
        allow: false,
        code: 'KB_AUTH_FORBIDDEN',
        message: isShellStep
          ? 'Workflow shell step denied: missing verified InitiatingPrincipalRef or AutomationGrant.'
          : 'Workflow plugin step denied: missing verified InitiatingPrincipalRef or AutomationGrant.',
      };
    }
    return { allow: true };
  };

  async function invokeChildWorkflow(input: {
    parentRun: WorkflowRun;
    parentJob: JobRun;
    parentStep: StepRun;
    workflowRef: string;
    inputs: Record<string, unknown>;
  }): Promise<void> {
    if (!workflowService) {
      throw new Error('Workflow invocation is unavailable: WorkflowService was not configured');
    }
    if (!input.workflowRef.startsWith('workspace:')) {
      throw new Error(`Unsupported child workflow reference: workflow:${input.workflowRef}`);
    }

    const workflowId = input.workflowRef.slice('workspace:'.length);
    const parentWorkflowId = requireWorkflowId(input.parentRun);
    const ancestors = (input.parentRun.metadata?.workflowAncestors as string[] | undefined) ?? [parentWorkflowId];
    if (ancestors.includes(workflowId)) {
      throw new Error(`Child workflow cycle detected: ${[...ancestors, workflowId].join(' -> ')}`);
    }
    const parentDepth = input.parentRun.metadata?.workflowDepth ?? 0;
    if (parentDepth >= engine.maxWorkflowDepth) {
      throw new Error(`Child workflow depth exceeds maxWorkflowDepth=${engine.maxWorkflowDepth}`);
    }

    const workflow = await workflowService.get(workflowId);
    const spec = workflow?.input as import('@kb-labs/workflow-contracts').WorkflowSpec | undefined;
    if (!workflow || !spec?.jobs) {
      throw new Error(`Child workflow not found or is not executable: ${workflowId}`);
    }

    const childAuthCheck = await evaluateRunStepAuthority({
      currentRun: input.parentRun,
      effectiveTenantId: input.parentRun.activityTenantId ?? input.parentRun.tenantId,
    });
    if (!childAuthCheck.allow) {
      const deniedErr = Object.assign(new Error(childAuthCheck.message), {
        code: childAuthCheck.code,
      });
      await engine.markStepFailed(input.parentRun.id, input.parentJob.id, input.parentStep.id, deniedErr);
      throw deniedErr;
    }

    const parentMeta = (input.parentRun.metadata ?? {}) as Record<string, unknown>;
    const child = await engine.runFromSpec(spec, {
      ...(input.parentRun.activityTenantId ? { activityTenantId: input.parentRun.activityTenantId } : {}),
      ...(input.parentStep.activityId ? { activityParentId: input.parentStep.activityId } : {}),
      trigger: {
        type: 'workflow',
        actor: input.parentRun.trigger.actor,
        payload: input.inputs,
        parentRunId: input.parentRun.id,
        parentJobId: input.parentJob.id,
        parentStepId: input.parentStep.id,
        invokedByWorkflowId: parentWorkflowId,
      },
      inputs: input.inputs,
      env: input.parentRun.env,
      metadata: {
        workflowId,
        parentRunId: input.parentRun.id,
        parentJobId: input.parentJob.id,
        parentStepId: input.parentStep.id,
        workflowDepth: parentDepth + 1,
        rootRunId: (input.parentRun.metadata?.rootRunId as string | undefined) ?? input.parentRun.id,
        workflowAncestors: [...ancestors, workflowId],
        ...(parentMeta.initiatingPrincipal ? { initiatingPrincipal: parentMeta.initiatingPrincipal } : {}),
        ...(parentMeta.executionAuthority ? { executionAuthority: parentMeta.executionAuthority } : {}),
        ...(parentMeta.correlationId ? { correlationId: parentMeta.correlationId } : {}),
        ...(parentMeta.eventId ? { eventId: parentMeta.eventId } : {}),
        ...(parentMeta.deliveryId ? { deliveryId: parentMeta.deliveryId } : {}),
        ...(parentMeta.automationId ? { automationId: parentMeta.automationId } : {}),
        ...(parentMeta.cronId ? { cronId: parentMeta.cronId } : {}),
        ...(parentMeta.cronJobId ? { cronJobId: parentMeta.cronJobId } : {}),
        ...(parentMeta.scheduledBy ? { scheduledBy: parentMeta.scheduledBy } : {}),
        ...(childAuthCheck.effectivePermissions
          ? { parentExecutionAuthority: [...childAuthCheck.effectivePermissions] }
          : {}),
        // A composed quality workflow must inspect and repair the exact change
        // prepared by its parent, not a fresh worktree at main. The owner keeps
        // lifecycle responsibility; children only borrow this binding.
        executionWorkspace: input.parentRun.metadata?.['executionWorkspace'],
        workspaceOwnerRunId:
          (input.parentRun.metadata?.['workspaceOwnerRunId'] as string | undefined)
          ?? input.parentRun.id,
      },
    });

    await engine.markStepWaitingChild(input.parentRun.id, input.parentJob.id, input.parentStep.id, child.id);
    // Covers the race where a very small child completes before its parent
    // transition is persisted. Subsequent terminal events and daemon startup
    // use the same idempotent reconciliation path.
    await engine.reconcileChildInvocation(child.id);
  }

  /**
   * Execute an already-dequeued job entry.
   */
  async function executeEntry(entry: JobQueueEntry): Promise<boolean> {
    const jobKey = `${entry.runId}:${entry.jobId}`;
    return claimedJobs.withClaim(jobKey, async () => {
      // Read after acquiring the claim so a resumed job uses its latest state.
      const run = await engine.getRun(entry.runId);
      if (!run) {
        workerLogger.warn("Dequeued workflow job is missing from this project state", {
          runId: entry.runId, jobId: entry.jobId, projectId, outcome: "dropped",
        });
        return true;
      }
      const job = run.jobs.find(candidate => candidate.id === entry.jobId);
      if (!job) {
        logger.error("Data inconsistency: Job not found in run", undefined, {
          runId: run.id, jobId: entry.jobId,
        });
        return true;
      }
      return processClaimedJob(run, job, jobKey, entry);
    });
  }

  type ClaimedRun = NonNullable<Awaited<ReturnType<typeof engine.getRun>>>;
  async function processClaimedJob(
    run: ClaimedRun,
    job: ClaimedRun["jobs"][number],
    jobKey: string,
    entry: JobQueueEntry,
  ): Promise<boolean> {
    const waitMs = job.queuedAt
      ? Date.now() - new Date(job.queuedAt).getTime()
      : undefined;
    logger.info("Job picked from queue", {
      runId: run.id,
      jobId: job.id,
      jobName: job.jobName,
      queuedAt: job.queuedAt,
      waitMs,
    });

    const jobStartTime = Date.now();
    const declaredJobSecretNames = new Set([
      ...(run.secrets ?? []),
      ...getJobSecretNames(job),
    ]);
    let jobSecrets: Awaited<ReturnType<typeof secretProvider.resolve>>;
    try {
      jobSecrets = await secretProvider.resolve([...declaredJobSecretNames]);
    } catch (error) {
      if (entry.retryAttempt === undefined) { throw error; }
      // The intent remains durable; allow other work to run before retrying preparation.
      await engine.rescheduleJob(entry, 5000);
      workerLogger.warn("Durable retry preparation deferred", {
        runId: entry.runId, jobId: entry.jobId, attempt: entry.retryAttempt,
      });
      return true;
    }
    registerProcessSensitiveValues(Object.values(jobSecrets));
    const effectiveTraceId =
      (run.metadata?.correlationId as string | undefined) ?? run.id;
    const jobLogger = createContextLogger(logger, {
      applicationId: "workflow-daemon",
      serviceId: "workflow",
      instanceId: `${process.pid}`,
      layer: "service",
    })
      .forComponent("workflow-worker")
      .forOperation("workflow.job", {
        requestId: run.id,
        traceId: effectiveTraceId,
      })
      .with({
        "workflow.id": run.id,
        "workflow.run_id": run.id,
        "workflow.job_id": job.id,
        "workflow.job_name": job.jobName,
      });

    jobLogger.info("Processing job", {
      runId: run.id,
      jobId: job.id,
      jobName: job.jobName,
    });

    // A queued job may have been paused before a worker claimed it.
    if (await engine.parkAtActivityBoundary(run.id, job.id)) {
      if (entry.retryAttempt !== undefined) { await engine.rescheduleJob(entry, 1000); }
      return true;
    }
    // Atomically checks the run/job state before starting. Cancellation can
    // terminalize a dequeued job after the earlier read above; in that case
    // discard this stale queue entry and release its in-process claim.
    let started: boolean | void;
    const acceptStartedJob = (claimed: ClaimedRun['jobs'][number]) => { job = claimed };
    try {
      if (entry.continuationSequence !== undefined) {
        started = await engine.markJobStarted(run.id, job.id, undefined, entry.continuationSequence, undefined, acceptStartedJob);
      } else if (entry.retryAttempt !== undefined) {
        started = await engine.markJobStarted(run.id, job.id, entry.retryAttempt, undefined, undefined, acceptStartedJob);
      } else {
        started = await engine.markJobStarted(run.id, job.id, undefined, undefined, entry.queuedSequence ?? -1, acceptStartedJob);
      }
    } catch (error) {
      await engine.rescheduleJob(entry, 1000);
      if (!isRetryableWorkflowAdmissionError(error)) { throw error; }
      return true;
    }
    if (started === false) {
      await engine.parkAtActivityBoundary(run.id, job.id);
      // A rejected durable claim may still be pending in the database. Avoid
      // selecting it in a tight loop while another admission can make progress.
      if (entry.retryAttempt !== undefined) { await engine.rescheduleJob(entry, 1000); }
      return true;
    }

    // Track job processing started
    analytics
      ?.track("workflow.worker.job.started", {
        runId: run.id,
        jobId: job.id,
        jobName: job.jobName,
        stepCount: job.steps.length,
      })
      .catch(() => {});

    // Resolve target hint from workflow spec (explicit override for execution plane)
    type WorkflowExecutionTarget = ExecutionTarget & { sourceRef?: string };
    const runTarget = (run.metadata as Record<string, unknown> | undefined)
      ?.target as WorkflowExecutionTarget | undefined;
    const jobTarget = job.target as WorkflowExecutionTarget | undefined;
    const sourceRef = jobTarget?.sourceRef ?? runTarget?.sourceRef;
    const toPluginExecutionTarget = (value: WorkflowExecutionTarget | undefined) => {
      if (!value) {return undefined;}
      const { sourceRef: _sourceRef, ...executionTarget } = value;
      return _sourceRef && Object.keys(executionTarget).length === 0 ? undefined : executionTarget;
    };
    // Workspace base selection and plugin routing are separate concerns. A
    // sourceRef-only job target must not erase its workflow's namespace target.
    const target = toPluginExecutionTarget(jobTarget) ?? toPluginExecutionTarget(runTarget);

    // ── Workspace provisioning (worktree/container/remote) ──
    // If platform has a workspace provider, create an isolated workspace for this run.
    // All steps will execute in the provisioned workspace instead of the host workspace.
    const wsProvider = platform.getAdapter<IWorkspaceProvider>("workspace");
    // Without a workspace adapter, run steps in the project directory.
    // KB_PROJECT_ROOT is injected by kb-dev; fall back to workspaceRoot (platform dir) only
    // when running outside of kb-dev (e.g. tests or direct node invocation).
    let runWorkspace = wsProvider
      ? workspaceRoot
      : (process.env["KB_PROJECT_ROOT"] ?? workspaceRoot);
    let provisionedWorkspaceId: string | undefined;
    let executionWorkspaceId: string | undefined;
    let sourceRefCommit: string | undefined;
    const workspaceMetadata = run.metadata?.['executionWorkspace'] as
      | { workspaceId?: unknown; rootPath?: unknown; sourceRef?: unknown; sourceRefCommit?: unknown }
      | undefined;
    const inheritedWorkspace = typeof run.metadata?.['workspaceOwnerRunId'] === 'string'
      && run.metadata?.['workspaceOwnerRunId'] !== run.id;

    if (sourceRef !== undefined) {
      const resolveSourceRef = wsProvider?.resolveSourceRef;
      const supportsSourceRef = wsProvider?.getCapabilities?.().supportsSourceRef === true
        && typeof resolveSourceRef === 'function';
      if (!supportsSourceRef || !wsProvider) {
        await engine.markJobFailed(run.id, job.id, Object.assign(
          new Error('The configured workspace provider does not support Git source refs.'),
          { code: 'KB_WORKSPACE_SOURCE_REF_UNSUPPORTED' },
        ));
        return true;
      }
      try {
        sourceRefCommit = await resolveSourceRef.call(wsProvider, sourceRef, projectRoot);
      } catch (error) {
        await engine.markJobFailed(run.id, job.id, error instanceof Error ? error : new Error(String(error)));
        return true;
      }
    }

    if (
      workspaceMetadata
      && typeof workspaceMetadata.rootPath === 'string'
      && typeof workspaceMetadata.workspaceId === 'string'
    ) {
      const refMismatch = workspaceSourceRefMismatch(
        sourceRef,
        workspaceMetadata.sourceRef,
        sourceRefCommit,
        workspaceMetadata.sourceRefCommit,
      );
      if (refMismatch) {
        await engine.markJobFailed(run.id, job.id, refMismatch);
        return true;
      }
      runWorkspace = workspaceMetadata.rootPath;
      executionWorkspaceId = workspaceMetadata.workspaceId;
      // The owner releases once its terminal job completes. A child must never
      // release a borrowed worktree.
      provisionedWorkspaceId = inheritedWorkspace ? undefined : workspaceMetadata.workspaceId;
      jobLogger.info("Workspace binding restored", {
        workspaceId: workspaceMetadata.workspaceId,
        ownerRunId: run.metadata?.['workspaceOwnerRunId'] ?? run.id,
        inherited: inheritedWorkspace,
      });
    } else if (wsProvider) {
      const wsId = `wt_${run.id.slice(0, 8)}`;
      try {
        // Deterministic workspaceId per run — retries reuse the same worktree
        const ws = await wsProvider.materialize({
          workspaceId: wsId,
          projectRoot,
          ownerRunId: run.id,
          platformRoot,
          sourceRef: sourceRefCommit,
          metadata: { runId: run.id, jobId: job.id },
          onProgress: (event) => {
            jobLogger.info(`[workspace] ${event.stage}: ${event.message}`, {
              stage: event.stage,
              progress: event.progress,
            });
          },
        });
        if (ws.rootPath) {
          const rootPath = ws.rootPath;
          runWorkspace = rootPath;
          provisionedWorkspaceId = ws.workspaceId;
          executionWorkspaceId = ws.workspaceId;
          await engine.getStateStore().updateRunIfRetrying(run.id, (draft) => {
            draft.metadata = {
              ...(draft.metadata ?? {}),
              executionWorkspace: {
                workspaceId: ws.workspaceId,
                rootPath,
                ...(sourceRef !== undefined ? { sourceRef } : {}),
                ...(sourceRefCommit !== undefined ? { sourceRefCommit } : {}),
              },
              workspaceOwnerRunId: run.id,
            };
            return true;
          });
          jobLogger.info("Workspace provisioned", {
            workspaceId: ws.workspaceId,
            provider: ws.provider,
            rootPath: ws.rootPath,
          });
        }
      } catch (wsError) {
        const msg =
          wsError instanceof Error ? wsError.message : String(wsError);
        logDiagnosticEvent(jobLogger, {
          domain: "workflow",
          event: "workflow.workspace.provision",
          level: "error",
          reasonCode: inferWorkspaceProvisionReasonCode(msg),
          message: "Workspace provisioning failed",
          outcome: "failed",
          error:
            wsError instanceof Error ? wsError : new Error(String(wsError)),
          serviceId: "workflow",
          stage: "materialize",
          evidence: {
            runId: run.id,
            jobId: job.id,
            workspaceId: wsId,
          },
        });
        const provisionErr = new Error(`Workspace provisioning failed: ${msg}`);
        await engine.markJobFailed(run.id, job.id, provisionErr);
        return true;
      }
    }

    // Create job execution promise for graceful shutdown tracking

    let failedStepId: string | undefined;
    let failedStepFailure:
      | import("@kb-labs/core-contracts").ClassifiedFailure
      | undefined;
    let failedStepRetry:
      | (typeof job.steps)[number]["spec"]["retry"]
      | undefined;

    const jobPromise = (async () => {
      try {
        // Execute job steps using SandboxRunner
        // IMPORTANT: Steps MUST run sequentially because:
        // - Step outputs are inputs for next steps
        // - Steps may have side effects that depend on order
        // - Workflow semantics require sequential execution
        let wasCancelled = false;
        const retryStepIndex = entry.retryAttempt !== undefined && job.retryIntent?.state === 'started' && job.retryIntent.failedStepId
          ? job.steps.findIndex((step) => step.id === job.retryIntent?.failedStepId) : -1;
        for (const step of job.steps) {
          if (retryStepIndex >= 0 && step.index < retryStepIndex) { continue; }
          if (step.status === 'failed' && continuesAfterFailure(step.spec.uses, step.continueOnError)) { continue; }
          if (step.status === "success") {
            continue; // Skip already completed steps
          }
          if (step.status === "waiting_child") {
            // The engine owns durable child reconciliation. A queued duplicate
            // must never create a second child run for the same parent step.
            return;
          }

          // --- Build ExpressionContext from fresh run state ---
          const freshRun = await engine.getRun(run.id);

          if (freshRun?.status === "cancelled") {
            jobLogger.info("[worker] Run cancelled — stopping step execution", {
              runId: run.id,
              jobId: job.id,
            });
            wasCancelled = true;
            break;
          }

          if (await engine.parkAtActivityBoundary(run.id, job.id)) { return; }

          // A job marked terminal by something else (another daemon instance's
          // cleanupStaleRuns, a concurrent markJobFailed) must stop this loop
          // from continuing to execute steps and, critically, from calling
          // markJobCompleted/markJobFailed again at the end — that call would
          // try to overwrite an already-terminal status, which the state
          // machine now rejects, but by then it's better to never attempt it.
          // This is the direct fix for "job marked failed but still executing":
          // previously only run.status was ever re-checked here.
          const freshJob = freshRun?.jobs.find((j) => j.id === job.id);
          if (freshJob && isTerminal(freshJob.status, "job")) {
            jobLogger.warn("[worker] Job already in a terminal state — aborting in-process execution", {
              runId: run.id,
              jobId: job.id,
              status: freshJob.status,
            });
            return;
          }
          if ((await engine.assertJobExecutionLease?.(run.id, job.id)) === false) { return; }

          const exprCtx: ExpressionContext = {
            env: freshRun?.env ?? {},
            trigger: freshRun?.trigger ?? { type: "manual" },
            inputs: freshRun?.inputs ?? {},
            ...(freshRun?.metadata?.context ? { context: freshRun.metadata.context } : {}),
            steps: {},
            jobs: {},
          };

          // Collect outputs ONLY from completed steps in the current job (no flat cross-job bleed).
          // Failed approval steps also expose their outputs so the following gate
          // can read `outputs.action === 'reject'` and route correctly.
          if (freshJob) {
            for (const s of freshJob.steps) {
              if (s.status === "success" && s.spec.id) {
                exprCtx.steps[s.spec.id] = {
                  outputs: (s.outputs ?? {}) as Record<string, unknown>,
                };
              } else if (
                s.status === "failed" &&
                s.spec.uses === "builtin:approval" &&
                s.spec.id &&
                s.outputs
              ) {
                // Rejected approval — gate needs to see action/comment to route
                exprCtx.steps[s.spec.id] = {
                  outputs: s.outputs as Record<string, unknown>,
                };
              }
            }
          }

          // Populate jobs.<jobName>.outputs ONLY from completed `needs` dependency jobs.
          if (freshRun && freshJob?.needs && freshJob.needs.length > 0 && exprCtx.jobs) {
            const allowedNeeds = new Set(freshJob.needs);
            for (const depJob of freshRun.jobs) {
              if (allowedNeeds.has(depJob.jobName) && depJob.status === "success") {
                exprCtx.jobs[depJob.jobName] = {
                  outputs: (depJob.outputs ?? {}) as Record<string, unknown>,
                };
              }
            }
          }

          // --- Evaluate spec.if (skip step if condition is false) ---
          if (step.spec.if) {
            const condition = step.spec.if;
            // Strip ${{ }} wrapper if present
            const rawExpr = condition
              .trim()
              .replace(/^\$\{\{\s*/, "")
              .replace(/\s*\}\}$/, "");
            const shouldRun = evaluateExpression(rawExpr, exprCtx);
            if (!shouldRun) {
              jobLogger.info("[step] Skipped: condition evaluated to false", {
                runId: run.id,
                jobId: job.id,
                stepId: step.id,
                stepName: step.name,
                stepIndex: step.index,
                condition: rawExpr,
                evaluatedContext: {
                  inputKeys: Object.keys(exprCtx.inputs ?? {}),
                  stepKeys: Object.keys(exprCtx.steps),
                  envKeys: Object.keys(exprCtx.env),
                },
              });
              await engine.markStepCompleted(run.id, job.id, step.id, {
                skipped: true,
              });
              continue;
            }
          }

          // --- Interpolate spec.with (data flow between steps) ---
          // For builtin:shell steps: apply shell-safe command building so that user-supplied
          // values (e.g. issue titles containing backticks or $()) are injected as env vars
          // (_WF_* prefix) rather than substituted directly into the script string.
          // Shell expansion of ${VAR} does NOT re-evaluate backticks or $() in the value.
          let interpolatedWith = step.spec.with
            ? interpolateObject(
                step.spec.with as Record<string, unknown>,
                exprCtx,
              )
            : undefined;
          const isBuiltinShellStep = step.spec.uses === "builtin:shell";
          if (isBuiltinShellStep) {
            const rawWith = step.spec.with as Record<string, unknown> | undefined;
            const candidate =
              rawWith?.["command"] ?? rawWith?.["run"] ?? rawWith?.["script"];
            const rawCommand =
              typeof candidate === "string" ? candidate : undefined;
            if (rawCommand !== undefined) {
              const { command: safeCommand, shellEnvVars } =
                buildShellSafeCommand(rawCommand, exprCtx);
              const nextWith: Record<string, unknown> = {
                ...(interpolatedWith ?? {}),
                command: safeCommand,
                env: {
                  ...Object.fromEntries(
                    Object.entries(
                      (interpolatedWith?.["env"] as
                        | Record<string, unknown>
                        | undefined) ?? {},
                    ).map(([k, v]) => [k, coerceToString(v)]),
                  ),
                  ...shellEnvVars,
                },
              };
              delete nextWith["run"];
              delete nextWith["script"];
              interpolatedWith = nextWith;
            } else if (interpolatedWith) {
              const nextWith = { ...interpolatedWith };
              delete nextWith["run"];
              delete nextWith["script"];
              interpolatedWith = nextWith;
            }
          }

          // --- Interpolate spec.env and forward to shell handler ---
          // step.spec.env values may contain ${{ }} expressions. Interpolate them
          // and pass as with.env so builtin:shell receives them in its environment.
          // coerceToString ensures object/array inputs become valid JSON strings
          // rather than "[object Object]" when assigned to env vars.
          const interpolatedEnvRaw = step.spec.env
            ? interpolateObject(
                step.spec.env as Record<string, unknown>,
                exprCtx,
              )
            : undefined;
          const interpolatedEnv: Record<string, string> | undefined =
            interpolatedEnvRaw
              ? filterUnsafeWorkflowStepEnv(
                  Object.fromEntries(
                    Object.entries(interpolatedEnvRaw).map(([k, v]) => [
                      k,
                      coerceToString(v),
                    ]),
                  ),
                )
              : undefined;

          const stepExecutionId = `wf-${run.id}-${job.id}-${step.id}-${Date.now()}`;
          const stepLogger = jobLogger.with({
            operation: "workflow.step",
            stepId: step.id,
            stepName: step.name,
            stepIndex: step.index,
            attempt: job.attempt ?? 1,
            executionId: stepExecutionId,
            spanId: stepExecutionId,
            invocationId: stepExecutionId,
          });
          const declaredStepSecretNames = new Set([
            ...(freshRun?.secrets ?? []),
            ...(freshJob?.secrets ?? []),
            ...getStepSecretNames(step.spec),
          ]);
          const stepSecretNames = [...declaredStepSecretNames];
          const stepSecrets = await secretProvider.resolve(stepSecretNames);
          registerProcessSensitiveValues(Object.values(stepSecrets));
          const unresolvedSecretName = stepSecretNames.find((name) => stepSecrets[name] === undefined);
          if (unresolvedSecretName !== undefined) {
            throw createMissingSecretError(secretProvider, unresolvedSecretName);
          }
          const stepEnvironment = filterUnsafeWorkflowStepEnv(
            projectStepEnvironment(buildWorkflowStepEnvironment({
              platformRoot,
              projectRoot,
              projectId,
              workspaceRoot: runWorkspace,
              runEnv: { ...(freshRun?.env ?? {}), ...(interpolatedEnv ?? {}) },
            })),
          ) ?? {};
          const redactedSecretMarkers = Object.fromEntries(
            stepSecretNames.map((name) => [name, "[REDACTED]"]),
          );
          const executionInputForLogs = redactSecretsDeep({
            ...(interpolatedWith ?? {}),
            env: {
              ...(filterUnsafeWorkflowStepEnv(
                interpolatedWith?.env as Record<string, string> | undefined,
              ) ?? {}),
              ...(filterUnsafeWorkflowStepEnv(stepEnvironment) ?? {}),
              ...redactedSecretMarkers,
            },
          }) as Record<string, unknown>;
          const safeStepLogger = stepLogger;

          // Debug input and expression records use the same secret-aware logger as
          // execution records so declared environment values cannot escape here.
          if (debugMode) {
            safeStepLogger.info("[debug] Expression context for step", {
              runId: run.id,
              jobId: job.id,
              stepId: step.id,
              stepUses: step.spec.uses,
              exprCtx: {
                inputKeys: Object.keys(exprCtx.inputs ?? {}),
                stepKeys: Object.keys(exprCtx.steps),
                envKeys: Object.keys(exprCtx.env),
              },
            });
          }
          if (debugMode && step.spec.with) {
            safeStepLogger.info("[debug] Step input interpolation", {
              runId: run.id,
              jobId: job.id,
              stepId: step.id,
              rawInput: summarizeWorkflowInput(step.spec.with ?? {}, stepSecretNames),
              resolvedInput: summarizeWorkflowInput(executionInputForLogs, stepSecretNames),
            });
          }

          // Persist resolved inputs into step.resolvedInputs — a separate field that
          // does NOT mutate spec.with. This preserves the original ${{ }} templates so
          // gate restartFrom cycles can re-interpolate the step correctly on each pass.
          if (interpolatedWith) {
            const stateStore = engine.getStateStore();
            await stateStore.updateStep(run.id, job.id, step.id, (draft) => {
              draft.resolvedInputs = executionInputForLogs;
            });
          }

          safeStepLogger.info("Executing step", {
            runId: run.id,
            jobId: job.id,
            stepId: step.id,
            uses: step.spec.uses,
            // Keep input shape and env names while omitting ordinary and secret values.
            inputs: summarizeWorkflowInput(executionInputForLogs, stepSecretNames),
          });

          // --- Handle builtin:approval ---
          // Parks the step (and its parent job, atomically — see
          // markStepWaitingApproval) and returns from the worker job, same
          // pattern as nested workflow invocation below. This used to poll
          // in-process instead (a `while` loop sleeping 2s at a time),
          // which held this worker slot for the entire wait — with a
          // bounded pool (`concurrency`, default 5), enough concurrent
          // approvals starved every other job in the daemon, approval or
          // not. Parking releases the slot immediately; `resolveApproval`
          // re-enqueues the job once a human acts on it.
          if (step.spec.uses === "builtin:approval") {
            if (step.status === "failed") {
              // Already rejected (daemon restarted after resolution) — let gate route.
              safeStepLogger.info("Approval already rejected — skipping to gate", {
                runId: run.id,
                stepId: step.id,
              });
              continue;
            }
            if (step.status !== "waiting_approval") {
              await engine.markStepWaitingApproval(run.id, job.id, step.id);
            }
            safeStepLogger.info("[approval] Step parked awaiting human decision — releasing worker slot", {
              runId: run.id,
              jobId: job.id,
              stepId: step.id,
              stepName: step.name,
            });
            return;
          }

          // --- Handle builtin:wait-event (`P0-5`) ---
          if (step.spec.uses === "builtin:wait-event") {
            const parsed = WaitEventStepInputSchema.safeParse(interpolatedWith ?? {});
            if (!parsed.success) {
              const err = Object.assign(
                new Error(`Invalid builtin:wait-event input: ${parsed.error.message}`),
                { code: 'KB_RUNTIME_INPUT_INVALID' },
              );
              await engine.markStepFailed(run.id, job.id, step.id, err);
              failedStepId = step.id;
              throw err;
            }
            if (!waitEventStore) {
              const err = Object.assign(
                new Error('builtin:wait-event requires a configured WaitEventStore / documentDatabase'),
                { code: 'WAIT_EVENT_STORE_UNAVAILABLE' },
              );
              await engine.markStepFailed(run.id, job.id, step.id, err);
              failedStepId = step.id;
              throw err;
            }
            const waitInput = parsed.data;
            const waitTenantId =
              freshRun?.activityTenantId ??
              run.activityTenantId ??
              freshRun?.tenantId ??
              run.tenantId ??
              rbac?.defaultTenantId ??
              (isWorkflowSecuredMode() ? 'default' : 'local');
            // 1. Register strictly in 'waiting' state FIRST (`P0-5-A`).
            const registration = await waitEventStore.registerWait({
              tenantId: waitTenantId,
              projectId,
              runId: run.id,
              stepId: step.id,
              eventType: waitInput.event,
              correlationKey: waitInput.correlationKey,
              ...(waitInput.match !== undefined ? { matchFilter: waitInput.match } : {}),
              timeoutMs: waitInput.timeoutMs,
              ...(waitInput.lookbackMs !== undefined ? { lookbackMs: waitInput.lookbackMs } : {}),
              onTimeout: waitInput.onTimeout,
            });
            // 2. Park job + step in waiting_child with waitId BEFORE checking pre-arrival events.
            const parked = await engine.getStateStore().updateRunIfRetrying(run.id, (draft) => {
              if (isTerminal(draft.status, 'run')) {
                return false;
              }
              const jobDraft = draft.jobs.find((candidate) => candidate.id === job.id);
              const stepDraft = jobDraft?.steps.find((candidate) => candidate.id === step.id);
              if (
                !jobDraft ||
                !stepDraft ||
                isTerminal(jobDraft.status, 'job') ||
                isTerminal(stepDraft.status, 'step')
              ) {
                return false;
              }
              assertTransition('job', jobDraft.status, 'waiting_child');
              jobDraft.status = 'waiting_child';
              jobDraft.eventSequence = draft.eventSequence;
              assertTransition('step', stepDraft.status, 'waiting_child');
              stepDraft.status = 'waiting_child';
              stepDraft.startedAt ??= new Date().toISOString();
              stepDraft.eventSequence = draft.eventSequence;
              stepDraft.metadata = {
                ...(stepDraft.metadata ?? {}),
                waitId: registration.record.id,
                waitReason: 'wait-event',
                waitEventType: waitInput.event,
                waitCorrelationKey: waitInput.correlationKey,
                waitOnTimeout: waitInput.onTimeout,
              };
              return true;
            });
            if (!parked) {
              await waitEventStore.cancelRunWaits(waitTenantId, projectId, run.id);
              return;
            }
            // 3. Query pre-arrival events and flow every match through two-phase deliverEvent -> settle -> confirmSettled.
            if (options.fetchPreArrivalEvents) {
              const nowMs = Date.now();
              const sinceMs =
                waitInput.lookbackMs !== undefined ? nowMs - waitInput.lookbackMs : undefined;
              try {
                const preArrivalEvents = await options.fetchPreArrivalEvents({
                  tenantId: waitTenantId,
                  projectId,
                  eventType: waitInput.event,
                  correlationKey: waitInput.correlationKey,
                  ...(sinceMs !== undefined ? { sinceMs } : {}),
                });
                for (const candidate of preArrivalEvents) {
                  if (
                    sinceMs !== undefined &&
                    candidate.receivedAtMs !== undefined &&
                    candidate.receivedAtMs < sinceMs
                  ) {
                    continue;
                  }
                  const resumedItems = await waitEventStore.deliverEvent(candidate);
                  let settledOwnWait = false;
                  for (const item of resumedItems) {
                    const itemOnTimeout =
                      item.waitId === registration.record.id
                        ? waitInput.onTimeout
                        : (await waitEventStore.getWait(item.waitId))?.onTimeout;
                    const settled = await settleWaitEventStep({
                      engine,
                      runId: item.runId,
                      stepId: item.stepId,
                      output: item.output,
                      waitId: item.waitId,
                      ...(itemOnTimeout !== undefined ? { onTimeout: itemOnTimeout } : {}),
                    });
                    if (settled) {
                      await waitEventStore.confirmSettled(item.waitId, item.revision);
                    }
                    if (item.waitId === registration.record.id) {
                      settledOwnWait = true;
                    }
                  }
                  if (settledOwnWait) {
                    break;
                  }
                }
              } catch (error) {
                safeStepLogger.warn('[wait-event] Pre-arrival event lookup failed; wait remains active', {
                  runId: run.id,
                  jobId: job.id,
                  stepId: step.id,
                  waitId: registration.record.id,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
            // 4. Re-check in case a concurrent delivery or timeout raced with parking the job/step.
            const latestWait = await waitEventStore.getWait(registration.record.id);
            const latestOutcome =
              latestWait?.status === 'settling' ? latestWait.pendingOutcome : latestWait?.status;
            if (latestWait && latestOutcome === 'matched') {
              const settled = await settleWaitEventStep({
                engine,
                runId: run.id,
                stepId: step.id,
                waitId: latestWait.id,
                output: {
                  matched: true,
                  timedOut: false,
                  ...(latestWait.matchedEventId ? { eventId: latestWait.matchedEventId } : {}),
                  eventType: latestWait.eventType,
                  ...(latestWait.matchedPayload ? { payload: latestWait.matchedPayload } : {}),
                  ...(latestWait.settledAt ? { matchedAt: latestWait.settledAt } : {}),
                },
                onTimeout: latestWait.onTimeout,
              });
              if (settled && latestWait.status === 'settling') {
                await waitEventStore.confirmSettled(latestWait.id, latestWait.revision);
              }
            } else if (latestWait && latestOutcome === 'timed_out') {
              const settled = await settleWaitEventStep({
                engine,
                runId: run.id,
                stepId: step.id,
                waitId: latestWait.id,
                output: { matched: false, timedOut: true },
                onTimeout: latestWait.onTimeout,
              });
              if (settled && latestWait.status === 'settling') {
                await waitEventStore.confirmSettled(latestWait.id, latestWait.revision);
              }
            }
            safeStepLogger.info('[wait-event] Step parked awaiting event — releasing worker slot', {
              runId: run.id,
              jobId: job.id,
              stepId: step.id,
              waitId: registration.record.id,
              eventType: waitInput.event,
              correlationKey: waitInput.correlationKey,
            });
            return;
          }

          // --- Handle nested workflow invocation ---
          // This parks the parent step and returns from the worker job. The
          // child monitor re-enqueues the parent only after the child is terminal,
          // avoiding a worker-pool deadlock when many parents invoke children.
          if (step.spec.uses?.startsWith("workflow:")) {
            await invokeChildWorkflow({
              // The run passed into this job predates workspace provisioning.
              // Use the persisted snapshot so nested workflows inherit the
              // owner workspace binding written through the state store.
              parentRun: freshRun ?? run,
              parentJob: job,
              parentStep: step,
              workflowRef: step.spec.uses.slice("workflow:".length),
              inputs: (interpolatedWith ?? {}) as Record<string, unknown>,
            });
            return;
          }

          // --- Handle builtin:gate ---
          if (step.spec.uses === "builtin:gate") {
            if (!(await engine.markStepStarted(run.id, job.id, step.id))) { return; }
            const gateInput = (interpolatedWith ?? {}) as unknown as GateInput;
            // Iteration counter lives in step.metadata so it survives restarts without
            // polluting run.metadata. Runs started before this change lose their counter
            // (reset to 0) — extra iterations are safer than silent skips.
            const currentIteration =
              (step.metadata?.["iterations"] as number) ?? 0;

            // Valid restart targets: steps within this job (same-job restart)
            // OR another job by name (cross-job restart — e.g. quality gate
            // routing back to `agent-execute`). Passing them lets the gate fail
            // honestly on a target that matches neither, instead of silently
            // completing (false green).
            const sameJobStepIds = job.steps.flatMap((s) =>
              [s.id, s.spec.id].filter(
                (v): v is string => typeof v === "string",
              ),
            );
            const jobNames = (freshRun?.jobs ?? run.jobs).map((j) => j.jobName);
            const validRestartTargets = [...sameJobStepIds, ...jobNames];

            const decision = new GateHandler().handle(
              gateInput,
              exprCtx,
              currentIteration,
              validRestartTargets,
            );
            safeStepLogger.info("[gate] Evaluating gate decision", {
              runId: run.id,
              stepId: step.id,
              stepName: step.name,
              expression: gateInput.decision,
              action: decision.action,
              iteration: currentIteration,
            });

            if (decision.action === "continue") {
              await engine.markStepCompleted(
                run.id,
                job.id,
                step.id,
                decision.outputs,
              );
              continue;
            }
            if (decision.action === "fail") {
              safeStepLogger.error(
                "[gate] Gate condition failed, aborting job",
                decision.error,
                {
                  runId: run.id,
                  stepId: step.id,
                  stepName: step.name,
                },
              );
              await engine.markStepFailed(
                run.id,
                job.id,
                step.id,
                decision.error,
                decision.outputs,
              );
              throw decision.error;
            }
            if (decision.action === "skip") {
              await applyGateSkip(engine, run, job, step, decision, stepLogger);
              return;
            }
            // restart
            await applyGateRestart(
              engine,
              run,
              job,
              step,
              decision,
              stepLogger,
            );
            return;
          }

          // --- Regular step execution ---
          // Mark step as started (sets startedAt timestamp)
          const stepStartTime = Date.now();
          if (!(await engine.markStepStarted(run.id, job.id, step.id))) {
            await engine.parkAtActivityBoundary(run.id, job.id);
            return;
          }

          // Build spec with interpolated `with`, `run`, and `summary`.
          // Normalize `run: cmd` → `uses: builtin:shell, with: { command: cmd }`
          // Interpolate the run string so ${{ inputs.* }}, ${{ steps.* }} etc. are resolved.
          // StepSpec (post-zod-transform) may omit `run` after normalization, so work
          // with the StepSpecRaw shape here before re-casting to StepSpec for execution.
          // Note: run: blocks are normalized to uses: builtin:shell by the Zod schema transform
          // at parse time. Shell-safe command building for builtin:shell is applied above
          // via buildShellSafeCommand when computing interpolatedWith.
          let baseSpec: StepSpecRaw = step.spec as StepSpecRaw;
          if (baseSpec.run && !baseSpec.uses) {
            // Legacy path: step.spec was not normalized (should not happen after schema v2+)
            const { run: rawRun, with: existingWith, ...rest } = baseSpec;
            const { command, shellEnvVars } =
              typeof rawRun === "string"
                ? buildShellSafeCommand(rawRun, exprCtx)
                : { command: rawRun, shellEnvVars: {} };
            baseSpec = {
              ...rest,
              uses: "builtin:shell",
              with: {
                ...existingWith,
                command,
                env: {
                  ...((existingWith?.["env"] as
                    | Record<string, string>
                    | undefined) ?? {}),
                  ...shellEnvVars,
                },
              },
            };
          }
          // Interpolate the summary field so ${{ inputs.* }} resolves in step descriptions shown in Studio.
          if (typeof baseSpec.summary === "string") {
            baseSpec.summary = interpolateString(baseSpec.summary, exprCtx);
          }
          // Merge interpolated env into with.env for builtin:shell (ShellInput.env).
          const specWithEnv = interpolatedEnv
            ? {
                ...baseSpec,
                with: {
                  ...(baseSpec.with ?? {}),
                  env: {
                    ...((baseSpec.with?.["env"] as
                      | Record<string, string>
                      | undefined) ?? {}),
                    ...interpolatedEnv,
                  },
                },
              }
            : baseSpec;
          const baseWithForSpec =
            isBuiltinShellStep && specWithEnv.with
              ? (() => {
                  const next = { ...(specWithEnv.with as Record<string, unknown>) };
                  delete next["run"];
                  delete next["script"];
                  return next;
                })()
              : specWithEnv.with;
          const interpolatedSpec = {
            ...specWithEnv,
            with: {
              ...(baseWithForSpec ?? {}),
              ...(interpolatedWith ?? {}),
              // Runtime/workflow env wins over with.env; secret references win over both.
              env: {
                ...(filterUnsafeWorkflowStepEnv(
                  specWithEnv.with?.env as Record<string, string> | undefined,
                ) ?? {}),
                ...(filterUnsafeWorkflowStepEnv(
                  interpolatedWith?.env as Record<string, string> | undefined,
                ) ?? {}),
                ...(filterUnsafeWorkflowStepEnv(stepEnvironment) ?? {}),
                ...stepSecrets,
              },
            },
          };

          // Publish live logs serially and drain within a bound before persisting
          // the step result. The event bus may still impose its own delivery order.
          const liveLogQueue: Array<Parameters<WorkflowEngine['publishLog']>[3]> = [];
          let liveLogDrain: Promise<void> | null = null;
          let acceptLiveLogPublications = true;
          let warnedLiveLogOverflow = false;
          const startLiveLogDrain = (): Promise<void> => {
            if (liveLogDrain) {
              return liveLogDrain;
            }
            const drain = (async () => {
              while (acceptLiveLogPublications && liveLogQueue.length > 0) {
                const entry = liveLogQueue.shift()!;
                try {
                  await engine.publishLog(run.id, job.id, step.id, entry, step.name);
                } catch (error) {
                  safeStepLogger.warn('Failed to publish live workflow log event', {
                    runId: run.id,
                    jobId: job.id,
                    stepId: step.id,
                    error: error instanceof Error ? error.message : String(error),
                  });
                }
              }
            })();
            const trackedDrain = drain.finally(() => {
              if (liveLogDrain === trackedDrain) {
                liveLogDrain = null;
              }
              if (acceptLiveLogPublications && liveLogQueue.length > 0) {
                void startLiveLogDrain();
              }
            });
            liveLogDrain = trackedDrain;
            return trackedDrain;
          };
          const queueLiveLogPublication = (entry: Parameters<WorkflowEngine['publishLog']>[3]) => {
            if (!acceptLiveLogPublications) {
              return;
            }
            const outstanding = liveLogQueue.length + (liveLogDrain ? 1 : 0);
            if (outstanding >= MAX_QUEUED_LIVE_LOG_PUBLICATIONS) {
              if (!warnedLiveLogOverflow) {
                warnedLiveLogOverflow = true;
                safeStepLogger.warn('Live workflow log publication queue is full; dropping further log events', {
                  runId: run.id,
                  jobId: job.id,
                  stepId: step.id,
                  maxQueued: MAX_QUEUED_LIVE_LOG_PUBLICATIONS,
                });
              }
              return;
            }
            liveLogQueue.push(entry);
            void startLiveLogDrain();
          };

          // Delegate execution to the execution plane.
          // The platform handles provisioning (workspace, environment, cleanup) transparently.
          if ((await engine.assertJobExecutionLease?.(run.id, job.id)) === false) { return; }
          let result: StepExecutionResult;
          if (interpolatedSpec.uses === 'builtin:workspace-patch') {
            const patchStartedAt = Date.now();
            const patchTimeoutMs = step.spec.timeoutMs ?? defaultTimeout ?? 120_000;
            const patchDeadline = patchStartedAt + patchTimeoutMs;
            const patchController = new AbortController();
            const patchTimer = setTimeout(() => patchController.abort(new Error('Workspace patch step timed out')), patchTimeoutMs);
            try {
              const exportPatch = wsProvider && executionWorkspaceId
                ? (wsProvider as IWorkspaceProvider).exportPatch
                : undefined;
              if (!exportPatch || !executionWorkspaceId) {
                throw new Error('Workspace patch export capability is unavailable');
              }
              const ownerRunId = typeof run.metadata?.['workspaceOwnerRunId'] === 'string'
                ? run.metadata['workspaceOwnerRunId'] : run.id;
              const exported = await exportPatch.call(wsProvider, {
                workspaceId: executionWorkspaceId, projectRoot, ownerRunId, workspaceRoot: runWorkspace,
                signal: patchController.signal,
              });
              const artifacts = createFileSystemArtifactClient(path.join(projectRoot, '.kb/run-artifacts'), { trustedRoot: projectRoot });
              const encodedId = (value: string) => Buffer.from(value).toString('base64url');
              const artifactKey = `workflow-runs/${encodedId(run.id)}/${encodedId(job.id)}/${encodedId(step.id)}/workspace.patch`;
              const saved = await writeWorkspacePatchArtifact({
                source: exported, artifacts, artifactKey, signal: patchController.signal,
                timeoutMs: Math.max(1, patchDeadline - Date.now()),
              });
              result = { status: 'success', outputs: {
                status: saved.status, artifactKey: `.kb/run-artifacts/${artifactKey}`,
                baseCommit: exported.baseCommit, changedFiles: exported.changedFiles,
                sizeBytes: saved.sizeBytes, sha256: saved.sha256,
              } };
            } catch {
              result = { status: 'failed', error: {
                code: 'KB_RUNTIME_COMMAND_FAILED',
                message: 'The task worktree patch could not be exported or stored.',
                hint: 'Keep the task worktree for debugging, verify the workspace provider and artifact storage, then rerun the workflow.',
              } };
            } finally { clearTimeout(patchTimer); }
          } else {
          const localShell = interpolatedSpec.uses === "builtin:shell"
            && executionBackend.executionMode === "in-process"
            && !target?.environmentId
            && (!target?.type || target.type === "platform");
          const execution = localShell ? await engine.trackLocalShellExecution(run.id) : undefined;
          try {
            const activityRun = await engine.getRun(run.id);
            const isSecuredMode = isWorkflowSecuredMode();
            const effectiveTenantId =
              activityRun?.activityTenantId ??
              run.activityTenantId ??
              activityRun?.tenantId ??
              run.tenantId ??
              (!isSecuredMode ? 'local' : undefined);
            const activityStepId = activityRun?.jobs.find(item => item.id === job.id)?.steps.find(item => item.id === step.id)?.activityId;
            const stepAuth = await evaluateRunStepAuthority({
              currentRun: activityRun ?? freshRun ?? run,
              spec: interpolatedSpec as StepSpec,
              effectiveTenantId,
            });
            if (!stepAuth.allow) {
              result = {
                status: 'failed',
                error: {
                  code: stepAuth.code,
                  message: stepAuth.message,
                },
              };
            } else if (stepAuth.sandboxRequired && localShell) {
              result = {
                status: 'failed',
                error: {
                  code: 'WORKFLOW_SHELL_SANDBOX_REQUIRED',
                  message:
                    'Autonomous builtin:shell requires an isolated sandbox runner/environment and cannot execute on the workflow daemon host.',
                },
              };
            } else {
            if (stepAuth.sandboxRequired) {
              await engine.getStateStore().updateStep(run.id, job.id, step.id, (draft) => {
                draft.metadata = {
                  ...(draft.metadata ?? {}),
                  sandboxRequired: true,
                };
              });
            }
            const executionSpec = stepAuth.sandboxRequired
              ? ({
                  ...interpolatedSpec,
                  with: {
                    ...(interpolatedSpec.with ?? {}),
                    sandboxRequired: true,
                  },
                } as StepSpec)
              : (interpolatedSpec as StepSpec);
            result = await runner.execute({
              signal: execution?.signal,
              spec: executionSpec,
              context: {
                projectId,
                mode: isSecuredMode ? 'secured' : 'local',
                ...(stepAuth.caller ? { caller: stepAuth.caller } : {}),
                ...(effectiveTenantId ? { tenantId: effectiveTenantId } : {}),
                ...(activityStepId ? { activityId: activityStepId } : {}),
                runId: run.id,
                jobId: job.id,
                stepId: step.id,
                attempt: 1,
                env: {
                  ...stepEnvironment,
                  ...(stepAuth.sandboxRequired ? { KB_SANDBOX_REQUIRED: 'true' } : {}),
                  ...(activityStepId ? { KB_ACTIVITY_ID: activityStepId } : {}),
                },
                secrets: stepSecrets,
                logger: {
                  debug: (message: string, meta?: Record<string, unknown>) =>
                    safeStepLogger.debug(message, meta),
                  info: (message: string, meta?: Record<string, unknown>) =>
                    safeStepLogger.info(message, meta),
                  warn: (message: string, meta?: Record<string, unknown>) =>
                    safeStepLogger.warn(message, meta),
                  error: (message: string, meta?: Record<string, unknown>) =>
                    safeStepLogger.error(message, undefined, meta),
                },
                trace: {
                  traceId: ((activityRun ?? freshRun ?? run).metadata?.correlationId as string | undefined) ?? effectiveTraceId,
                  spanId: stepExecutionId,
                  parentSpanId: job.id,
                },
                // The redacting step logger is the plugin logger base, with runId/jobId/stepId context.
                // See: services/workflow/docs/adr/0019-log-stream-separation.md
                loggerOverride: safeStepLogger,
                onProcessStarted: async (identity) => {
                  const updated = !execution?.signal?.aborted
                    && await engine.recordStepProcessIdentity(run.id, job.id, step.id, identity);
                  if (execution?.signal?.aborted) {
                    throw new Error('Workflow step was cancelled before its shell identity could be registered.');
                  }
                  if (!updated) {
                    throw new Error('Failed to persist the workflow shell process identity.');
                  }
                },
                // ui/shell log entries: persist to SQLite with workflow context + publish for SSE.
                // See: services/workflow/docs/adr/0019-log-stream-separation.md
                onLog: (entry) => {
                  safeStepLogger.info(entry.message, {
                    stream: entry.stream,
                    lineNo: entry.lineNo,
                    logSource: entry.stream === "stderr" ? "stderr" : "stdout",
                  });
                  queueLiveLogPublication(entry);
                },
                // ctx.logger.* entries: stepLogger base already wrote to SQLite. Only publish for SSE.
                // See: services/workflow/docs/adr/0019-log-stream-separation.md
                onLoggerLog: (entry) => {
                  queueLiveLogPublication(entry);
                },
              },
              // Scripts (.kb/workflows/scripts/*.sh) live in the project root, not the worktree.
              // Use workspaceRoot as cwd so relative paths like `bash .kb/workflows/scripts/...`
              // resolve correctly. Scripts that need to operate inside the worktree cd into
              // KB_WORKSPACE_ROOT themselves (agent scripts, git operations).
              workspace: workspaceRoot,
              target,
            });
            }
            if (execution?.signal.aborted) {
              wasCancelled = true;
              break;
            }
          } finally {
            execution?.finish();
            let drainTimeout: ReturnType<typeof setTimeout> | undefined;
            const drainTimedOut = await Promise.race([
              (liveLogDrain ?? Promise.resolve()).then(() => false),
              new Promise<boolean>((resolve) => {
                drainTimeout = setTimeout(() => resolve(true), LIVE_LOG_PUBLICATION_DRAIN_TIMEOUT_MS);
              }),
            ]);
            if (drainTimeout) {
              clearTimeout(drainTimeout);
            }
            if (drainTimedOut) {
              acceptLiveLogPublications = false;
              liveLogQueue.length = 0;
              safeStepLogger.warn('Live workflow log publication did not drain before step completion', {
                runId: run.id,
                jobId: job.id,
                stepId: step.id,
                timeoutMs: LIVE_LOG_PUBLICATION_DRAIN_TIMEOUT_MS,
              });
            }
          }
          }

          if (result.status === "failed") {
            const stepDurationMs = Date.now() - stepStartTime;
            const error = Object.assign(
              new Error(result.error?.message ?? "Step execution failed"),
              {
                code: result.error?.code,
                hint: result.error?.hint,
                details: result.error?.details,
                diagnostics: result.error?.diagnostics,
              },
            );

            // Mark step as failed (sets finishedAt timestamp + error)
            await engine.markStepFailed(run.id, job.id, step.id, error, result.outputs);
            safeStepLogger.error("Step failed", error, {
              runId: run.id,
              jobId: job.id,
              stepId: step.id,
              stepName: step.name,
              uses: step.spec.uses,
              durationMs: stepDurationMs,
              resolvedInputs: summarizeWorkflowInput(executionInputForLogs, stepSecretNames),
              errorCode: result.error?.code,
            });

            if (continuesAfterFailure(step.spec.uses, step.continueOnError)) {
              safeStepLogger.warn(
                "[step] continueOnError=true — continuing despite failure",
                {
                  runId: run.id,
                  jobId: job.id,
                  stepId: step.id,
                },
              );
              continue;
            }
            failedStepId = step.id;
            failedStepFailure = result.failure;
            failedStepRetry = step.spec.retry;
            throw error;
          }

          const stepOutputs =
            result.status === "success" ? result.outputs : undefined;

          // Mark step as completed (sets finishedAt timestamp + outputs)
          await engine.markStepCompleted(run.id, job.id, step.id, stepOutputs);

          safeStepLogger.info("Step completed", {
            runId: run.id,
            jobId: job.id,
            stepId: step.id,
          });

          // Debug: show what outputs are now available to downstream steps
          if (debugMode && stepOutputs) {
            safeStepLogger.info("[debug] Step outputs", {
              runId: run.id,
              jobId: job.id,
              stepId: step.id,
              outputs: stepOutputs,
            });
          }
        }

        // Mark job terminal state: interrupted if run was cancelled, completed otherwise.
        if (wasCancelled) {
          await engine.markJobInterrupted(run.id, job.id);
          jobLogger.info("Job interrupted due to run cancellation", {
            runId: run.id,
            jobId: job.id,
          });
          return;
        }

        const completedRun = await engine.getRun(run.id);
        const completedJob = completedRun?.jobs.find((j) => j.id === job.id);
        if (completedRun && completedJob?.outputDeclarations) {
          const jobOutCtx: ExpressionContext = {
            env: completedRun.env ?? {},
            trigger: completedRun.trigger ?? { type: "manual" },
            inputs: completedRun.inputs ?? {},
            ...(completedRun.metadata?.context ? { context: completedRun.metadata.context } : {}),
            steps: {},
            jobs: {},
          };
          for (const s of completedJob.steps) {
            if (s.status === "success" && s.spec.id) {
              jobOutCtx.steps[s.spec.id] = {
                outputs: (s.outputs ?? {}) as Record<string, unknown>,
              };
            }
          }
          if (completedJob.needs && completedJob.needs.length > 0 && jobOutCtx.jobs) {
            const allowedNeeds = new Set(completedJob.needs);
            for (const depJob of completedRun.jobs) {
              if (allowedNeeds.has(depJob.jobName) && depJob.status === "success") {
                jobOutCtx.jobs[depJob.jobName] = {
                  outputs: (depJob.outputs ?? {}) as Record<string, unknown>,
                };
              }
            }
          }
          const evaluatedOutputs: Record<string, unknown> = {};
          for (const [key, decl] of Object.entries(completedJob.outputDeclarations)) {
            const source = typeof decl === "string" ? decl : decl.source;
            evaluatedOutputs[key] = resolveExpression(source, jobOutCtx);
          }
          await engine.getStateStore().updateJob(run.id, job.id, (draft) => {
            draft.outputs = evaluatedOutputs;
          });
        }

        await engine.markJobCompleted(run.id, job.id);

        const jobDuration = Date.now() - jobStartTime;
        jobLogger.info("Job completed successfully", {
          runId: run.id,
          jobId: job.id,
        });

        // Track job processing completed
        analytics
          ?.track("workflow.worker.job.completed", {
            runId: run.id,
            jobId: job.id,
            jobName: job.jobName,
            durationMs: jobDuration,
            stepCount: job.steps.length,
          })
          .catch(() => {});

        // Release workspace on success (cleanup worktree)
        if (provisionedWorkspaceId && wsProvider) {
          try {
            await wsProvider.release(provisionedWorkspaceId);
            jobLogger.info("Workspace released", {
              workspaceId: provisionedWorkspaceId,
            });
          } catch (releaseErr) {
            jobLogger.warn("Workspace release failed", {
              workspaceId: provisionedWorkspaceId,
              error:
                releaseErr instanceof Error
                  ? releaseErr.message
                  : String(releaseErr),
            });
          }
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        const jobDuration = Date.now() - jobStartTime;

        const retryPolicy = failedStepRetry ?? job.retries;
        await engine.markJobFailed(
          run.id,
          job.id,
          err,
          failedStepFailure,
          retryPolicy,
          failedStepId,
        );

        // Track job processing failed
        analytics
          ?.track("workflow.worker.job.failed", {
            runId: run.id,
            jobId: job.id,
            jobName: job.jobName,
            errorMessage: err.message,
            durationMs: jobDuration,
          })
          .catch(() => {});

        // Keep workspace on failure for debugging
        if (provisionedWorkspaceId) {
          jobLogger.warn("Workspace kept for debugging", {
            workspaceId: provisionedWorkspaceId,
            path: runWorkspace,
          });
        }
      } finally {
        // Remove from tracking
        runningJobs.delete(jobKey);
      }
    })();

    // Track running job
    runningJobs.set(jobKey, jobPromise);

    // Wait for completion
    await jobPromise;

    return true;
  }

  function logWorkerLoopError(error: unknown): void {
    logDiagnosticEvent(logger, {
      domain: "workflow",
      event: "workflow.worker.loop",
      level: "error",
      reasonCode: "worker_loop_error",
      message: "Worker loop error",
      outcome: "failed",
      error: error instanceof Error ? error : new Error(String(error)),
      serviceId: "workflow",
      evidence: {
        errorMessage: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      },
    });
  }

  function waitForWake(timeoutMs: number, signal: AbortSignal): Promise<WakeResult> {
    if (signal.aborted || stopRequested || !isRunning) {
      return Promise.resolve({ kind: "abort" });
    }
    const now = Date.now();
    const earliestPending = popEarliestPendingDeadline(now);
    let wakeKind: "timeout" | "work" = "timeout";
    let effectiveTimeoutMs = Math.max(0, timeoutMs);

    if (earliestPending !== undefined) {
      const remaining = earliestPending - now;
      if (remaining <= 0) {
        return Promise.resolve({ kind: "work" });
      }
      if (remaining <= effectiveTimeoutMs) {
        effectiveTimeoutMs = remaining;
        wakeKind = "work";
        pendingWorkDeadlines.delete(earliestPending);
      }
    }

    return new Promise<WakeResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let currentKind: "timeout" | "work" = wakeKind;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal.removeEventListener("abort", onAbort);
        if (wakeWaiter === handle) {
          wakeWaiter = undefined;
        }
      };

      const settle = (result: WakeResult): void => {
        cleanup();
        resolve(result);
      };

      const onAbort = (): void => {
        settle({ kind: "abort" });
      };

      const armTimer = (delayMs: number): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        timer = setTimeout(() => {
          const remaining = handle.deadlineAt - Date.now();
          if (currentKind === "work" && remaining > 0) {
            armTimer(remaining);
            return;
          }
          settle({ kind: currentKind });
        }, Math.max(0, delayMs));
        timer.unref?.();
      };

      const handle = {
        deadlineAt: now + effectiveTimeoutMs,
        wakeNow: (): void => {
          if (currentKind === "work" && handle.deadlineAt > Date.now()) {
            recordWorkDeadline(handle.deadlineAt);
          }
          settle({ kind: "work" });
        },
        shortenTo: (newDeadlineAt: number): void => {
          if (currentKind === "work" && handle.deadlineAt > newDeadlineAt) {
            recordWorkDeadline(handle.deadlineAt);
          }
          currentKind = "work";
          handle.deadlineAt = newDeadlineAt;
          const remaining = newDeadlineAt - Date.now();
          if (remaining <= 0) {
            settle({ kind: "work" });
          } else {
            armTimer(remaining);
          }
        },
      };

      wakeWaiter = handle;
      signal.addEventListener("abort", onAbort, { once: true });
      armTimer(effectiveTimeoutMs);
    });
  }

  /**
   * Single shared dispatcher loop (`S-480.2`): polls the queue from one loop
   * with event-driven wake-up and adaptive idle backoff, while executing up to
   * `concurrency` jobs concurrently.
   */
  async function dispatchLoop(signal: AbortSignal): Promise<void> {
    let idleDelayMs = idlePollMinMs;

    while (isRunning && !signal.aborted && !stopRequested) {
      if (activeExecutions.size >= concurrency) {
        await waitForWake(idlePollMaxMs, signal);
        continue;
      }

      try {
        // Keep dequeue AND any resulting execution inside ONE promise tracked in
        // `processingJobs` so `stop()` drain always waits for a job returned by
        // `nextJob()` even if `stop()` races `zrem` (`registration-dispatch`).
        let dequeueDone!: (entry: JobQueueEntry | null) => void;
        let dequeueFail!: (error: unknown) => void;
        const dequeued = new Promise<JobQueueEntry | null>((resolve, reject) => {
          dequeueDone = resolve;
          dequeueFail = reject;
        });

        const slotPromise = engine.nextJob(signal).then(
          (admitted) => {
            if (!admitted) {
              dequeueDone(null);
              return false;
            }
            const execution = executeEntry(admitted);
            activeExecutions.add(execution);
            dequeueDone(admitted);
            // Log separately so any execution rejection is preserved on `slotPromise`
            // for `stop()` drain reporting (Astra P1 #2).
            void execution.catch((error: unknown) => {
              logWorkerLoopError(error);
            });
            return execution.finally(() => {
              activeExecutions.delete(execution);
              wakeDispatcher(0);
            });
          },
          (error: unknown) => {
            dequeueFail(error);
            throw error;
          },
        );
        processingJobs.add(slotPromise);
        void slotPromise.then(
          () => { processingJobs.delete(slotPromise); },
          () => { processingJobs.delete(slotPromise); },
        );

        const entry = await dequeued;
        if (entry) {
          idleDelayMs = idlePollMinMs;
          continue;
        }

        let boundedSleepMs = idleDelayMs;
        if (typeof engine.getNextRetryDelayMs === "function") {
          const retryDelayMs = await engine.getNextRetryDelayMs().catch(() => null);
          if (retryDelayMs !== null) {
            boundedSleepMs = Math.min(boundedSleepMs, retryDelayMs);
          }
        }
        const wakeResult = await waitForWake(boundedSleepMs, signal);
        if (wakeResult.kind === "abort") {
          break;
        }
        if (wakeResult.kind === "work") {
          idleDelayMs = idlePollMinMs;
        } else {
          idleDelayMs = Math.min(idlePollMaxMs, idleDelayMs * 2);
        }
      } catch (error) {
        logWorkerLoopError(error);
        if (!signal.aborted) {
          await waitForWake(5000, signal);
        }
      }
    }

    // Drain any in-flight executions launched by this dispatcher loop before returning.
    if (activeExecutions.size > 0) {
      await Promise.allSettled([...activeExecutions]);
    }
    logger.info("Worker loop stopped");
  }

  return {
    async waitForDrain() {
      if (isRunning) {
        throw new Error("Stop the workflow worker before waiting for its drain");
      }
      await drain;
    },

    async start() {
      if (isRunning) {
        logger.warn("Worker already running");
        return;
      }
      if (stopping || drain || processingJobs.size > 0 || runningJobs.size > 0) {
        throw new Error("Cannot start workflow worker while shutdown is pending");
      }

      logger.info("Starting workflow worker", { concurrency });
      isRunning = true;
      stopRequested = false;
      pendingWorkDeadlines.clear();
      dequeueController = new AbortController();
      if (typeof engine.onWorkAvailable === "function") {
        unsubscribeWorkAvailable = engine.onWorkAvailable((delayMs) => {
          wakeDispatcher(delayMs);
        });
      }

      // Track worker start
      analytics
        ?.track("workflow.worker.started", {
          concurrency,
        })
        .catch(() => {});

      try {
        await dispatchLoop(dequeueController.signal);
      } finally {
        unsubscribeWorkAvailable?.();
        unsubscribeWorkAvailable = undefined;
      }
    },

    stop(): Promise<void> {
      if (stopping) {
        return stopping;
      }
      if (!isRunning && !drain) {
        return Promise.resolve();
      }

      if (isRunning) {
        logger.info("Stopping workflow worker", {
          runningJobsCount: runningJobs.size,
        });
        stopRequested = true;
        isRunning = false;
        unsubscribeWorkAvailable?.();
        unsubscribeWorkAvailable = undefined;
        pendingWorkDeadlines.clear();
        dequeueController.abort();
        wakeDispatcher(0);
        // Keep the same settled results across timeout and subsequent stop calls.
        drain = Promise.allSettled([...processingJobs, ...runningJobs.values()]);
      }

      stopping = finishStop().finally(() => {
        stopping = undefined;
      });
      return stopping;
    },
  };

  async function finishStop(): Promise<void> {
    const shutdownDrain = drain;
    if (!shutdownDrain) { return; }
    const shutdownTimeoutMs = parseInt(
      process.env.WORKFLOW_SHUTDOWN_TIMEOUT_MS || "120000",
      10,
    );
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.race([
        shutdownDrain,
        new Promise<undefined>((resolve) => {
          timeout = setTimeout(() => resolve(undefined), shutdownTimeoutMs);
        }),
      ]);
      if (!results) {
        throw new Error("Workflow worker shutdown timed out with pending work");
      }
      const failures = [...new Set(results.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      ))];
      if (failures.length === 1) { throw failures[0]; }
      if (failures.length > 1) {
        throw new AggregateError(failures, "Workflow worker shutdown failed");
      }
      drain = undefined;
    } catch (error) {
      // Retain the drain and its errors for subsequent stop calls. Work may
      // still be executing, so it must never be marked resumable here.
      logger.error(
        "Error during graceful shutdown",
        error instanceof Error ? error : undefined,
        { runningJobsCount: runningJobs.size },
      );
      throw error;
    } finally {
      if (timeout) { clearTimeout(timeout); }
    }

    logger.info("Workflow worker stopped");
    analytics
      ?.track("workflow.worker.stopped", {
        gracefulShutdown: true,
        interruptedJobs: 0,
      })
      .catch(() => {});
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}


type GateRestartDecision = Extract<GateDecision, { action: "restart" }>;
type GateSkipDecision = Extract<GateDecision, { action: "skip" }>;

/**
 * Apply gate skip: mark the gate and all intermediate steps as skipped, then re-enqueue the job.
 * The job loop will resume from skipTo because all preceding steps are already 'success'.
 * Called when GateHandler returns action='skip'.
 */
async function applyGateSkip(
  engine: WorkflowEngine,
  run: WorkflowRun,
  job: JobRun,
  step: Pick<StepRun, "id" | "name">,
  decision: GateSkipDecision,
  stepLogger: ILogger,
): Promise<void> {
  const { skipTo, outputs } = decision;

  stepLogger.info("[gate] Gate triggered skip-forward", {
    runId: run.id,
    stepId: step.id,
    stepName: step.name,
    skipTo,
  });

  const stateStore = engine.getStateStore();
  const scheduler = engine.getScheduler();

  // Mark the gate step itself as completed
  await engine.markStepCompleted(run.id, job.id, step.id, outputs);

  // Mark all steps between gate and skipTo target as skipped
  let pastGate = false;
  for (const s of job.steps) {
    if (s.id === step.id) {
      pastGate = true;
      continue; // gate is already marked completed above
    }
    if (!pastGate) {
      continue;
    }
    if (s.spec.id === skipTo || s.id === skipTo) {
      break;
    } // stop at target (inclusive — don't skip it)
    await stateStore.transitionStep(run.id, job.id, s.id, "success", (draft) => {
      draft.outputs = { skipped: true };
      draft.startedAt = new Date().toISOString();
      draft.finishedAt = new Date().toISOString();
    });
  }

  // Re-enqueue so the job loop restarts from a fresh snapshot and sees updated statuses
  const freshRun = await engine.getRun(run.id);
  const freshJob = freshRun?.jobs.find((j) => j.id === job.id);
  if (freshJob) {
    await scheduler.enqueueJob(run.id, freshJob, freshJob.priority ?? "normal");
  }

  stepLogger.info("[gate] Skip applied — re-enqueued job at skipTo target", {
    runId: run.id,
    skipTo,
  });
}

/**
 * Apply gate restart: persist iteration counter to step.metadata, reset steps to queued, re-enqueue job.
 * Called when GateHandler returns action='restart'.
 */
async function applyGateRestart(
  engine: WorkflowEngine,
  run: WorkflowRun,
  job: JobRun,
  step: Pick<StepRun, "id" | "name">,
  decision: GateRestartDecision,
  stepLogger: ILogger,
): Promise<void> {
  const { restartFrom, context, outputs, nextIteration } = decision;

  // Collect steps that will be reset for logging
  const stepsToReset: string[] = [];
  for (const s of job.steps) {
    if (s.spec.id === restartFrom || s.id === restartFrom) {
      stepsToReset.push(s.name ?? s.id);
    } else if (stepsToReset.length > 0) {
      stepsToReset.push(s.name ?? s.id);
    }
  }

  stepLogger.warn("[gate] Gate triggered restart", {
    runId: run.id,
    stepId: step.id,
    stepName: step.name,
    restartFrom,
    iteration: nextIteration,
    stepsToReset,
  });

  const stateStore = engine.getStateStore();
  const scheduler = engine.getScheduler();

  const updated = await stateStore.updateRunIfRetrying(run.id, (draft) => {
    const gateJob = draft.jobs.find((candidate) => candidate.id === job.id)
    const gate = gateJob?.steps.find((candidate) => candidate.id === step.id)
    if (!gateJob || !gate || gateJob.status !== 'running' || isTerminal(draft.status, 'run')
        || (gateJob.executionOwnerId && gateJob.executionOwnerId !== engine.instanceId)) { return false }
    gate.metadata = { ...(gate.metadata ?? {}), iterations: nextIteration }
    if (context) {
      draft.trigger.payload = { ...((draft.trigger.payload ?? {}) as Record<string, unknown>), ...context }
      draft.metadata = {
        ...(draft.metadata ?? {}),
        context: {
          ...(draft.metadata?.context ?? {}),
          ...context,
        },
      }
    }
    const sameJobTarget = gateJob.steps.some((s) => s.spec.id === restartFrom || s.id === restartFrom)
    const resetNames = new Set<string>(sameJobTarget ? [gateJob.jobName] : [restartFrom])
    if (!sameJobTarget) {
      let changed = true
      while (changed) {
        changed = false
        for (const candidate of draft.jobs) {
          if (!resetNames.has(candidate.jobName) && candidate.needs?.some((name) => resetNames.has(name))) {
            resetNames.add(candidate.jobName)
            changed = true
          }
        }
      }
    }
    const resetJobs = draft.jobs.filter((candidate) => resetNames.has(candidate.jobName))
    if (!resetJobs.length || !resetNames.has(gateJob.jobName)
        || resetJobs.some((candidate) => candidate.terminationPending || candidate.recoveryPending
          || (candidate.status === 'running' && candidate.id !== gateJob.id))) {
      throw new Error('Gate restart target is unavailable or still running')
    }
    if (sameJobTarget) {
      assertTransition('step', gate.status, 'success')
      gate.status = 'success'
      gate.outputs = outputs
      gate.finishedAt = new Date().toISOString()
    }
    for (const candidate of resetJobs) {
      const start = sameJobTarget ? candidate.steps.findIndex((s) => s.spec.id === restartFrom || s.id === restartFrom) : 0
      if (start < 0) { throw new Error('Gate restart step was not found') }
      for (const reset of candidate.steps.slice(start)) {
        assertTransition('step', reset.status, 'queued', { allowReset: true })
        reset.status = 'queued'
        reset.startedAt = reset.finishedAt = reset.error = reset.outputs = reset.processIdentity = undefined
        reset.eventSequence = draft.eventSequence
      }
      assertTransition('job', candidate.status, 'queued', { allowReset: true })
      candidate.status = 'queued'
      candidate.startedAt = candidate.finishedAt = candidate.error = undefined
      candidate.retryIntent = undefined
      candidate.executionOwnerId = undefined
      candidate.eventSequence = draft.eventSequence
      const pending = sameJobTarget ? [] : (candidate.needs ?? []).filter((name) => resetNames.has(name))
      candidate.pendingDependencies = pending
      candidate.blocked = pending.length > 0
    }
    return true
  })
  if (!updated) { return }
  // The committed generation is the only one eligible for dispatch. Startup
  // reconciliation also recovers a crash between this write and enqueue.
  for (const candidate of updated.jobs) {
    if (candidate.status === 'queued' && !candidate.blocked
        && candidate.eventSequence === updated.eventSequence) {
      await scheduler.enqueueJob(run.id, candidate, candidate.priority ?? 'normal')
    }
  }
  stepLogger.info('[gate] Restart applied', { runId: run.id, restartFrom, iteration: nextIteration })

}

function inferWorkspaceProvisionReasonCode(message: string) {
  return /ETIMEDOUT|timeout/iu.test(message)
    ? "workspace_provision_timeout"
    : "workspace_provision_failed";
}
