import { randomUUID } from 'node:crypto'
import type {
  WorkflowRun,
  WorkflowSpec,
  JobRun,
  StepRun,
  ExpressionContext,
} from '@kb-labs/workflow-contracts'
import { evaluateExpression, requireWorkflowId, resolveExpression } from '@kb-labs/workflow-contracts'
import {
  EVENT_NAMES,
  WORKFLOW_REDIS_CHANNEL,
  IllegalStateTransitionError,
  isTerminal,
  assertTransition,
  type WorkflowEventName,
  type TerminalRunState,
} from '@kb-labs/workflow-constants'
import {
  computeLogExpiresAt,
  resolveLogRetention,
  type ActivityService,
  type ActivityContext,
  type ActivityStatus,
  type ICache,
  type IDocumentDatabase,
  type IStorage,
  type IEventBus,
  type ILogger,
  type IAnalytics,
  type ISnapshotManager,
  type LogRetentionPolicy,
  type Unsubscribe,
} from '@kb-labs/core-platform'
import type { ClassifiedFailure, RetryPolicyConfig } from '@kb-labs/core-contracts'
import { isProcessIdentityAlive } from '@kb-labs/plugin-contracts'
import { classifyFailure, decideRetry } from '@kb-labs/core-retry'
import { StateStore } from './state-store'
import { hasPendingWorkflowRetry, WorkflowRunConflictError } from './run-documents'
import { ConcurrencyManager, type AcquireOptions } from './concurrency-manager'
import {
  RunCoordinator,
  type RunCoordinatorOptions,
} from './run-coordinator'
import {
  Scheduler,
  type SchedulerOptions,
  type JobQueueEntry,
} from './scheduler'
import { EventBusBridge, type WorkflowEvent } from './event-bus'
import { WorkflowLoader } from './workflow-loader'
import type { SecretProvider } from './secrets'
import type { CreateRunInput, EngineLogger, RunContext, SubmitAutomationInput, SubmitAutomationResult } from './types'
import {
  RunSnapshotStorage,
  WORKFLOW_SNAPSHOT_TTL_MS,
  sweepExpiredStoragePrefix,
  withStoragePathLock,
  type RunSnapshot,
} from './run-snapshot'
import { ProjectScopedCache } from './project-scoped-cache'
import { workflowDeadLetterIdentity } from './dead-letter-key'
import { workflowDeadLetterPath, workflowProjectDeadLetterPrefix } from './project-run-storage.js'

export interface WorkflowAncillaryFailure {
  operation: string
  runId: string
  jobId?: string
  message: string
}

export interface WorkflowOperationResult {
  ancillaryFailures: WorkflowAncillaryFailure[]
}

interface ActiveShellExecution {
  controller: AbortController
  finished: Promise<void>
}

export interface WorkflowProjectAdmission {
  registrationId: string
  admit<T>(operation: () => T | Promise<T>): Promise<T>
  isUnavailable(error: unknown): boolean
  isTransientlyUnavailable?(error: unknown): boolean
}

export interface WorkflowEngineOptions {
  projectAdmission?: WorkflowProjectAdmission
  /** Explicit publisher owned by Workflow. Omit to disable Activity publication. */
  activityService?: ActivityService
  /** Tenant for internally scheduled runs in a local installation. */
  activityTenantId?: string
  /** Registered project identity supplied by the project runtime. */
  projectId: string
  scheduler?: SchedulerOptions
  concurrency?: AcquireOptions
  runCoordinator?: RunCoordinatorOptions
  maxWorkflowDepth?: number
  /** Platform cache adapter (REQUIRED) */
  cache: ICache
  /** Project storage adapter for legacy history and workspace artifacts. */
  storage: IStorage
  /** Authoritative workflow run state and retry intent for the project daemon. */
  documentDatabase?: IDocumentDatabase
  /** Optional log retention policy shared with `logPersistence` for durable workflow audit events. */
  logRetention?: LogRetentionPolicy
  /** Platform event bus adapter (REQUIRED) */
  events: IEventBus
  /** Platform logger (REQUIRED) */
  logger: ILogger
  /** Secret source used to validate workflows and resolve declared values. */
  secretProvider: SecretProvider
  /** Platform analytics adapter (OPTIONAL) */
  analytics?: IAnalytics
  /** Platform snapshot manager (OPTIONAL - for infra snapshot rollback in replay) */
  snapshotManager?: ISnapshotManager
  /** Workspace root (monorepo root) - used for plugin execution context */
  workspaceRoot?: string
  /**
   * Unique identifier for this daemon/engine process, used by
   * `cleanupStaleRuns` to tell "genuinely a different daemon instance" apart
   * from "this same instance calling in again". Defaults to a fresh
   * `randomUUID()` per engine — override only in tests that need to assert
   * on a known id or simulate two instances against the same store.
   */
  instanceId?: string
}

export class WorkflowEngine {
  readonly loader: WorkflowLoader
  readonly maxWorkflowDepth: number
  /** See `WorkflowEngineOptions.instanceId`. */
  readonly instanceId: string
  readonly secretProvider: SecretProvider

  private readonly logger: EngineLogger
  private readonly analytics?: IAnalytics
  private readonly stateStore: StateStore
  private readonly schedulingCache: ICache
  private readonly concurrency: ConcurrencyManager
  private readonly runCoordinator: RunCoordinator
  private readonly scheduler: Scheduler
  private readonly events: EventBusBridge
  private readonly snapshotStorage: RunSnapshotStorage
  private readonly options: WorkflowEngineOptions
  private readonly localShellExecutions = new Map<string, Set<ActiveShellExecution>>()
  private readonly cancellations = new Map<string, Promise<WorkflowOperationResult>>()
  private readonly pendingActivityApprovals = new Set<string>()
  private readonly retryTasks = new Set<Promise<void>>()
  private readonly deferredRetrySelections = new Map<string, number>()
  private retryAdmissionBackoffUntil = 0
  private readonly activityProgressUpdates = new Map<string, Promise<void>>()
  private readonly pendingActivityProjections = new Set<string>()
  private readonly activeConcurrencyRuns = new Map<string, string>()
  private readonly uncertainRecoveryLeases = new Map<string, string>()
  private disposing = false
  private activityDeliveryRunning = false
  private artifactSweepTimer: ReturnType<typeof setInterval> | null = null
  private artifactSweepInFlight: Promise<void> | null = null

  constructor(options: WorkflowEngineOptions) {
    const projectCache = new ProjectScopedCache(options.cache, options.projectId)
    this.options = { ...options, cache: projectCache }
    this.logger = options.logger
    this.analytics = options.analytics
    this.instanceId = options.instanceId ?? randomUUID()
    this.secretProvider = options.secretProvider

    const stateCache = options.documentDatabase ? new ProjectScopedCache(projectCache, 'run-documents-v1') : projectCache
    this.stateStore = new StateStore(stateCache, options.storage, this.logger, options.projectId, options.documentDatabase)
    const schedulingCache = options.projectAdmission
      ? new ProjectScopedCache(stateCache, options.projectAdmission.registrationId)
      : stateCache
    this.schedulingCache = schedulingCache
    const concurrencyScope = options.projectAdmission
      ? `${options.projectId}:${options.projectAdmission.registrationId}`
      : options.projectId
    this.concurrency = new ConcurrencyManager(
      schedulingCache,
      this.logger,
      {
        ...options.concurrency,
        ...(options.documentDatabase ? { docs: options.documentDatabase, scope: concurrencyScope } : {}),
        canTakeoverExpired: (expiredOwnerRunId) => this.canTakeoverExpiredConcurrencyOwner(expiredOwnerRunId),
      },
    )
    this.runCoordinator = new RunCoordinator(
      schedulingCache,
      this.stateStore,
      this.concurrency,
      this.logger,
      options.runCoordinator,
    )

    this.scheduler = new Scheduler(schedulingCache, this.logger, options.scheduler)
    this.events = new EventBusBridge(options.events, this.logger)
    this.loader = new WorkflowLoader(this.logger, this.secretProvider)
    this.maxWorkflowDepth = options.maxWorkflowDepth ?? 2
    this.snapshotStorage = new RunSnapshotStorage(options.storage, options.projectId, this.logger, projectCache)
    this.scheduleArtifactSweep()
  }

  private scheduleArtifactSweep(): void {
    // Non-overlapping startup + daily sweep for expired snapshots & DLQ artifacts.
    const runSweep = () => {
      if (this.disposing) { return }
      void this.sweepExpiredArtifacts().catch((error: unknown) => {
        this.logger.warn('Workflow artifact expiry sweep failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
    const startupTimer = setTimeout(runSweep, 30_000)
    startupTimer.unref?.()
    this.artifactSweepTimer = setInterval(runSweep, 6 * 60 * 60 * 1000)
    this.artifactSweepTimer.unref?.()
  }

  async sweepExpiredArtifacts(now: number = Date.now()): Promise<{ snapshots: number; dlq: number }> {
    if (this.artifactSweepInFlight) {
      await this.artifactSweepInFlight
      return { snapshots: 0, dlq: 0 }
    }
    let result = { snapshots: 0, dlq: 0 }
    const sweep = (async () => {
      const snapshots = await this.snapshotStorage.sweepExpired(now)
      const dlq = await sweepExpiredStoragePrefix(
        this.options.storage,
        workflowProjectDeadLetterPrefix(this.options.projectId),
        now,
        this.logger,
      )
      result = { snapshots, dlq }
    })().finally(() => {
      if (this.artifactSweepInFlight === sweep) {
        this.artifactSweepInFlight = null
      }
    })
    this.artifactSweepInFlight = sweep
    await sweep
    return result
  }

  async dispose(): Promise<void> {
    this.disposing = true
    if (this.artifactSweepTimer) {
      clearInterval(this.artifactSweepTimer)
      this.artifactSweepTimer = null
    }
    // A retry is a producer from timer registration through its final enqueue.
    // Preserve its backoff and await it before releasing engine resources.
    await Promise.allSettled([
      ...this.retryTasks,
      ...(this.artifactSweepInFlight ? [this.artifactSweepInFlight] : []),
    ])
    this.pendingActivityApprovals.clear()
  }

  private scheduleRetry(delayMs: number, operation: () => Promise<void>): void {
    if (this.disposing) { throw new Error('Workflow engine is stopping') }
    const task = new Promise<void>((resolve, reject) => {
      setTimeout(() => { void operation().then(resolve, reject) }, delayMs)
    })
    this.retryTasks.add(task)
    void task.then(
      () => { this.retryTasks.delete(task) },
      (error: unknown) => {
        this.retryTasks.delete(task)
        this.logger.error('Workflow retry failed', error instanceof Error ? error : undefined)
      },
    )
  }

  private async runAncillaryOperation(
    runId: string,
    jobId: string,
    operation: string,
    action: () => Promise<void>,
    failures: WorkflowAncillaryFailure[] = [],
  ): Promise<WorkflowAncillaryFailure | null> {
    try {
      await action()
      return null
    } catch (error) {
      const normalizedError = error instanceof Error ? error : new Error(String(error))
      this.logger.error(
        'Workflow ancillary operation failed',
        normalizedError,
        { operation, runId, jobId },
      )
      const failure = { operation, runId, jobId, message: normalizedError.message }
      failures.push(failure)
      try {
        await this.stateStore.updateRun(runId, (draft) => {
          draft.diagnostics = [...(draft.diagnostics ?? []), { ...failure, recordedAt: new Date().toISOString() }]
        })
      } catch (persistError) {
        const diagnosticError = persistError instanceof Error ? persistError : new Error(String(persistError))
        this.logger.error('Workflow ancillary diagnostic persistence failed', diagnosticError, {
          operation: 'run.diagnostics.persist', runId, jobId,
        })
        failures.push({ operation: 'run.diagnostics.persist', runId, jobId, message: diagnosticError.message })
      }
      return failure
    }
  }

  private async transitionRunTerminal(
    runId: string,
    status: TerminalRunState,
    mutate: (run: WorkflowRun) => WorkflowRun | void,
  ): Promise<WorkflowRun | null> {
    if (!isTerminal(status, 'run')) {
      throw new Error(`Workflow run terminal owner cannot persist non-terminal status "${status}"`)
    }
    const updated = await this.stateStore.finishRun(runId, status, mutate)
    if (updated) {
      await this.reconcileTerminalActivity(updated)
      const triggerActor = updated.trigger?.actor
      const tenantId = updated.activityTenantId ?? updated.tenantId
      const isAutomation = updated.trigger?.type === 'schedule' || updated.trigger?.type === 'webhook' || updated.trigger?.type === 'push' || updated.trigger?.type === 'workflow'
      const actorType = isAutomation ? 'automation' : triggerActor ? 'user' : 'system'
      await this.emitWorkflowAudit('Workflow run terminal state persisted', {
        origin: 'platform',
        event: 'workflow.completed',
        outcome: status === 'success' ? 'success' : status === 'cancelled' ? 'cancelled' : 'failure',
        ...(tenantId ? { tenantId } : {}),
        actorType,
        ...(triggerActor ? { actorId: triggerActor } : {}),
        executorType: 'worker',
        runId,
        status,
        targetType: 'workflow',
        targetId: updated.name,
        ...(this.options.projectId ? { projectId: this.options.projectId } : {}),
      })
    }
    return updated
  }

  /**
   * Subscribe to real-time events for a specific workflow run.
   * Events are filtered by runId from the shared event bus channel.
   */
  subscribeToRunEvents(
    runId: string,
    handler: (event: WorkflowEvent) => void,
  ): Unsubscribe {
    return this.options.events.subscribe(WORKFLOW_REDIS_CHANNEL, async (raw: unknown) => {
      const event = raw as WorkflowEvent
      if (event.runId === runId) {handler(event)}
    })
  }

  private async publishEvent(
    event: Omit<WorkflowEvent, 'sequence'>,
    sequence?: number,
  ): Promise<void> {
    if (sequence !== undefined) {
      const run = event.tenantId === undefined ? await this.stateStore.getRun(event.runId) : null
      const tenantId = event.tenantId ?? run?.activityTenantId ?? run?.tenantId
      await this.events.publish({
        ...event,
        ...(tenantId !== undefined ? { tenantId } : {}),
        sequence,
      })
      return
    }
    const run = await this.stateStore.getRun(event.runId)
    if (!run) {
      throw new Error(`Cannot publish workflow event for missing run ${event.runId}`)
    }
    const tenantId = event.tenantId ?? run.activityTenantId ?? run.tenantId
    await this.events.publish({
      ...event,
      ...(tenantId !== undefined ? { tenantId } : {}),
      sequence: run.eventSequence,
    })
  }

  private ownsRun(run: WorkflowRun): boolean {
    const admission = this.options.projectAdmission
    return !this.stateStore.isHistoricalRun(run)
      && (!admission || run.metadata?.workflowRegistrationId === admission.registrationId)
  }

  async createRun(input: CreateRunInput): Promise<WorkflowRun> {
    const admission = this.options.projectAdmission
    let run = admission
      ? await admission.admit(() => this.runCoordinator.ensureRun({
          ...input, metadata: { ...input.metadata, workflowRegistrationId: admission.registrationId },
        }))
      : await this.runCoordinator.ensureRun(input)
    if (this.options.activityService) {
      try { run = await this.publishRunActivity(run) }
      catch (error) { this.logActivityFailure(error) }
    }

    // Track workflow run creation
    this.analytics?.track('workflow.run.created', {
      runId: run.id,
      ...(this.options.projectId ? { projectId: this.options.projectId } : {}),
      name: run.name,
      version: run.version,
      jobCount: run.jobs.length,
      trigger: input.trigger?.type,
    }).catch(() => {}) // Silent fail for analytics

    await this.publishEvent({
      type: EVENT_NAMES.run.created,
      runId: run.id,
      payload: {
        status: run.status,
        name: run.name,
        version: run.version,
      },
    })
    if (run.metadata?.concurrencyGroup) {
      this.activeConcurrencyRuns.set(run.id, run.metadata.concurrencyGroup)
    }
    const triggerActor = input.trigger?.actor
    const tenantId = run.activityTenantId ?? run.tenantId
    const isAutomation = input.trigger?.type === 'schedule' || input.trigger?.type === 'webhook' || input.trigger?.type === 'push' || input.trigger?.type === 'workflow'
    const actorType = isAutomation ? 'automation' : triggerActor ? 'user' : 'system'
    await this.emitWorkflowAudit('Workflow run triggered', {
      origin: 'platform',
      event: 'workflow.triggered',
      outcome: 'success',
      ...(tenantId ? { tenantId } : {}),
      actorType,
      ...(triggerActor ? { actorId: triggerActor } : {}),
      executorType: 'worker',
      runId: run.id,
      targetType: 'workflow',
      targetId: run.name,
      ...(this.options.projectId ? { projectId: this.options.projectId } : {}),
      triggerType: input.trigger?.type,
    })
    await this.scheduler.scheduleRun(run)

    return run
  }

  async submitAutomation(input: SubmitAutomationInput): Promise<SubmitAutomationResult> {
    const admission = this.options.projectAdmission
    const hooks = {
      onCancelRun: async (runId: string) => {
        await this.cancelRun(runId)
      },
      onLockReleased: async (group: string) => {
        await this.scheduleNextQueuedRun(group)
      },
    }
    let result = admission
      ? await admission.admit(() =>
          this.runCoordinator.submitAutomation(
            {
              ...input,
              metadata: { ...input.metadata, workflowRegistrationId: admission.registrationId },
            },
            hooks,
          ),
        )
      : await this.runCoordinator.submitAutomation(input, hooks)

    if (result.status === 'reused' || result.status === 'suppressed') {
      return result
    }

    let run = result.run
    if (!run) {
      return result
    }

    if (this.options.activityService) {
      try {
        run = await this.publishRunActivity(run)
        result = { ...result, run }
      } catch (error) {
        this.logActivityFailure(error)
      }
    }

    if (result.status === 'admitted') {
      this.analytics?.track('workflow.run.created', {
        runId: run.id,
        ...(this.options.projectId ? { projectId: this.options.projectId } : {}),
        name: run.name,
        version: run.version,
        jobCount: run.jobs.length,
        trigger: input.trigger?.type,
      }).catch(() => {})
    }

    await this.publishEvent({
      type: EVENT_NAMES.run.created,
      runId: run.id,
      payload: {
        status: run.status,
        name: run.name,
        version: run.version,
      },
    })

    if (result.status === 'admitted') {
      if (run.metadata?.concurrencyGroup) {
        this.activeConcurrencyRuns.set(run.id, run.metadata.concurrencyGroup)
      }
      await this.scheduler.scheduleRun(run)
    }

    return result
  }

  private async releaseConcurrencyAndScheduleNext(run: WorkflowRun): Promise<void> {
    this.activeConcurrencyRuns.delete(run.id)
    const group = run.metadata?.concurrencyGroup
    if (!group) {
      return
    }
    const activeBefore = await this.concurrency.getActiveRun(group)
    if (activeBefore === run.id) {
      await this.runCoordinator.releaseConcurrency(run)
    } else if (activeBefore !== null) {
      return
    }
    await this.scheduleNextQueuedRun(group)
  }

  private async reenqueueSafely(group: string, runId: string): Promise<void> {
    try {
      await this.concurrency.enqueue(group, runId)
    } catch (reenqueueError) {
      this.logger.warn('Failed to re-enqueue run after concurrency handoff failure', {
        concurrencyGroup: group,
        runId,
        error: reenqueueError instanceof Error ? reenqueueError.message : String(reenqueueError),
      })
    }
  }

  private async releaseSafely(group: string, runId: string): Promise<void> {
    try {
      await this.concurrency.release(group, runId)
    } catch (releaseError) {
      this.logger.warn('Failed to release concurrency lock after handoff failure', {
        concurrencyGroup: group,
        runId,
        error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      })
    }
  }

  private async scheduleNextQueuedRun(group: string): Promise<void> {
    const activeAfter = await this.concurrency.getActiveRun(group)
    if (activeAfter !== null) {
      return
    }
    while (true) {
      const nextRunId = await this.concurrency.dequeue(group)
      if (!nextRunId) {
        return
      }
      let nextRun: WorkflowRun | null
      try {
        nextRun = await this.stateStore.getRun(nextRunId)
      } catch (error) {
        await this.reenqueueSafely(group, nextRunId)
        throw error
      }
      if (!nextRun || isTerminal(nextRun.status, 'run') || !this.ownsRun(nextRun)) {
        continue
      }
      let acquired = false
      try {
        acquired = await this.concurrency.acquire(group, nextRun.id)
      } catch (error) {
        let activeOwner: string | null = null
        try {
          activeOwner = await this.concurrency.getActiveRun(group)
        } catch {
          activeOwner = null
        }
        // If acquire committed the lease before throwing a lost acknowledgement,
        // keep ownership on nextRun and let reconcileStrandedConcurrencyGroups
        // dispatch its queued jobs without losing FIFO position or double-scheduling.
        if (activeOwner !== nextRun.id) {
          await this.reenqueueSafely(group, nextRun.id)
        }
        throw error
      }
      if (!acquired) {
        if ((await this.concurrency.getActiveRun(group)) !== nextRun.id) {
          await this.reenqueueSafely(group, nextRun.id)
        }
        return
      }
      try {
        await this.scheduler.scheduleRun(nextRun)
      } catch (error) {
        await this.reenqueueSafely(group, nextRun.id)
        await this.releaseSafely(group, nextRun.id)
        throw error
      }
      return
    }
  }

  private async emitWorkflowAudit(message: string, fields: Record<string, unknown>): Promise<void> {
    if (this.options.documentDatabase) {
      try {
        const ts = Date.now()
        const logId = randomUUID()
        const level = fields.outcome === 'failure' ? 'warn' : 'info'
        const eventFields = { eventId: logId, ...fields }
        const resolved = resolveLogRetention(
          { level, source: 'workflow', fields: eventFields },
          this.options.logRetention,
        )
        const expiresAt = computeLogExpiresAt(ts, resolved.maxAgeMs)
        await this.options.documentDatabase.insertOne('logs', {
          logId,
          timestamp: ts,
          ...(expiresAt !== undefined ? { expiresAt } : {}),
          level,
          message,
          source: 'workflow',
          fields: expiresAt === undefined ? { ...eventFields, retentionUnlimited: true } : eventFields,
        })
        return
      } catch (err) {
        this.logger.warn('Failed to durably persist workflow audit event', {
          event: fields.event,
          runId: fields.runId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    this.logger.info(message, fields)
  }

  private logActivityFailure(error: unknown): void {
    this.logger.warn('Workflow Activity publication failed', { error: error instanceof Error ? error.message : String(error) })
  }

  private async tryActivity(operation: () => Promise<void>): Promise<void> {
    try { await operation() } catch (error) { this.logActivityFailure(error) }
  }

  /** Publish a successful schedule change in the requesting project's namespace. */
  async publishCronChange(id: string, name: string, enabled: boolean, tenantId?: string): Promise<void> {
    const service = this.options.activityService;
    const namespace = tenantId ?? this.options.activityTenantId;
    if (!service || !namespace) { return; }
    await this.tryActivity(async () => {
      await service.execute({
        tenantId: namespace, projectId: this.options.projectId, actorId: 'workflow:' + this.options.projectId,
        actorType: 'machine', permissions: ['activity.publish'],
      }, 'activity.event.publish', {
        source: 'workflow', type: enabled ? 'workflow.cron.enabled' : 'workflow.cron.disabled',
        summary: 'Schedule ' + name + (enabled ? ' enabled' : ' disabled'),
        references: [{ label: name, entityRef: { kind: 'workflow-cron', id } }],
        requestKey: 'workflow:cron:' + randomUUID(),
      });
    });
  }

  private async finishRunActivity(run: WorkflowRun, status: ActivityStatus): Promise<void> {
    const context = this.activityContext(run)
    const service = this.options.activityService
    if (!context || !service || !run.activityId) { return }
    if (status === 'failed') {
      for (const job of run.jobs) {
        for (const step of job.steps) {
          if (step.status === 'failed' && step.activityId) {
            await this.tryActivity(() => this.publishStepActivity(run.id, job.id, step.id, 'failed'))
          }
        }
      }
    }
    if (status === 'cancelled') {
      for (const job of run.jobs) {
        for (const step of job.steps) {
          if (step.status === 'cancelled' && step.activityId) {
            await this.tryActivity(() => this.publishStepActivity(run.id, job.id, step.id, 'cancelled'))
          }
        }
      }
    }
    const current = await service.execute(context, 'activity.read', { id: run.activityId })
    if (current.record.recordType !== 'activity') { return }
    const unknown = status === 'failed' && this.hasUnknownOutcome(run)
    const outcome = 'External outcome unknown. Inspect the external system before explicitly rerunning the workflow from the CLI.'
    const actions = status === 'failed' && !unknown ? ['retry'] as const : []
    if (current.record.status === status && JSON.stringify(current.record.supportedActions) === JSON.stringify(actions)
        && (!unknown || current.record.outcome === outcome)) { return }
    await service.execute(context, 'activity.update', {
      id: run.activityId, expectedVersion: current.record.version, patch: {
        status, progress: this.activityProgress(run), actions: [...actions],
        ...(unknown ? { outcome } : {}),
      },
      requestKey: 'workflow:run:' + run.id + ':' + status + ':projection:' + current.record.version,
    })
  }

  private async reconcileTerminalActivity(run: WorkflowRun): Promise<void> {
    if (!this.options.activityService || !run.activityId || !['success', 'failed', 'cancelled'].includes(run.status)) { return }
    this.pendingActivityProjections.add(run.id)
    try {
      await this.finishRunActivity(run, run.status === 'success' ? 'completed' : run.status === 'cancelled' ? 'cancelled' : 'failed')
      this.pendingActivityProjections.delete(run.id)
    } catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND') {
        this.pendingActivityProjections.delete(run.id)
        return
      }
      this.logActivityFailure(error)
    }
  }

  private hasUnknownOutcome(run: WorkflowRun): boolean {
    return run.jobs.some(job => this.jobHasUnknownOutcome(job))
  }

  private jobHasUnknownOutcome(job: JobRun): boolean {
    return job.steps.some(step => step.error?.details?.['outcome'] === 'unknown'
      || (step.status === 'failed' && step.error?.details?.['terminationReason'] === 'daemon-restart'))
  }

  /** Route the legacy approval endpoint through the same durable decision as other clients. */
  async answerActivityApproval(
    context: ActivityContext, runId: string, jobId: string, stepId: string, action: 'approve' | 'reject',
    data?: Record<string, unknown>, comment?: string,
  ): Promise<boolean> {
    const service = this.options.activityService
    const run = await this.stateStore.getRun(runId)
    if (!run || !this.ownsRun(run)) { throw new Error('Workflow approval is unavailable in this project.') }
    const step = run?.jobs.find(job => job.id === jobId)?.steps.find(item => item.id === stepId)
    if (!service || !step?.approvalInteractionId) { return false }
    const ownerContext = run && this.activityContext(run)
    if (!ownerContext || context.projectId !== ownerContext.projectId || context.tenantId !== ownerContext.tenantId) {
      throw new Error('Workflow approval is unavailable in this project.')
    }
    await service.execute(context, 'activity.interaction.answer', {
      id: step.approvalInteractionId, expectedVersion: 1,
      answer: { action, ...(data ? { data } : {}), ...(comment ? { comment } : {}) },
      requestKey: 'workflow:legacy-approval:' + stepId,
    })
    await this.deliverActivityApprovals(runId)
    return true
  }

  /** Recover parked requests once when the daemon starts. */
  async recoverActivityApprovals(): Promise<void> {
    if (!this.options.activityService) { return }
    for (const id of await this.stateStore.getAllRunIds()) {
      const run = await this.stateStore.getRun(id)
      if (!run || !this.ownsRun(run)) { continue }
      if (run.activityId) {
        const context = this.activityContext(run)
        if (context) { this.activityRunIndex.set(run.activityId, { runId: run.id, tenantId: context.tenantId }) }
      }
      if (run.jobs.some(job => job.steps.some(step => step.status === 'waiting_approval' || !!step.activityReceiptId))) {
        this.pendingActivityApprovals.add(id)
      }
    }
    this.activityIndexReady = true
  }

  /** Pull only this owner's decisions. An ambiguous delivery is never executed again. */
  async deliverActivityApprovals(runId?: string): Promise<void> {
    const service = this.options.activityService
    if (!service || this.activityDeliveryRunning) { return }
    this.activityDeliveryRunning = true
    try {
    for (const id of runId ? [runId] : [...this.pendingActivityApprovals]) {
      const run = await this.stateStore.getRun(id)
      if (!run || !this.ownsRun(run)) { this.pendingActivityApprovals.delete(id); continue }
      let pending = false
      const context = this.activityContext(run)
      if (!context) { this.pendingActivityApprovals.delete(id); continue }
      for (const job of run.jobs) {
        for (const step of job.steps) {
          if (!step.approvalInteractionId) { continue }
          if (step.status === 'waiting_approval') { pending = true }
          await this.tryActivity(async () => {
            const requestId = step.approvalInteractionId!
            const pulled = await service.execute(context, 'activity.interaction.pull', { id: requestId })
            const item = pulled.records[0]
            if (!item) { return }
            pending = true
            const current = await this.stateStore.getRun(id)
            const actual = current?.jobs.find(j => j.id === job.id)?.steps.find(s => s.id === step.id)
            if (!actual) { return }
            const answer = item.answer && typeof item.answer === 'object' && !Array.isArray(item.answer)
              ? item.answer as Record<string, unknown> : { action: item.answer }
            const decision = answer.action
            if (decision !== 'approve' && decision !== 'reject') { return }
            const proven = actual.activityReceiptId === item.id &&
              ((decision === 'approve' && actual.status === 'success' && actual.outputs?.approved === true) ||
               (decision === 'reject' && actual.status === 'failed' && actual.outputs?.approved === false))
            if (proven) {
              await service.execute(context, 'activity.interaction.acknowledge', {
                id: requestId, outcome: 'acknowledged', requestKey: 'workflow:ack:' + item.id,
              })
              return
            }
            if (item.status !== 'pending' || actual.activityReceiptId || actual.status !== 'waiting_approval') {
              await service.execute(context, 'activity.interaction.acknowledge', {
                id: requestId, outcome: 'uncertain', requestKey: 'workflow:uncertain:' + item.id,
              })
              return
            }
            // Persist the execution identity before performing the workflow transition.
            await this.stateStore.updateStep(id, job.id, step.id, draft => { draft.activityReceiptId = item.id })
            await this.resolveApproval(id, job.id, step.id, decision,
              answer.data && typeof answer.data === 'object' && !Array.isArray(answer.data) ? answer.data as Record<string, unknown> : undefined,
              typeof answer.comment === 'string' ? answer.comment : undefined)
            await service.execute(context, 'activity.interaction.acknowledge', {
              id: requestId, outcome: 'acknowledged', requestKey: 'workflow:ack:' + item.id,
            })
          })
        }
      }
      if (!pending) { this.pendingActivityApprovals.delete(id) }
    }
    } finally { this.activityDeliveryRunning = false }
  }

  private controlsRunning = false
  private activityIndexReady = false
  private readonly activityRunIndex = new Map<string, { runId: string; tenantId: string }>()

  private async publishControlState(run: WorkflowRun, status: ActivityStatus, receiptId: string): Promise<void> {
    const context = this.activityContext(run)
    const service = this.options.activityService
    if (!context || !service || !run.activityId) { throw new Error('Workflow Activity is unavailable') }
    const current = await service.execute(context, 'activity.read', { id: run.activityId })
    if (current.record.recordType !== 'activity') { throw new Error('Workflow Activity is unavailable') }
    if (current.record.status === status) { return }
    await service.execute(context, 'activity.update', {
      id: run.activityId, expectedVersion: current.record.version,
      patch: { status, actions: status === 'paused' ? ['resume', 'cancel'] : status === 'running' ? ['pause', 'cancel'] : [] },
      requestKey: 'workflow:control-state:' + receiptId,
    })
  }

  /** Park at the next step boundary. The completed step remains persisted. */
  async parkAtActivityBoundary(runId: string, jobId: string): Promise<boolean> {
    const parked = await this.stateStore.updateRunIfRetrying(runId, run => {
      if (!this.ownsRun(run) || !run.activityControlState || isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find(candidate => candidate.id === jobId)
      if (!job || job.recoveryPending || !['queued', 'running'].includes(job.status)) { return false }
      assertTransition('job', job.status, 'interrupted')
      job.status = 'interrupted'
      job.finishedAt = new Date().toISOString()
      return true
    })
    return parked !== null
  }

  /** Reconcile commands against persisted execution before acknowledging them. */
  async deliverActivityControls(): Promise<void> {
    const service = this.options.activityService
    if (!service || this.controlsRunning) { return }
    this.controlsRunning = true
    try {
      if (!this.activityIndexReady) { await this.recoverActivityApprovals() }
      const contexts = new Map<string, ActivityContext>()
      for (const entry of this.activityRunIndex.values()) {
        const context = this.activityContext({ activityTenantId: entry.tenantId } as WorkflowRun)
        if (context) { contexts.set(context.tenantId, context) }
      }
      for (const context of contexts.values()) {
        let pageToken: string | undefined
        do {
          const page = await service.execute(context, 'activity.control.pull', { ...(pageToken ? { pageToken } : {}) })
          pageToken = page.nextPageToken
          for (const receipt of page.records) {
            const indexed = this.activityRunIndex.get(receipt.activityId)
            if (!indexed || indexed.tenantId !== context.tenantId) { continue }
            const run = { id: indexed.runId }
            try {
              const current = await this.getRun(run.id)
              if (!current) { continue }
              if ((receipt.action === 'pause' || receipt.action === 'cancel' || receipt.action === 'resume')
                  && current.jobs.some(job => job.recoveryPending || job.terminationPending)) {
                await service.execute(context, 'activity.control.acknowledge', {
                  id: receipt.id, outcome: 'rejected', requestKey: 'workflow:control-reject:' + receipt.id,
                })
                continue
              }
              let attemptId: string | undefined
              const action = receipt.action
              if (action === 'pause') {
                if (isTerminal(current.status, 'run')) { throw new Error('Run already finished') }
                const pausedDraft = await this.stateStore.updateRunIfRetrying(run.id, draft => {
                  if (draft.jobs.some(job => job.recoveryPending || job.terminationPending)) { return false }
                  draft.activityControlState = 'paused'
                  draft.activityControlReceiptId = receipt.id
                  return true
                })
                if (!pausedDraft) { throw new Error('Workflow recovery is pending') }
                const paused = await this.getRun(run.id)
                if (!paused || paused.jobs.some(job => job.status === 'running')) { continue }
                await this.publishControlState(paused, 'paused', receipt.id)
              } else if (action === 'resume') {
                if (isTerminal(current.status, 'run')) { throw new Error('Run already finished') }
                if (!current.activityControlState && current.activityControlReceiptId !== receipt.id) { throw new Error('Run is not paused') }
                await this.stateStore.updateRun(run.id, draft => {
                  draft.activityControlState = undefined
                  draft.activityControlReceiptId = receipt.id
                })
                const resumed = await this.getRun(run.id)
                if (!resumed) { throw new Error('Run missing') }
                for (const job of resumed.jobs.filter(job => job.status === 'interrupted')) { await this.resumeActivityJob(run.id, job.id) }
                await this.publishControlState(resumed, 'running', receipt.id)
              } else if (action === 'cancel') {
                if (!isTerminal(current.status, 'run')) {
                  await this.cancelRun(run.id, receipt.id)
                } else if (current.status !== 'cancelled' || current.activityControlReceiptId !== receipt.id) {
                  throw new Error('Run already finished')
                }
                const cancelled = await this.getRun(run.id)
                if (cancelled?.status !== 'cancelled' || cancelled.activityControlReceiptId !== receipt.id) {
                  throw new Error('Cancellation was not committed for this command')
                }
                await this.publishControlState(cancelled, 'cancelled', receipt.id)
              } else if (action === 'retry') {
                if (this.hasUnknownOutcome(current)) {
                  await service.execute(context, 'activity.control.acknowledge', {
                    id: receipt.id, outcome: 'rejected', requestKey: 'workflow:control-reject:' + receipt.id,
                  })
                  continue
                }
                if (current.status !== 'failed') { throw new Error('Run has not failed') }
                const failedStep = current.jobs.flatMap(job => job.steps).find(step => step.status === 'failed')
                const attempt = await this.replayRun(run.id, {
                  controlReceiptId: receipt.id, ...(failedStep ? { fromStepId: failedStep.id } : {}),
                })
                if (!attempt) {
                  await service.execute(context, 'activity.control.acknowledge', {
                    id: receipt.id, outcome: 'rejected', requestKey: 'workflow:control-reject:' + receipt.id,
                  })
                  continue
                }
                const linked = await this.publishRunActivity(attempt)
                if (!linked.activityId) { throw new Error('Retry Activity is unavailable') }
                attemptId = linked.activityId
              } else { throw new Error('Unsupported control') }
              await service.execute(context, 'activity.control.acknowledge', {
                id: receipt.id, outcome: 'acknowledged', requestKey: 'workflow:control-ack:' + receipt.id,
                ...(attemptId ? { attemptId } : {}),
              })
            } catch (error) {
              this.logActivityFailure(error)
              const latest = await this.getRun(run.id)
              if (latest && (latest.jobs.some(job => job.recoveryPending || job.terminationPending)
                  || (isTerminal(latest.status, 'run') && latest.activityControlReceiptId !== receipt.id)) && receipt.action !== 'retry') {
                await service.execute(context, 'activity.control.acknowledge', {
                  id: receipt.id, outcome: 'rejected', requestKey: 'workflow:control-reject:' + receipt.id,
                }).catch(failure => this.logActivityFailure(failure))
              }
            }
          }
        } while (pageToken)
      }
    } finally { this.controlsRunning = false }
  }

  private activityContext(run: WorkflowRun): ActivityContext | undefined {
    const tenantId = run.activityTenantId ?? this.options.activityTenantId;
    if (!tenantId || !this.options.activityService) { return undefined; }
    return {
      tenantId, projectId: this.options.projectId, actorId: 'workflow:' + this.options.projectId,
      actorType: 'machine', permissions: ['activity.read', 'activity.publish', 'activity.update'],
    };
  }

  private async publishRunActivity(run: WorkflowRun): Promise<WorkflowRun> {
    const context = this.activityContext(run);
    const service = this.options.activityService;
    if (!context || !service) { return run; }
    if (run.activityId) {
      this.activityRunIndex.set(run.activityId, { runId: run.id, tenantId: context.tenantId })
      return run
    }
    const activity = await service.execute(context, 'activity.create', {
      source: 'workflow', title: run.name, requestKey: 'workflow:run:' + run.id, actions: ['pause', 'cancel'],
      ...(run.activityParentId ? { parentId: run.activityParentId } : {}),
      references: [{ label: run.name, entityRef: { kind: 'workflow-run', id: run.id } }],
    });
    this.activityRunIndex.set(activity.id, { runId: run.id, tenantId: context.tenantId })
    const updated = await this.stateStore.updateRun(run.id, draft => {
      draft.activityId = activity.id;
      draft.activityTenantId = context.tenantId;
    }) ?? { ...run, activityId: activity.id, activityTenantId: context.tenantId };
    await this.updateRunActivityProgress(updated);
    return updated;
  }

  private activityProgress(run: WorkflowRun) {
    const steps = run.jobs.flatMap(job => job.steps);
    const completed = steps.filter(step => ['success', 'failed', 'skipped'].includes(step.status)).length;
    return { completed, ...(steps.length ? { total: steps.length } : {}), unit: 'steps' };
  }

  private async updateRunActivityProgress(run: WorkflowRun): Promise<void> {
    const previous = this.activityProgressUpdates.get(run.id) ?? Promise.resolve()
    const update = previous.catch(() => {}).then(async () => {
      const current = await this.stateStore.getRun(run.id)
      if (current) { await this.writeRunActivityProgress(current) }
    })
    this.activityProgressUpdates.set(run.id, update)
    try { await update } finally {
      if (this.activityProgressUpdates.get(run.id) === update) { this.activityProgressUpdates.delete(run.id) }
    }
  }

  private async writeRunActivityProgress(run: WorkflowRun): Promise<void> {
    const context = this.activityContext(run);
    const service = this.options.activityService;
    if (!context || !service || !run.activityId) { return; }
    const current = await service.execute(context, 'activity.read', { id: run.activityId });
    if (current.record.recordType !== 'activity' || ['completed', 'failed', 'cancelled'].includes(current.record.status)) { return; }
    const steps = run.jobs.flatMap(job => job.steps);
    const waiting = steps.find(step => step.status === 'waiting_approval' || step.status === 'waiting_child');
    const active = steps.find(step => step.status === 'running');
    const status = current.record.status === 'paused' ? 'paused' : waiting && !active ? 'waiting' : 'running';
    const progress = { ...this.activityProgress(run), message: active?.name ?? waiting?.name ?? 'Preparing next step' };
    if (current.record.status === status && JSON.stringify(current.record.progress) === JSON.stringify(progress)) { return; }
    await service.execute(context, 'activity.update', {
      id: run.activityId, expectedVersion: current.record.version, patch: { status, progress },
      requestKey: 'workflow:progress:' + run.id + ':' + run.eventSequence,
    });
  }

  private async publishStepActivity(runId: string, jobId: string, stepId: string, status: ActivityStatus): Promise<void> {
    try { await this.publishStepActivityOnce(runId, jobId, stepId, status) }
    catch (error) {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'NOT_FOUND') { return }
      throw error
    }
  }

  private async publishStepActivityOnce(runId: string, jobId: string, stepId: string, status: ActivityStatus): Promise<void> {
    const service = this.options.activityService;
    let run = await this.stateStore.getRun(runId);
    if (!service || !run) { return; }
    const context = this.activityContext(run);
    if (!context) { return; }
    if (!run.activityId) { run = await this.publishRunActivity(run); }
    const step = run.jobs.find(job => job.id === jobId)?.steps.find(item => item.id === stepId);
    if (!step || !run.activityId) { return; }
    if (!step.activityId) {
      const activity = await service.execute(context, 'activity.create', {
        source: 'workflow', title: step.name, parentId: run.activityId, requestKey: 'workflow:step:' + step.id,
        references: [{ label: step.name, entityRef: { kind: 'workflow-step', id: step.id } }],
      });
      step.activityId = activity.id;
      await this.stateStore.updateStep(runId, jobId, stepId, draft => { draft.activityId = activity.id; });
    }
    const current = await service.execute(context, 'activity.read', { id: step.activityId });
    if (current.record.recordType !== 'activity' || current.record.status === status) { return; }
    await service.execute(context, 'activity.update', {
      id: step.activityId, expectedVersion: current.record.version, patch: { status },
      requestKey: 'workflow:step:' + step.id + ':' + status + ':' + step.eventSequence,
    });
  }

  private async publishStepProgress(runId: string, jobId: string, stepId: string, status: ActivityStatus): Promise<void> {
    await this.tryActivity(() => this.publishStepActivity(runId, jobId, stepId, status));
    const run = await this.stateStore.getRun(runId);
    if (run) { await this.updateRunActivityProgress(run); }
  }

  private async openActivityApproval(runId: string, jobId: string, stepId: string): Promise<void> {
    const service = this.options.activityService;
    const run = await this.stateStore.getRun(runId);
    if (!service || !run) { return; }
    const context = this.activityContext(run);
    const step = run.jobs.find(job => job.id === jobId)?.steps.find(item => item.id === stepId);
    if (!context || !step?.activityId || step.approvalInteractionId) { return; }
    const request = await service.execute(context, 'activity.interaction.open', {
      activityId: step.activityId, kind: 'form',
      prompt: typeof step.spec.with?.message === 'string' ? step.spec.with.message : step.name,
      inputSchema: { type: 'object', required: ['action'], properties: {
        action: { type: 'string', enum: ['approve', 'reject'] }, comment: { type: 'string' }, data: { type: 'object' },
      } }, ...(step.spec.with?.humanOnly === true ? { humanOnly: true } : {}), requestKey: 'workflow:approval:' + step.id,
    });
    await this.stateStore.updateStep(runId, jobId, stepId, draft => { draft.approvalInteractionId = request.id; });
  }

  async runFromSpec(
    spec: WorkflowSpec,
    input: Omit<CreateRunInput, 'spec'>,
  ): Promise<WorkflowRun> {
    return this.createRun({
      ...input,
      spec,
    })
  }

  async runFromFile(
    filePath: string,
    input: Omit<CreateRunInput, 'spec'>,
  ): Promise<WorkflowRun> {
    const result = await this.loader.fromFile(filePath)
    return this.runFromSpec(result.spec, input)
  }

  async runFromInline(
    spec: unknown,
    input: Omit<CreateRunInput, 'spec'>,
  ): Promise<WorkflowRun> {
    const result = this.loader.fromInline(spec)
    return this.runFromSpec(result.spec, input)
  }

  async getRun(runId: string): Promise<WorkflowRun | null> {
    return this.stateStore.getRun(runId)
  }

  /** Track an execution owned by this daemon so cancellation can join its cleanup. */
  async trackLocalShellExecution(runId: string): Promise<{ signal: AbortSignal; finish: () => void }> {
    if (this.cancellations.has(runId)) {
      return { signal: AbortSignal.abort(), finish: () => {} }
    }

    const controller = new AbortController()
    let resolveFinished!: () => void
    const finished = new Promise<void>((resolve) => { resolveFinished = resolve })
    const execution = { controller, finished }
    const executions = this.localShellExecutions.get(runId) ?? new Set<ActiveShellExecution>()
    executions.add(execution)
    this.localShellExecutions.set(runId, executions)
    const finish = () => {
      if (executions.delete(execution) && executions.size === 0) {
        this.localShellExecutions.delete(runId)
      }
      resolveFinished()
    }

    try {
      const run = await this.getRun(runId)
      if (!run || isTerminal(run.status, 'run')) {
        controller.abort()
        finish()
      }
      return { signal: controller.signal, finish }
    } catch (error) {
      finish()
      throw error
    }
  }

  /**
   * Signal local shell executors immediately, before callers perform a state
   * read that may be serialized behind an in-flight identity write. This only
   * stops local work; `cancelRun` remains responsible for persisting the
   * terminal state before cancellation is considered complete.
   */
  signalLocalShellCancellation(runId: string): void {
    for (const execution of this.localShellExecutions.get(runId) ?? []) {
      execution.controller.abort()
    }
  }

  async cancelRun(runId: string, receiptId?: string): Promise<WorkflowOperationResult> {
    this.signalLocalShellCancellation(runId)
    const pending = this.cancellations.get(runId)
    if (pending) { return pending }

    const cancellation = this.cancelRunOnce(runId, receiptId)
    this.cancellations.set(runId, cancellation)
    try {
      return await cancellation
    } finally {
      this.cancellations.delete(runId)
    }
  }

  private async cancelRunOnce(runId: string, receiptId?: string): Promise<WorkflowOperationResult> {
    const ancillaryFailures: WorkflowAncillaryFailure[] = []
    const run = await this.getRun(runId)
    if (!run || this.stateStore.isHistoricalRun(run) || isTerminal(run.status, 'run')) {
      return { ancillaryFailures }
    }

    const executions = [...(this.localShellExecutions.get(runId) ?? [])]
    for (const execution of executions) {
      execution.controller.abort()
    }
    await Promise.all(executions.map((execution) => execution.finished))

    let cancelledRun: WorkflowRun | null = null
    try {
      cancelledRun = await this.transitionRunTerminal(runId, 'cancelled', (draft) => {
        if (draft.jobs.some(job => job.recoveryPending || job.terminationPending)) {
          throw new Error('Workflow recovery is pending; wait for process termination before cancelling')
        }
        if (receiptId) { draft.activityControlReceiptId = receiptId }
        draft.finishedAt = new Date().toISOString()
        for (const job of draft.jobs) {
          // Clear any pending durable retry intent even if the job is already in failed state.
          job.retryIntent = undefined
          // Keep the run, jobs, and steps terminal in the same durable write.
          if (!isTerminal(job.status, 'job')) {
            assertTransition('job', job.status, 'cancelled')
            job.status = 'cancelled'
            job.finishedAt = draft.finishedAt
            job.eventSequence = draft.eventSequence
          }
          for (const step of job.steps) {
            if (!isTerminal(step.status, 'step')) {
              assertTransition('step', step.status, 'cancelled')
              step.status = 'cancelled'
              step.finishedAt = draft.finishedAt
              step.eventSequence = draft.eventSequence
            }
          }
        }
      })
    } catch (error) {
      // A concurrent completion may have already finalized this run.
      if (error instanceof IllegalStateTransitionError) {
        const latest = await this.getRun(runId)
        if (!latest || isTerminal(latest.status, 'run')) {
          return { ancillaryFailures }
        }
      }
      throw error
    }

    if (cancelledRun) {
      await this.runAncillaryOperation(runId, '', 'concurrency.release', () => this.releaseConcurrencyAndScheduleNext(cancelledRun), ancillaryFailures)
    }

    // Track workflow cancellation
    await this.runAncillaryOperation(runId, '', 'analytics.run.cancelled', async () => {
      await this.analytics?.track('workflow.run.cancelled', {
        runId, name: run.name, reason: 'cancelled by parent workflow',
      })
    }, ancillaryFailures)

    await this.runAncillaryOperation(runId, '', 'event.publish.run.cancelled', () => this.publishEvent({
      type: EVENT_NAMES.run.cancelled,
      runId,
      payload: { reason: 'cancelled by parent workflow' },
    }), ancillaryFailures)

    // Invocation links are persisted on child trigger metadata, so cancellation
    // survives worker/daemon restarts and naturally cascades through descendants.
    const descendants = await this.findChildRuns(runId)
    // A child may already be cancelled while still stopping its own descendants.
    // Joining its in-flight operation keeps parent confirmation behind that cleanup.
    const childResults = await Promise.all(descendants.map((child) => this.cancelRun(child.id)))
    ancillaryFailures.push(...childResults.flatMap((result) => result.ancillaryFailures))
    await this.runAncillaryOperation(runId, '', 'workflow.child.reconcile', async () => {
      await this.reconcileChildInvocation(runId)
    }, ancillaryFailures)
    return { ancillaryFailures }
  }

  /**
   * Reconcile all persisted parent/child links. This is deliberately engine-side
   * instead of a worker-local polling task: it is safe to call after a daemon
   * restart and is idempotent when several reconciliations race.
   */
  async reconcileChildInvocations(): Promise<number> {
    const runs = (await this.listStoredRuns()).filter((run) => this.ownsRun(run))
    let reconciled = 0

    for (const parent of runs) {
      for (const job of parent.jobs) {
        for (const step of job.steps) {
          const childRunId = step.metadata?.['childRunId']
          const parentCancelled = parent.status === 'cancelled'
          if (typeof childRunId !== 'string' || (step.status !== 'waiting_child' && !parentCancelled)) {continue}

          const child = await this.getRun(childRunId)
          if (child && !this.ownsRun(child)) { continue }
          if (parentCancelled) {
            if (child && !isTerminal(child.status, 'run')) {
              await this.cancelRun(child.id)
              reconciled++
            }
            continue
          }
          if (!child) {
            await this.failChildInvocation(parent.id, job.id, step.id, childRunId, 'not found')
            reconciled++
            continue
          }
          if (!['success', 'failed', 'cancelled', 'skipped', 'dlq'].includes(child.status)) {
            continue
          }
          if (child.status === 'success') {
            const outputs = this.childResultEnvelope(child)
            await this.finishChildInvocation(parent.id, job.id, step.id, childRunId, outputs)
          } else {
            await this.failChildInvocation(parent.id, job.id, step.id, child.id, child.status)
          }
          reconciled++
        }
      }
    }
    return reconciled
  }

  /** Run reconciliation on terminal-child events; startup calls it once too. */
  async reconcileChildInvocation(childRunId: string): Promise<number> {
    const parents = (await this.listStoredRuns()).filter((run) =>
      this.ownsRun(run) && run.jobs.some((job) => job.steps.some((step) =>
        (step.status === 'waiting_child' || run.status === 'cancelled')
          && step.metadata?.['childRunId'] === childRunId,
      )),
    )
    if (parents.length === 0) {return 0}
    return this.reconcileChildInvocations()
  }

  private childResultEnvelope(child: WorkflowRun): Record<string, unknown> {
    const stepIdCounts = new Map<string, number>()
    const jobOutputs: Record<string, { outputs: Record<string, unknown> }> = {}
    for (const job of child.jobs) {
      if (job.status === 'success') {
        jobOutputs[job.jobName] = { outputs: (job.outputs ?? {}) as Record<string, unknown> }
      }
      for (const step of job.steps) {
        if (step.status === 'success' && step.spec.id && step.outputs) {
          stepIdCounts.set(step.spec.id, (stepIdCounts.get(step.spec.id) ?? 0) + 1)
        }
      }
    }
    const stepOutputs: Record<string, Record<string, unknown>> = {}
    for (const job of child.jobs) {
      for (const step of job.steps) {
        if (
          step.status === 'success' &&
          step.spec.id &&
          step.outputs &&
          stepIdCounts.get(step.spec.id) === 1
        ) {
          stepOutputs[step.spec.id] = step.outputs
        }
      }
    }
    return {
      runId: child.id,
      status: child.status,
      outputs: Object.keys(child.result?.outputs ?? {}).length > 0
        ? child.result?.outputs
        : stepOutputs,
      jobs: jobOutputs,
      artifacts: child.artifacts ?? [],
    }
  }

  private resolveDeclaredOutputs(run: WorkflowRun): Record<string, unknown> {
    const declarations = run.metadata?.outputDeclarations
    if (!declarations) {return {}}
    const context = this.buildExpressionContext(run)
    return Object.fromEntries(Object.entries(declarations).map(([name, declaration]) => {
      const source = declaration && typeof declaration === 'object'
        ? (declaration as { source?: unknown }).source
        : undefined
      return [name, typeof source === 'string' ? resolveExpression(source, context) : undefined]
    }))
  }

  private async failChildInvocation(
    parentRunId: string,
    parentJobId: string,
    parentStepId: string,
    childRunId: string,
    childStatus: string,
  ): Promise<void> {
    await this.finishChildInvocation(parentRunId, parentJobId, parentStepId, childRunId, {
      runId: childRunId, status: childStatus,
    }, `Child workflow ${childStatus} (run ${childRunId})`)
  }

  private async finishChildInvocation(
    runId: string, jobId: string, stepId: string, childId: string, outputs: Record<string, unknown>, error?: string,
  ): Promise<void> {
    const updated = await this.stateStore.updateRunIfRetrying(runId, (run) => {
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      const step = job?.steps.find((candidate) => candidate.id === stepId)
      if (isTerminal(run.status, 'run') || !job || job.status !== 'waiting_child' || !step
          || step.status !== 'waiting_child' || step.metadata?.['childRunId'] !== childId) { return false }
      const now = new Date().toISOString()
      step.status = error ? 'failed' : 'success'
      step.outputs = outputs
      step.finishedAt = now
      step.eventSequence = run.eventSequence
      if (error) {
        step.error = { message: error }
        job.status = 'failed'
        job.error = { message: error }
        job.finishedAt = now
        job.attempt++
        job.retryIntent = undefined
      } else {
        job.status = 'queued'
        job.finishedAt = undefined
        job.startedAt = undefined
      }
      job.executionOwnerId = undefined
      job.eventSequence = run.eventSequence
      return true
    })
    if (!updated) { return }
    const job = updated.jobs.find((candidate) => candidate.id === jobId)!
    await this.tryActivity(() => this.publishStepProgress(runId, jobId, stepId, error ? 'failed' : 'completed'))
    await this.tryActivity(() => this.publishEvent({
      type: error ? EVENT_NAMES.step.failed : EVENT_NAMES.step.succeeded, runId, jobId, stepId,
      payload: error ? { error } : { outputs },
    }, updated.eventSequence))
    if (error) {
      await this.cancelDownstreamJobs(runId, job.jobName, error)
      await this.checkRunCompletion(runId, jobId)
    } else {
      await this.scheduler.enqueueJob(runId, job, job.priority ?? 'normal')
    }
  }

  private async listStoredRuns(): Promise<WorkflowRun[]> {
    const runIds = await this.stateStore.getAllRunIds()
    // Cache sorted-set adapters are permitted to retain duplicate members on
    // repeated saveRun calls. Reconciliation must be exactly-once per durable
    // run record even when event/index delivery is at-least-once.
    const runs = await Promise.all([...new Set(runIds)].map((id) => this.getRun(id)))
    return runs.filter((run): run is WorkflowRun => run !== null)
  }

  private async findChildRuns(parentRunId: string): Promise<WorkflowRun[]> {
    return (await this.listStoredRuns()).filter((run) =>
      run.trigger.parentRunId === parentRunId || run.metadata?.parentRunId === parentRunId,
    )
  }

  /**
   * Mark job as failed and optionally schedule retry.
   * Implements exponential/linear backoff retry logic.
   */
  async markJobFailed(
    runId: string,
    jobId: string,
    error: Error & { code?: string; hint?: string; details?: Record<string, unknown>; diagnostics?: unknown[] },
    failure?: ClassifiedFailure,
    policyOverride?: false | { max: number; backoff?: 'exp' | 'lin'; initialIntervalMs?: number; maxIntervalMs?: number; on?: string[] },
    failedStepId?: string,
  ): Promise<WorkflowOperationResult> {
    if (!(await this.assertJobExecutionLease(runId, jobId, true))) { return { ancillaryFailures: [] } }
    const ancillaryFailures: WorkflowAncillaryFailure[] = []
    const classified = failure ?? classifyFailure(error, { source: 'execution', phase: 'response' })
    const retryConfig: RetryPolicyConfig | undefined = policyOverride !== undefined && typeof policyOverride !== 'boolean'
      ? {
          maxAttempts: policyOverride.max + 1,
          retryOn: (policyOverride.on ?? ['command', 'network', 'timeout', 'rate_limit', 'server', 'infrastructure']) as RetryPolicyConfig['retryOn'],
          initialDelayMs: policyOverride.initialIntervalMs ?? 1000,
          backoff: policyOverride.backoff === 'lin' ? 'linear' : 'exponential',
          maxDelayMs: policyOverride.maxIntervalMs ?? 30_000,
          respectRetryAfter: true,
          requireIdempotencyForUnsafeFailures: true,
        }
      : undefined
    const retryDecisionForAttempt = (attempt: number): ReturnType<typeof decideRetry> => policyOverride === false
      ? { retry: false, reason: 'policy_denied', delayMs: 0 }
      : retryConfig ? decideRetry({ failure: classified, attempt, policy: retryConfig }) : decideRetry({ failure: classified, attempt })
    const outcome: { job: JobRun | null; runFound: boolean; retryDecision: ReturnType<typeof decideRetry> } = {
      job: null, runFound: false, retryDecision: { retry: false, reason: 'policy_denied', delayMs: 0 },
    }
    await this.stateStore.updateRunIfRetrying(runId, (draft) => {
      outcome.runFound = true
      if (isTerminal(draft.status, 'run')) { return false }
      const current = draft.jobs.find((candidate) => candidate.id === jobId)
      if (!this.canWriteJobExecution(current) || !current || isTerminal(current.status, 'job')) { return false }
      assertTransition('job', current.status, 'failed')
      const attempt = current.attempt || 0
      const stepMayStillBeRunning = this.options.documentDatabase && current.steps.some((step) => step.status === 'running')
      outcome.retryDecision = stepMayStillBeRunning
        ? { retry: false, reason: 'policy_denied', delayMs: 0 }
        : retryDecisionForAttempt(attempt)
      current.error = {
        message: error.message,
        code: error.code,
        hint: error.hint,
        details: error.details,
        diagnostics: error.diagnostics,
        stack: error.stack,
        timestamp: new Date().toISOString(),
      }
      current.status = 'failed'
      current.finishedAt = new Date().toISOString()
      current.attempt = attempt + 1
      const { retry, delayMs } = outcome.retryDecision
      current.retryIntent = retry && this.options.documentDatabase ? {
        attempt: current.attempt, dueAt: Date.now() + Math.ceil(delayMs), state: 'pending',
        ...(failedStepId && current.steps.some((step) => step.id === failedStepId && step.status === 'failed')
          ? { failedStepId } : {}),
      } : undefined
      current.eventSequence = draft.eventSequence
      outcome.job = current
      return true
    })
    if (!outcome.job) {
      this.logger.warn(
        outcome.runFound ? 'Cannot mark job as failed: job not found' : 'Cannot mark job as failed: run not found',
        { runId, jobId },
      )
      return { ancillaryFailures }
    }
    const job = outcome.job
    const retryDecision = outcome.retryDecision

    // Check if should retry
    if (retryDecision.retry) {
      const backoffMs = retryDecision.delayMs
      const expectedAttempt = job.attempt
      // Re-queue job after backoff.
      const retryWhenAdmitted = async (): Promise<void> => {
        await this.runAncillaryOperation(runId, jobId, 'scheduler.retry', async () => {
          const retry: { job: JobRun | null } = { job: null }
          const reset = () => this.stateStore.updateRunIfRetrying(runId, (draft) => {
            if (!this.ownsRun(draft) || isTerminal(draft.status, 'run')) { return false }
            const current = draft.jobs.find((candidate) => candidate.id === jobId)
            if (!current || current.recoveryPending || this.jobHasUnknownOutcome(current)
                || current.status !== 'failed' || current.attempt !== expectedAttempt) { return false }
            assertTransition('job', current.status, 'queued')
            current.status = 'queued'
            current.error = undefined
            current.startedAt = undefined
            current.finishedAt = undefined
            current.eventSequence = draft.eventSequence
            retry.job = current
            return true
          })
          const admission = this.options.projectAdmission
          try {
            if (admission) { await admission.admit(reset) }
            else { await reset() }
          } catch (error) {
            if (admission?.isUnavailable(error)) { return }
            if (admission?.isTransientlyUnavailable?.(error)) {
              if (this.disposing) { return }
              const run = await this.stateStore.getRun(runId)
              if (!run || !this.ownsRun(run) || isTerminal(run.status, 'run')) { return }
              const current = run.jobs.find((candidate) => candidate.id === jobId)
              if (current?.status === 'failed' && current.attempt === expectedAttempt && !this.disposing) {
                this.scheduleRetry(1000, retryWhenAdmitted)
              }
              return
            }
            throw error
          }
          if (!retry.job) {
            this.logger.info('Dropping stale job retry: run/job attempt is no longer active', {
              runId, jobId, expectedAttempt,
            })
            return
          }
          const updatedJob = retry.job
          await this.scheduler.enqueueJob(runId, updatedJob, updatedJob.priority ?? 'normal')
          this.logger.info('Job re-queued for retry', { runId, jobId })
        }, ancillaryFailures)
      }
      if (!this.options.documentDatabase) { this.scheduleRetry(backoffMs, retryWhenAdmitted) }

      this.logger.error('Job failed', error, { runId, jobId, attempt: job.attempt || 0 })
      await this.runAncillaryOperation(runId, jobId, 'analytics.job.failed', async () => {
        await this.analytics?.track('workflow.job.failed', {
          runId, jobId, jobName: job.jobName, attempt: job.attempt || 0,
          errorMessage: error.message, willRetry: true, failureKind: classified.kind, failureCode: classified.code,
        })
      }, ancillaryFailures)
      await this.runAncillaryOperation(runId, jobId, 'event.publish.job.failed', () => this.publishEvent({
        type: EVENT_NAMES.job.failed,
        runId,
        jobId,
        payload: { jobName: job.jobName, error: error.message, attempt: job.attempt || 0 },
      }), ancillaryFailures)
      this.logger.info('Scheduling job retry', { runId, jobId, attempt: job.attempt || 0, backoffMs })
    } else {
      await this.checkRunCompletion(runId, jobId, ancillaryFailures)
      this.logger.error('Job failed', error, { runId, jobId, attempt: job.attempt || 0 })
      await this.runAncillaryOperation(runId, jobId, 'analytics.job.failed', async () => {
        await this.analytics?.track('workflow.job.failed', {
          runId, jobId, jobName: job.jobName, attempt: job.attempt || 0,
          errorMessage: error.message, willRetry: false, failureKind: classified.kind, failureCode: classified.code,
        })
      }, ancillaryFailures)
      await this.runAncillaryOperation(runId, jobId, 'event.publish.job.failed', () => this.publishEvent({
        type: EVENT_NAMES.job.failed,
        runId,
        jobId,
        payload: { jobName: job.jobName, error: error.message, attempt: job.attempt || 0 },
      }), ancillaryFailures)
      let cancelledJobs: Array<{ jobId: string; jobName: string; reason: string }> = []
      await this.runAncillaryOperation(runId, jobId, 'workflow.jobs.cancel-downstream', async () => {
        cancelledJobs = await this.cancelDownstreamJobs(runId, job.jobName, `upstream job "${job.jobName}" failed`)
      }, ancillaryFailures)
      for (const cancelledJob of cancelledJobs) {
        await this.runAncillaryOperation(runId, cancelledJob.jobId, 'event.publish.job.cancelled', () => this.publishEvent({
          type: EVENT_NAMES.job.cancelled,
          runId,
          jobId: cancelledJob.jobId,
          payload: { jobName: cancelledJob.jobName, reason: cancelledJob.reason },
        }), ancillaryFailures)
      }
      await this.runAncillaryOperation(runId, jobId, 'cache.dead-letter.set', () => this.deadLetterJob(runId, jobId, error), ancillaryFailures)
    }
    return { ancillaryFailures }
  }

  /**
   * Recursively cancel jobs blocked on a failed/cancelled upstream job, so the
   * DAG does not leave dependents stuck in 'queued'. Cancellation cascades:
   * a cancelled job also cancels its own dependents.
   */
  private async cancelDownstreamJobs(
    runId: string,
    failedJobName: string,
    reason: string,
  ): Promise<Array<{ jobId: string; jobName: string; reason: string }>> {
    const cancelled = await this.stateStore.resolveBlockedJobs(runId, failedJobName, { outcome: 'failure', reason })
    return cancelled.map((job) => ({ jobId: job.id, jobName: job.jobName, reason }))
  }

  /**
   * Mark job as interrupted (e.g., during graceful shutdown).
   * Interrupted jobs will be retried on next daemon startup.
   */
  async markJobInterrupted(runId: string, jobId: string): Promise<void> {
    if (!(await this.assertJobExecutionLease(runId, jobId, true))) { return }
    let interrupted = false
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (!this.canWriteJobExecution(job) || !job || isTerminal(job.status, 'job')) { return false }
      assertTransition('job', job.status, 'interrupted')
      job.status = 'interrupted'
      job.finishedAt = new Date().toISOString()
      job.eventSequence = run.eventSequence
      interrupted = true
      return true
    })

    if (interrupted) { this.logger.warn('Job interrupted', { runId, jobId }) }
  }

  /**
   * Mark job as started (running).
   */
  async markJobStarted(
    runId: string, jobId: string, retryAttempt?: number, continuationSequence?: number,
    queuedSequence?: number,
    onStarted?: (job: JobRun) => void,
  ): Promise<boolean | void> {
    let concurrencyGroup: string | undefined
    if (this.options.documentDatabase) {
      await this.stateStore.writeDaemonOwnerLease(this.instanceId)
      const preRun = await this.stateStore.getRun(runId)
      if (!preRun || !this.ownsRun(preRun) || preRun.activityControlState || isTerminal(preRun.status, 'run')) {
        return false
      }
      concurrencyGroup = preRun.metadata?.concurrencyGroup
      if (concurrencyGroup) {
        const activeOwner = await this.concurrency.getActiveRun(concurrencyGroup)
        if (activeOwner !== runId) {
          return false
        }
      }
    }
    let startedJob: JobRun | null = null
    interface JobStartRollbackSnapshot {
      previousJobStatus: JobRun['status']
      previousJobStartedAt: string | undefined
      previousJobEventSequence: number
      previousJobExecutionOwnerId: string | undefined
      previousJobError: JobRun['error']
      previousJobFinishedAt: string | undefined
      previousRetryIntent: JobRun['retryIntent'] | undefined
      previousFailedStep: StepRun | undefined
      previousStepStatuses: Array<[string, StepRun['status']]>
      claimedEventSequence: number
      runTransitionedFromQueued: boolean
    }
    const rollbackBox: { snapshot: JobStartRollbackSnapshot | null } = { snapshot: null }
    const persistStart = () => this.stateStore.updateRunIfRetrying(runId, (run) => {
      startedJob = null
      rollbackBox.snapshot = null
      if (!this.ownsRun(run) || run.activityControlState || isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      // Gate skip re-enqueues the current running job so its loop can continue
      // from the updated snapshot. Keep that existing running→running path,
      // while refusing to start work after cancellation terminalizes the run.
      if (!job || job.blocked || job.recoveryPending || this.jobHasUnknownOutcome(job)) { return false }
      if (this.options.documentDatabase && job.status === 'queued' && queuedSequence !== undefined
          && queuedSequence !== job.eventSequence) { return false }
      const snapshot: JobStartRollbackSnapshot = {
        previousJobStatus: job.status,
        previousJobStartedAt: job.startedAt,
        previousJobEventSequence: job.eventSequence,
        previousJobExecutionOwnerId: job.executionOwnerId,
        previousJobError: job.error ? structuredClone(job.error) : undefined,
        previousJobFinishedAt: job.finishedAt,
        previousRetryIntent: job.retryIntent ? structuredClone(job.retryIntent) : undefined,
        previousFailedStep: undefined,
        previousStepStatuses: job.steps.map((step) => [step.id, step.status]),
        claimedEventSequence: run.eventSequence,
        runTransitionedFromQueued: false,
      }
      if (retryAttempt !== undefined) {
        if (!this.options.documentDatabase || !hasPendingWorkflowRetry(job)
            || job.retryIntent.attempt !== retryAttempt || job.retryIntent.dueAt > Date.now()) { return false }
        const intent = job.retryIntent
        if (intent.failedStepId) {
          const step = job.steps.find((candidate) => candidate.id === intent.failedStepId)
          if (!step || step.status !== 'failed') { return false }
          snapshot.previousFailedStep = structuredClone(step)
          // Reopen only the step that failed this attempt. Earlier successes and
          // their outputs remain available to the retry.
          step.status = 'queued'
          step.startedAt = undefined
          step.finishedAt = undefined
          step.durationMs = undefined
          step.error = undefined
          step.outputs = undefined
          step.processIdentity = undefined
          step.eventSequence = run.eventSequence
        }
        assertTransition('job', job.status, 'queued')
        job.status = 'queued'
        intent.state = 'started'
        intent.ownerInstanceId = this.instanceId
        job.error = undefined
        job.finishedAt = undefined
      } else if (job.status !== 'queued' && job.status !== 'running') {
        return false
      } else if (job.status === 'running' && (this.options.documentDatabase || job.retryIntent?.state === 'started')) {
        if (continuationSequence !== job.eventSequence) { return false }
        job.eventSequence = run.eventSequence
      }

      const startedAt = new Date().toISOString()
      if (job.status === 'queued') {
        assertTransition('job', job.status, 'running')
        job.status = 'running'
        job.startedAt = startedAt
        job.eventSequence = run.eventSequence
      }
      if (job.retryIntent?.state === 'started') {
        // A resumed approval, child or activity may be claimed by a new daemon.
        job.retryIntent.ownerInstanceId = this.instanceId
      }
      if (this.options.documentDatabase) { job.executionOwnerId = this.instanceId }
      startedJob = job
      if (run.status === 'queued') {
        assertTransition('run', run.status, 'running')
        run.status = 'running'
        run.startedAt ??= startedAt
        snapshot.runTransitionedFromQueued = true
      }
      rollbackBox.snapshot = snapshot
      return true
    })
    const admission = this.options.projectAdmission
    try {
      if (admission) { await admission.admit(persistStart) }
      else { await persistStart() }
    } catch (error) {
      if (admission?.isUnavailable(error) || (error instanceof WorkflowRunConflictError
          && (retryAttempt !== undefined || queuedSequence !== undefined || continuationSequence !== undefined))) {
        return false
      }
      throw error
    }
    if (!startedJob) { return false }
    if (this.options.documentDatabase && concurrencyGroup) {
      const rollbackFailedStart = async (): Promise<void> => {
        const snapshot = rollbackBox.snapshot
        if (snapshot) {
          await this.stateStore.updateRunIfRetrying(runId, (run) => {
            const candidateJob = run.jobs.find((candidate) => candidate.id === jobId)
            if (
              !candidateJob
              || candidateJob.status !== 'running'
              || candidateJob.executionOwnerId !== this.instanceId
              || candidateJob.eventSequence !== snapshot.claimedEventSequence
            ) {
              return false
            }
            const expectedStepStatuses = new Map(snapshot.previousStepStatuses)
            const stepsUnmodified =
              candidateJob.steps.length === expectedStepStatuses.size
              && candidateJob.steps.every((step) => {
                if (snapshot.previousFailedStep && step.id === snapshot.previousFailedStep.id) {
                  return (
                    step.status === 'queued'
                    && step.eventSequence === snapshot.claimedEventSequence
                  )
                }
                return expectedStepStatuses.get(step.id) === step.status
              })
            if (!stepsUnmodified) {
              return false
            }
            if (candidateJob.status !== snapshot.previousJobStatus) {
              assertTransition('job', candidateJob.status, snapshot.previousJobStatus)
              candidateJob.status = snapshot.previousJobStatus
            }
            candidateJob.executionOwnerId = snapshot.previousJobExecutionOwnerId
            candidateJob.startedAt = snapshot.previousJobStartedAt
            candidateJob.finishedAt = snapshot.previousJobFinishedAt
            candidateJob.error = snapshot.previousJobError ? structuredClone(snapshot.previousJobError) : undefined
            candidateJob.eventSequence = snapshot.previousJobEventSequence
            candidateJob.retryIntent = snapshot.previousRetryIntent
              ? structuredClone(snapshot.previousRetryIntent)
              : undefined
            if (snapshot.previousFailedStep) {
              const stepIdx = candidateJob.steps.findIndex((step) => step.id === snapshot.previousFailedStep!.id)
              if (stepIdx !== -1) {
                candidateJob.steps[stepIdx] = structuredClone(snapshot.previousFailedStep)
              }
            }
            if (
              snapshot.runTransitionedFromQueued
              && run.status === 'running'
              && run.jobs.every((candidate) =>
                candidate.status === 'queued'
                || candidate.status === 'cancelled'
                || candidate.status === 'skipped',
              )
            ) {
              assertTransition('run', run.status, 'queued', { allowReset: true })
              run.status = 'queued'
              run.startedAt = undefined
            }
            return true
          })
        }
        this.activeConcurrencyRuns.delete(runId)
      }
      // Fence against ownership loss between the preliminary getActiveRun check
      // and durable persistence of job.status = 'running'.
      let stillOwnsLease: boolean
      try {
        stillOwnsLease = await this.concurrency.refreshExisting(concurrencyGroup, runId)
      } catch (error) {
        try {
          await rollbackFailedStart()
        } catch (rollbackError) {
          this.activeConcurrencyRuns.delete(runId)
          this.logger.warn('Failed to roll back job start after concurrency lease refresh error', {
            runId,
            jobId,
            concurrencyGroup,
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          })
        }
        throw error
      }
      if (!stillOwnsLease) {
        await rollbackFailedStart()
        return false
      }
    }
    if (concurrencyGroup) {
      this.activeConcurrencyRuns.set(runId, concurrencyGroup)
    }
    const job = startedJob as JobRun
    onStarted?.(job)

    this.logger.info('Job started', { runId, jobId })

    // Track job start
    this.analytics?.track('workflow.job.started', {
      runId,
      jobId,
      jobName: job?.jobName,
      stepCount: job?.steps.length ?? 0,
    }).catch(() => {})

    await this.tryActivity(() => this.publishEvent({
      type: EVENT_NAMES.job.started,
      runId,
      jobId,
      payload: { jobName: job?.jobName },
    }, job.eventSequence))
    return true
  }

  /**
   * Cascade downstream blocked jobs to cancelled after an externally settled
   * job failure (e.g., `builtin:wait-event` timeout) and re-evaluate run
   * completion so the run finishes terminally and releases concurrency (`V3-07`).
   */
  async reconcileFailedJobOutcome(
    runId: string,
    jobId: string,
    jobName: string,
    reason: string,
  ): Promise<void> {
    await this.cancelDownstreamJobs(runId, jobName, reason)
    const ancillaryFailures: WorkflowAncillaryFailure[] = []
    await this.checkRunCompletion(runId, jobId, ancillaryFailures)
    const concurrencyFailure = ancillaryFailures.find((failure) => failure.operation === 'concurrency.release')
    if (concurrencyFailure) {
      throw new Error(concurrencyFailure.message)
    }
  }

  /**
   * Idempotently re-evaluate run completion after an externally recovered job
   * settlement (`P0-5-D`).
   */
  async reconcileCompletedJobOutcome(runId: string, jobId: string): Promise<void> {
    const ancillaryFailures: WorkflowAncillaryFailure[] = []
    await this.checkRunCompletion(runId, jobId, ancillaryFailures)
    const concurrencyFailure = ancillaryFailures.find((failure) => failure.operation === 'concurrency.release')
    if (concurrencyFailure) {
      throw new Error(concurrencyFailure.message)
    }
  }

  /**
   * Idempotently ensure a terminal run has released its concurrency lock and
   * scheduled the next queued run (`P0-5-D`, `V3-07`).
   */
  async ensureConcurrencyReleased(runId: string): Promise<void> {
    const run = await this.getRun(runId)
    if (!run || !isTerminal(run.status, 'run')) {
      return
    }
    await this.releaseConcurrencyAndScheduleNext(run)
  }

  /**
   * Re-acquire or refresh the concurrency group lease for a non-terminal run
   * resuming from a parked wait (`V2-01-C`).
   */
  async ensureConcurrencyLease(runId: string): Promise<boolean> {
    const run = await this.getRun(runId)
    if (!run || isTerminal(run.status, 'run')) {
      return false
    }
    const group = run.metadata?.concurrencyGroup
    if (!group) {
      return true
    }
    if (await this.concurrency.refresh(group, run.id)) {
      this.activeConcurrencyRuns.set(run.id, group)
      return true
    }
    const activeOwner = await this.concurrency.getActiveRun(group)
    if (activeOwner !== null && activeOwner !== run.id) {
      return false
    }
    const acquired = await this.concurrency.acquire(group, run.id)
    if (acquired) {
      this.activeConcurrencyRuns.set(run.id, group)
    }
    return acquired
  }

  /**
   * Mark job as completed successfully.
   */
  async markJobCompleted(runId: string, jobId: string): Promise<WorkflowOperationResult> {
    if (!(await this.assertJobExecutionLease(runId, jobId, true))) { return { ancillaryFailures: [] } }
    const ancillaryFailures: WorkflowAncillaryFailure[] = []
    const outcome: { job: JobRun | null } = { job: null }
    await this.stateStore.updateRunIfRetrying(runId, (draft) => {
      if (isTerminal(draft.status, 'run')) { return false }
      const current = draft.jobs.find((candidate) => candidate.id === jobId)
      if (!this.canWriteJobExecution(current) || !current || isTerminal(current.status, 'job')) { return false }
      assertTransition('job', current.status, 'success')
      current.status = 'success'
      if (this.options.documentDatabase) { current.attempt = (current.attempt || 0) + 1 }
      current.finishedAt = new Date().toISOString()
      current.eventSequence = draft.eventSequence
      outcome.job = current
      return true
    })
    if (!outcome.job) { return { ancillaryFailures } }
    const job = outcome.job
    const startTime = job?.startedAt ? new Date(job.startedAt).getTime() : Date.now()
    const duration = Date.now() - startTime
    const dispatch = { jobs: [] as JobRun[], skipped: [] as JobRun[] }
    if (job?.jobName) {
      const run = await this.stateStore.getRun(runId)
      await this.persistSuccessfulDependents(runId, job, run, dispatch)
    }

    await this.checkRunCompletion(runId, jobId, ancillaryFailures)

    this.logger.info('Job completed successfully', { runId, jobId })
    await this.runAncillaryOperation(runId, jobId, 'analytics.job.completed', async () => {
      await this.analytics?.track('workflow.job.completed', {
        runId, jobId, jobName: job?.jobName, durationMs: duration, stepCount: job?.steps.length ?? 0,
      })
    }, ancillaryFailures)
    await this.runAncillaryOperation(runId, jobId, 'event.publish.job.succeeded', () => this.publishEvent({
      type: EVENT_NAMES.job.succeeded,
      runId,
      jobId,
      payload: { jobName: job?.jobName, durationMs: duration },
    }), ancillaryFailures)
    for (const skippedJob of dispatch.skipped) {
      this.logger.info('Job skipped: if condition false', { runId, jobId: skippedJob.id, condition: skippedJob.if })
    }
    for (const releasedJob of dispatch.jobs) {
      await this.runAncillaryOperation(runId, releasedJob.id, 'scheduler.enqueue', () =>
        this.scheduler.enqueueJob(runId, releasedJob, releasedJob.priority ?? 'normal'), ancillaryFailures)
    }
    return { ancillaryFailures }
  }

  private async persistSuccessfulDependents(
    runId: string,
    completedJob: JobRun,
    run: WorkflowRun | undefined | null,
    dispatch: { jobs: JobRun[]; skipped: JobRun[] },
  ): Promise<void> {
    const released = await this.stateStore.resolveBlockedJobs(runId, completedJob.jobName, { outcome: 'success' })
    for (const releasedJob of released) {
      const exprCtx = this.buildExpressionContext(run, releasedJob)
      if (releasedJob.if && !this.evaluateJobIf(releasedJob.if, exprCtx)) {
        if (!(await this.skipQueuedJob(runId, releasedJob.id))) { continue }
        dispatch.skipped.push(releasedJob)
        await this.persistSuccessfulDependents(runId, releasedJob, run, dispatch)
      } else {
        dispatch.jobs.push(releasedJob)
      }
    }
  }

  private async skipQueuedJob(runId: string, jobId: string): Promise<boolean> {
    const updated = await this.stateStore.updateRunIfRetrying(runId, (run) => {
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (isTerminal(run.status, 'run') || !job || job.status !== 'queued' || job.blocked) { return false }
      assertTransition('job', job.status, 'success')
      job.status = 'success'
      job.startedAt = job.finishedAt = new Date().toISOString()
      job.eventSequence = run.eventSequence
      return true
    })
    return updated !== null
  }

  /**
   * Build a minimal ExpressionContext from run state.
   * When `targetJob` is provided (job-level `if:` evaluation), scope `jobs` and
   * `steps` strictly to jobs declared in `targetJob.needs` (`V3-06`).
   */
  private buildExpressionContext(
    run: WorkflowRun | undefined | null,
    targetJob?: { needs?: readonly string[] },
  ): ExpressionContext {
    const ctx: ExpressionContext = {
      env: run?.env ?? {},
      trigger: run?.trigger ?? { type: 'manual' },
      inputs: run?.inputs ?? {},
      ...(run?.metadata?.context ? { context: run.metadata.context } : {}),
      steps: {},
      jobs: {},
    }
    if (run) {
      const stepIdCounts = new Map<string, number>()
      const allowedJobNames = targetJob ? new Set(targetJob.needs ?? []) : null
      for (const j of run.jobs) {
        if (allowedJobNames && !allowedJobNames.has(j.jobName)) {
          continue
        }
        if (j.status === 'success' && ctx.jobs) {
          ctx.jobs[j.jobName] = { outputs: (j.outputs ?? {}) as Record<string, unknown> }
        }
        for (const s of j.steps) {
          if (s.status === 'success' && s.spec.id) {
            stepIdCounts.set(s.spec.id, (stepIdCounts.get(s.spec.id) ?? 0) + 1)
          }
        }
      }
      for (const j of run.jobs) {
        for (const s of j.steps) {
          if (s.status === 'success' && s.spec.id && stepIdCounts.get(s.spec.id) === 1) {
            ctx.steps[s.spec.id] = { outputs: (s.outputs ?? {}) as Record<string, unknown> }
          }
        }
      }
    }
    return ctx
  }

  /** Evaluate a job-level `if:` expression. Strips ${{ }} wrapper if present. */
  private evaluateJobIf(condition: string, ctx: ExpressionContext): boolean {
    const raw = condition.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '')
    return evaluateExpression(raw, ctx)
  }

  /**
   * Check if all jobs in a run are completed and update run status accordingly.
   */
  private async checkRunCompletion(runId: string, jobId: string, ancillaryFailures: WorkflowAncillaryFailure[] = []): Promise<void> {
    const run = await this.getRun(runId)
    if (!run) {
      return
    }

    // Check status of all jobs
    const allSuccess = run.jobs.every((j) => j.status === 'success')
    const anyFailed = run.jobs.some((j) => j.status === 'failed')
    // A job that isn't terminal yet still needs an executor to finish it —
    // including 'interrupted'/'waiting_approval'/'waiting_child' jobs, which
    // are legitimately parked and NOT the same as "done". The previous check
    // here only looked at 'running'/'queued', so a run with one job parked
    // (e.g. waiting on human approval) and another job that just failed
    // would be finalized as 'failed' out from under the parked job — the
    // exact bug class this rework closes at the run level.
    const anyNonTerminal = run.jobs.some((j) => (!isTerminal(j.status, 'job') && !j.blocked)
      || hasPendingWorkflowRetry(j) || j.terminationPending)

    if (anyNonTerminal) {
      return
    }

    // Update run status based on job outcomes
    if (allSuccess) {
      const updated = await this.transitionRunTerminal(runId, 'success', (draft) => {
        draft.finishedAt = new Date().toISOString()
        draft.result = {
          ...(draft.result ?? { status: 'success' }),
          status: 'success',
          outputs: this.resolveDeclaredOutputs(draft),
        }
        return draft
      })
      this.logger.info('Workflow run completed successfully', { runId })

      if (updated) {
        await this.runAncillaryOperation(runId, jobId, 'concurrency.release', () => this.releaseConcurrencyAndScheduleNext(updated), ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'analytics.run.completed', async () => {
          await this.analytics?.track('workflow.run.completed', {
            runId, name: run.name, jobCount: run.jobs.length, status: 'success',
          })
        }, ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'event.publish.run.finished', () => this.publishEvent({
          type: EVENT_NAMES.run.finished,
          runId,
          payload: { status: 'success', name: run.name },
        }), ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'snapshot.create', () => this.snapshotTerminalRun(updated), ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'workflow.child.reconcile', async () => {
          await this.reconcileChildInvocation(runId)
        }, ancillaryFailures)
      }
    } else if (anyFailed) {
      // Surface the failing job's error at the run level so consumers (REST
      // /runs/:id, Studio, e2e) can show *why* the run failed without digging
      // into per-job records.
      const failedJob = run.jobs.find((j) => j.status === 'failed')
      const updated = await this.transitionRunTerminal(runId, 'failed', (draft) => {
        draft.finishedAt = new Date().toISOString()
        if (failedJob?.error) {
          draft.result = {
            status: 'failed',
            summary: `Job ${failedJob.jobName} failed`,
            error: {
              message: failedJob.error.message,
              code: failedJob.error.code,
              hint: failedJob.error.hint,
              details: {
                ...(failedJob.error.details ?? {}),
                ...(failedJob.error.stack ? { stack: failedJob.error.stack } : {}),
              },
            },
          }
        }
        return draft
      })
      this.logger.info('Workflow run failed', { runId })

      if (updated) {
        await this.runAncillaryOperation(runId, jobId, 'concurrency.release', () => this.releaseConcurrencyAndScheduleNext(updated), ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'analytics.run.completed', async () => {
          await this.analytics?.track('workflow.run.completed', {
            runId, name: run.name, jobCount: run.jobs.length, status: 'failed',
          })
        }, ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'event.publish.run.failed', () => this.publishEvent({
          type: EVENT_NAMES.run.failed,
          runId,
          payload: { status: 'failed', name: run.name },
        }), ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'snapshot.create', () => this.snapshotTerminalRun(updated), ancillaryFailures)
        await this.runAncillaryOperation(runId, jobId, 'workflow.child.reconcile', async () => {
          await this.reconcileChildInvocation(runId)
        }, ancillaryFailures)
      }
    }
  }

  /**
   * Mark step as started (running).
   */
  private canWriteJobExecution(job: JobRun | undefined): boolean {
    return !!job && !job.recoveryPending && (!this.options.documentDatabase || (job.status === 'running'
      && job.executionOwnerId === this.instanceId
      && (job.retryIntent?.state !== 'started' || job.retryIntent.ownerInstanceId === this.instanceId)))
  }

  /** Fence a resumed worker before starting another external operation. */
  async assertJobExecutionLease(runId: string, jobId: string, allowPaused = false): Promise<boolean> {
    if (!this.options.documentDatabase) { return true }
    await this.stateStore.writeDaemonOwnerLease(this.instanceId)
    const run = await this.stateStore.getRun(runId)
    if (!run || !this.ownsRun(run) || isTerminal(run.status, 'run') || (!allowPaused && run.activityControlState)) {
      return false
    }
    if (!this.canWriteJobExecution(run.jobs.find((job) => job.id === jobId))) {
      return false
    }
    const group = run.metadata?.concurrencyGroup
    if (group) {
      const activeOwner = await this.concurrency.getActiveRun(group)
      if (activeOwner !== run.id) {
        return false
      }
    }
    return true
  }

  async recordStepProcessIdentity(
    runId: string, jobId: string, stepId: string, identity: NonNullable<StepRun['processIdentity']>,
  ): Promise<boolean> {
    if (!(await this.assertJobExecutionLease(runId, jobId, true))) { return false }
    const updated = await this.stateStore.updateRunIfRetrying(runId, (run) => {
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      const step = job?.steps.find((candidate) => candidate.id === stepId)
      if (!this.canWriteJobExecution(job) || !step || step.status !== 'running') { return false }
      step.processIdentity = identity
      step.eventSequence = run.eventSequence
      return true
    })
    return updated !== null
  }

  async markStepStarted(runId: string, jobId: string, stepId: string): Promise<boolean> {
    if (!(await this.assertJobExecutionLease(runId, jobId))) { return false }
    const outcome: { step: StepRun | null } = { step: null }
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (run.activityControlState || isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (!this.canWriteJobExecution(job)) { return false }
      const current = job?.steps.find((candidate) => candidate.id === stepId)
      if (!current || current.status === 'cancelled') { return false }
      assertTransition('step', current.status, 'running')
      current.status = 'running'
      current.startedAt = new Date().toISOString()
      current.eventSequence = run.eventSequence
      outcome.step = current
      return true
    })
    if (!outcome.step) { return false }
    const step = outcome.step

    await this.tryActivity(() => this.publishStepProgress(runId, jobId, stepId, 'running'))
    this.logger.debug('Step started', { runId, jobId, stepId })

    await this.tryActivity(() => this.publishEvent({
      type: EVENT_NAMES.step.started,
      runId,
      jobId,
      stepId,
    }, step?.eventSequence))
    return true
  }

  /**
   * Mark step as completed successfully with output.
   */
  async markStepCompleted(
    runId: string,
    jobId: string,
    stepId: string,
    output?: unknown,
  ): Promise<void> {
    if (!(await this.assertJobExecutionLease(runId, jobId, true))) { return }
    const outcome: { step: StepRun | null } = { step: null }
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (!this.canWriteJobExecution(job)) { return false }
      const current = job?.steps.find((candidate) => candidate.id === stepId)
      if (!current || isTerminal(current.status, 'step')) { return false }
      assertTransition('step', current.status, 'success')
      current.status = 'success'
      current.finishedAt = new Date().toISOString()
      current.eventSequence = run.eventSequence
      if (output !== undefined) { current.outputs = output as Record<string, unknown> }
      outcome.step = current
      return true
    })
    if (!outcome.step) { return }
    const step = outcome.step

    await this.tryActivity(() => this.publishStepProgress(runId, jobId, stepId, 'completed'))
    this.logger.debug('Step completed', { runId, jobId, stepId })

    await this.publishEvent({
      type: EVENT_NAMES.step.succeeded,
      runId,
      jobId,
      stepId,
      payload: output !== undefined ? { outputs: output } : undefined,
    }, step?.eventSequence)
  }

  /**
   * Mark step as failed with error.
   */
  async markStepFailed(
    runId: string,
    jobId: string,
    stepId: string,
    error: Error & { code?: string; hint?: string; details?: Record<string, unknown>; diagnostics?: unknown[] },
    outputs?: Record<string, unknown>,
  ): Promise<void> {
    if (!(await this.assertJobExecutionLease(runId, jobId, true))) { return }
    const outcome: { step: StepRun | null } = { step: null }
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (!this.canWriteJobExecution(job)) { return false }
      const current = job?.steps.find((candidate) => candidate.id === stepId)
      if (!current || isTerminal(current.status, 'step')) { return false }
      assertTransition('step', current.status, 'failed')
      current.status = 'failed'
      current.finishedAt = new Date().toISOString()
      current.eventSequence = run.eventSequence
      current.error = {
        message: error.message,
        code: error.code,
        hint: error.hint,
        details: error.details,
        diagnostics: error.diagnostics,
        stack: error.stack,
      }
      if (outputs) { current.outputs = outputs }
      outcome.step = current
      return true
    })
    if (!outcome.step) { return }
    const step = outcome.step

    await this.tryActivity(() => this.publishStepProgress(runId, jobId, stepId, 'failed'))
    this.logger.debug('Step failed', { runId, jobId, stepId, error: error.message })

    await this.publishEvent({
      type: EVENT_NAMES.step.failed,
      runId,
      jobId,
      stepId,
      payload: { error: error.message },
    }, step?.eventSequence)
  }

  /**
   * Mark step as waiting for human approval.
   */
  /**
   * Park a step waiting for human approval — and park its parent job with
   * it, in the SAME atomic write (one `transitionJob` call touching both the
   * job's own status and its nested step). Two separate writes (step then
   * job) would leave a window where a reader could observe step=waiting but
   * job=running; going through one call closes that window entirely, not
   * just narrows it.
   *
   * The job-level `waiting_approval` status is what makes the daemon-restart
   * exemption in `cleanupStaleRuns` structural: that force-fail loop only
   * ever touches `running`/`queued` jobs, so a parked job is never in its
   * blast radius — no bespoke "is this job actually abandoned or just
   * waiting on a human" check needed there.
   */
  async markStepWaitingApproval(
    runId: string,
    jobId: string,
    stepId: string,
  ): Promise<void> {
    if (!(await this.assertJobExecutionLease(runId, jobId))) { return }
    const updated = await this.stateStore.updateRunIfRetrying(runId, (run) => {
      const jobDraft = run.jobs.find((job) => job.id === jobId)
      if (!this.canWriteJobExecution(jobDraft) || !jobDraft || run.activityControlState || isTerminal(run.status, 'run')) { return false }
      const step = jobDraft.steps.find((s) => s.id === stepId)
      if (!step) { return false }
      assertTransition('job', jobDraft.status, 'waiting_approval')
      jobDraft.status = 'waiting_approval'
      jobDraft.eventSequence = run.eventSequence
      assertTransition('step', step.status, 'waiting_approval')
      step.status = 'waiting_approval'
      step.startedAt = step.startedAt ?? new Date().toISOString()
      step.eventSequence = run.eventSequence
      return true
    })
    if (!updated) { return }

    await this.publishEvent({
      type: EVENT_NAMES.step.waitingApproval,
      runId,
      payload: { jobId, stepId },
    })

    await this.tryActivity(async () => {
      await this.publishStepProgress(runId, jobId, stepId, 'waiting')
      await this.openActivityApproval(runId, jobId, stepId)
      this.pendingActivityApprovals.add(runId)
    })
    this.logger.info('Step waiting for approval', { runId, jobId, stepId })
  }

  /**
   * Park a step (and its parent job — see `markStepWaitingApproval`'s
   * docblock for why job+step move together in one write) while its child
   * workflow runs. The worker returns after this transition, so parent
   * workflows never consume the pool needed by children.
   */
  async markStepWaitingChild(
    runId: string,
    jobId: string,
    stepId: string,
    childRunId: string,
  ): Promise<boolean> {
    if (!(await this.assertJobExecutionLease(runId, jobId))) { return false }
    let linked = false
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      const step = job?.steps.find((candidate) => candidate.id === stepId)
      if (!this.canWriteJobExecution(job) || !job || isTerminal(job.status, 'job') || !step || isTerminal(step.status, 'step')) { return false }
      assertTransition('job', job.status, 'waiting_child')
      job.status = 'waiting_child'
      job.eventSequence = run.eventSequence
      assertTransition('step', step.status, 'waiting_child')
      step.status = 'waiting_child'
      step.startedAt ??= new Date().toISOString()
      step.eventSequence = run.eventSequence
      step.metadata = { ...(step.metadata ?? {}), childRunId }
      linked = true
      return true
    })
    if (!linked) {
      // The child can be created while cancellation wins the parent lock. Its
      // persisted reverse link allows startup recovery, and cancelling it now
      // closes the live orphan window without relying on a later restart.
      await this.cancelRun(childRunId)
      return false
    }

    await this.tryActivity(() => this.publishStepProgress(runId, jobId, stepId, 'waiting'))

    await this.publishEvent({
      type: EVENT_NAMES.step.waitingChild,
      runId,
      jobId,
      stepId,
      payload: { childRunId },
    })
    return true
  }

  /** Re-queue a job parked at an Activity boundary after resuming the run. */
  private async resumeActivityJob(runId: string, jobId: string): Promise<void> {
    const outcome: { job: JobRun | null } = { job: null }
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (run.activityControlState || isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find(candidate => candidate.id === jobId)
      if (!job || job.recoveryPending || job.status !== 'interrupted') { return false }
      assertTransition('job', job.status, 'queued')
      job.status = 'queued'
      job.startedAt = undefined
      job.finishedAt = undefined
      job.eventSequence = run.eventSequence
      outcome.job = job
      return true
    })
    if (outcome.job) {
      await this.scheduler.enqueueJob(runId, outcome.job, outcome.job.priority ?? 'normal')
    }
  }

  /** Re-queue a parked parent job after its child workflow reaches a terminal state. */
  async resumeJob(runId: string, jobId: string): Promise<void> {
    const outcome: { job: JobRun | null } = { job: null }
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      if (isTerminal(run.status, 'run')) { return false }
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (!job || job.recoveryPending || job.status !== 'waiting_child') { return false }
      assertTransition('job', job.status, 'queued')
      job.status = 'queued'
      job.finishedAt = undefined
      job.eventSequence = run.eventSequence
      outcome.job = job
      return true
    })
    if (outcome.job) {
      await this.scheduler.enqueueJob(runId, outcome.job, outcome.job.priority ?? 'normal')
    }
  }

  /**
   * Resolve a pending approval — approve or reject.
   * On approve: marks step as success with approval outputs.
   * On reject: marks step as failed with rejection error.
   *
   * Resolves the step AND un-parks the job (`waiting_approval` → `queued`)
   * in one atomic write — same reasoning as `markStepWaitingApproval` — then
   * re-enqueues the job. This re-enqueue is what actually resumes execution:
   * with approval no longer polled in-process (the worker parks and returns
   * instead of waiting), nothing else will ever pick this job back up.
   */
  async resolveApproval(
    runId: string,
    jobId: string,
    stepId: string,
    action: 'approve' | 'reject',
    data?: Record<string, unknown>,
    comment?: string,
  ): Promise<void> {
    // Guard against a stale approval: after markStepWaitingApproval parks the
    // job, `cleanupStaleRuns` never force-fails it (that's the whole point of
    // this rework) — but the run can still legitimately go terminal out from
    // under a pending approval via a plain `cancelRun` (which doesn't cascade
    // into cancelling this run's own in-flight jobs/steps). Without this
    // check, a human clicking an approval link open in a stale tab could
    // resolve a step whose run was already cancelled — resurrecting a dead
    // run's job into 'queued' and re-enqueuing it. `transitionJob` below
    // would also reject an already-terminal *job* on its own (its transition
    // table has no outgoing edges from a terminal state), but it has no way
    // to see the *run's* status — only this pre-check does.
    const run = await this.stateStore.getRun(runId)
    const existingJob = run?.jobs.find((j) => j.id === jobId)
    if (!run || !existingJob) {
      throw new Error(`Cannot resolve approval: run or job not found (runId=${runId}, jobId=${jobId})`)
    }
    if (isTerminal(run.status, 'run') || isTerminal(existingJob.status, 'job')) {
      throw new IllegalStateTransitionError('job', existingJob.status, 'queued', {
        reason: `run.status=${run.status}`,
      })
    }

    const stepStatus: StepRun['status'] = action === 'approve' ? 'success' : 'failed'
    const outputs = {
      approved: action === 'approve',
      action,
      ...(comment ? { comment } : {}),
      ...(data ?? {}),
    }

    const job = await this.stateStore.transitionJob(runId, jobId, 'queued', (jobDraft) => {
      const step = jobDraft.steps.find((s) => s.id === stepId)
      if (!step) {
        return
      }
      assertTransition('step', step.status, stepStatus)
      step.status = stepStatus
      step.finishedAt = new Date().toISOString()
      step.outputs = outputs
      if (action === 'reject') {
        step.error = { message: comment || 'Approval rejected', code: 'APPROVAL_REJECTED' }
      }
      jobDraft.finishedAt = undefined
    })

    await this.tryActivity(() => this.publishStepProgress(runId, jobId, stepId, action === 'approve' ? 'completed' : 'failed'))
    this.logger.info(action === 'approve' ? 'Approval granted' : 'Approval rejected', { runId, jobId, stepId, comment })

    await this.publishEvent({
      type: EVENT_NAMES.step.updated,
      runId,
      payload: { jobId, stepId, action },
    })

    if (job) {
      await this.scheduler.enqueueJob(runId, job, job.priority ?? 'normal')
    }
  }

  /**
   * Get the state store for direct access (used by worker for gate restart-from).
   */
  getStateStore(): StateStore {
    return this.stateStore
  }

  /**
   * Get the scheduler for direct access (used by worker for gate re-enqueue).
   */
  getScheduler(): Scheduler {
    return this.scheduler
  }

  /**
   * Subscribe to in-process enqueue/reschedule wake-up notifications so a
   * single worker dispatcher can back off while idle and wake immediately when
   * work arrives (`S-480.2`).
   */
  onWorkAvailable(listener: (delayMs?: number) => void): () => void {
    return this.scheduler.onEnqueue(listener)
  }

  /**
   * Return milliseconds until the earliest pending durable retry or deferred
   * selection becomes eligible, so the worker dispatcher bounds idle sleep.
   */
  async getNextRetryDelayMs(): Promise<number | null> {
    const now = Date.now()
    let earliest: number | null = null
    for (const [id, until] of this.deferredRetrySelections) {
      if (until <= now) {
        this.deferredRetrySelections.delete(id)
        return 0
      }
      if (earliest === null || until < earliest) {
        earliest = until
      }
    }
    if (this.options.documentDatabase) {
      const registrationId = this.options.projectAdmission?.registrationId
      const earliestDurableAt = await this.stateStore.getEarliestRetryAt(registrationId)
      if (earliestDurableAt !== null) {
        if (earliestDurableAt > now) {
          if (earliest === null || earliestDurableAt < earliest) {
            earliest = earliestDurableAt
          }
        } else {
          if (now < this.retryAdmissionBackoffUntil) {
            if (earliest === null || this.retryAdmissionBackoffUntil < earliest) {
              earliest = this.retryAdmissionBackoffUntil
            }
          } else {
            const dueRuns = await this.stateStore.getDueRetryRuns(registrationId, now)
            for (const run of dueRuns) {
              if (!this.ownsRun(run)) { continue }
              for (const job of run.jobs) {
                if (!hasPendingWorkflowRetry(job)) { continue }
                if (job.retryIntent.dueAt <= now) {
                  const entryId = `${job.id}:retry:${job.retryIntent.attempt}`
                  if (!this.deferredRetrySelections.has(entryId)) {
                    return 0
                  }
                } else if (earliest === null || job.retryIntent.dueAt < earliest) {
                  earliest = job.retryIntent.dueAt
                }
              }
            }
          }
          const futureDurableAt = await this.stateStore.getEarliestRetryAt(registrationId, now)
          if (futureDurableAt !== null && (earliest === null || futureDurableAt < earliest)) {
            earliest = futureDurableAt
          }
        }
      }
    }
    return earliest === null ? null : Math.max(0, earliest - now)
  }

  /**
   * Renew this instance's daemon liveness lease. Call once cleanupStaleRuns
   * has decided this instance is safe to proceed, then periodically (see
   * `DAEMON_LEASE_HEARTBEAT_INTERVAL_MS`) for as long as the daemon stays
   * up — a live daemon's lease must never lapse, since `cleanupStaleRuns`
   * treats a lapsed lease as proof its owner is genuinely gone.
   */
  async renewDaemonLease(): Promise<void> {
    await this.stateStore.writeDaemonLease(this.instanceId)
    if (this.options.documentDatabase) {
      await this.renewActiveConcurrencyLeases()
    }
  }

  private async canTakeoverExpiredConcurrencyOwner(expiredOwnerRunId: string): Promise<boolean> {
    const existing = await this.stateStore.getRun(expiredOwnerRunId)
    if (!existing || isTerminal(existing.status, 'run')) {
      return true
    }
    if (!this.isRunActiveOrParked(existing)) {
      return true
    }
    return false
  }

  private shouldRenewConcurrencyForRun(run: WorkflowRun): boolean {
    if (!this.isRunActiveOrParked(run)) {
      return false
    }
    if (!this.options.documentDatabase) {
      return true
    }
    const runningJobs = run.jobs.filter((job) => job.status === 'running')
    if (runningJobs.length === 0) {
      return true
    }
    return runningJobs.some((job) => {
      const owner = job.executionOwnerId ?? job.retryIntent?.ownerInstanceId
      return !owner || owner === this.instanceId
    })
  }

  private async renewActiveConcurrencyLeases(): Promise<void> {
    for (const [runId, group] of this.activeConcurrencyRuns) {
      try {
        const run = await this.stateStore.getRun(runId)
        if (!run || isTerminal(run.status, 'run') || !this.ownsRun(run)) {
          this.activeConcurrencyRuns.delete(runId)
          continue
        }
        if (!this.shouldRenewConcurrencyForRun(run)) {
          continue
        }
        const refreshed = await this.concurrency.refreshExisting(group, run.id)
        if (!refreshed) {
          this.activeConcurrencyRuns.delete(runId)
          this.logger.warn('Active run lost concurrency group lease during renewal', {
            runId: run.id,
            concurrencyGroup: group,
          })
        }
      } catch (error) {
        this.logger.warn('Failed to renew concurrency group lease for active run', {
          runId,
          concurrencyGroup: group,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private async isJobPendingInScheduler(job: JobRun): Promise<boolean> {
    const priority = job.priority ?? this.scheduler.getDefaultPriority()
    const entries = await this.schedulingCache.zrangebyscore(
      `kb:jobqueue:${priority}`,
      0,
      Number.MAX_SAFE_INTEGER,
    )
    for (const raw of entries) {
      if (typeof raw !== 'string') {
        continue
      }
      try {
        const parsed = JSON.parse(raw) as Partial<JobQueueEntry>
        if (
          parsed.jobId === job.id
          && (parsed.queuedSequence === undefined || parsed.queuedSequence === job.eventSequence)
        ) {
          return true
        }
      } catch {
        // Ignore malformed queue entries while scanning for pending jobs.
      }
    }
    return false
  }

  private async filterUnscheduledJobs(jobs: readonly JobRun[]): Promise<JobRun[]> {
    const missing: JobRun[] = []
    for (const job of jobs) {
      if (!(await this.isJobPendingInScheduler(job))) {
        missing.push(job)
      }
    }
    return missing
  }

  async reconcileAbandonedRuns(): Promise<void> {
    await this.reconcileDurableRuns(false)
  }

  private isQueuedJobEligibleForDispatch(job: JobRun): boolean {
    return (
      job.status === 'queued'
      && !job.blocked
      && !job.recoveryPending
      && !this.jobHasUnknownOutcome(job)
      && (job.pendingDependencies?.length ?? 0) === 0
    )
  }

  private async scheduleMissingQueuedJobsForRun(run: WorkflowRun): Promise<void> {
    const queuedJobs = run.jobs.filter((job) => this.isQueuedJobEligibleForDispatch(job))
    if (queuedJobs.length === 0) {
      return
    }
    const missingJobs = await this.filterUnscheduledJobs(queuedJobs)
    if (missingJobs.length === 0) {
      return
    }
    const runToSchedule = missingJobs.length === run.jobs.length
      ? run
      : { ...run, jobs: missingJobs }
    await this.scheduler.scheduleRun(runToSchedule)
  }

  private async revalidateUncertainRecoveryLeases(): Promise<void> {
    for (const [group, runId] of this.uncertainRecoveryLeases) {
      let fresh: WorkflowRun | null
      try {
        fresh = await this.stateStore.getRun(runId)
      } catch (error) {
        this.logger.warn(
          'Unable to revalidate uncertain recovery lease; retaining lease',
          {
            concurrencyGroup: group,
            runId,
            error: error instanceof Error ? error.message : String(error),
          },
        )
        continue
      }
      if (!fresh || isTerminal(fresh.status, 'run') || !this.ownsRun(fresh)) {
        await this.releaseSafely(group, runId)
        this.activeConcurrencyRuns.delete(runId)
        if (this.uncertainRecoveryLeases.get(group) === runId) {
          this.uncertainRecoveryLeases.delete(group)
        }
        continue
      }
      if (this.uncertainRecoveryLeases.get(group) === runId) {
        this.uncertainRecoveryLeases.delete(group)
      }
    }
  }

  private async reconcileDurableRuns(recoverDispatch: boolean): Promise<void> {
    if (!this.options.documentDatabase) { return }
    await this.revalidateUncertainRecoveryLeases()
    if (!recoverDispatch) {
      for (const id of this.pendingActivityProjections) {
        const run = await this.stateStore.getRun(id)
        if (run) { await this.reconcileTerminalActivity(run) }
        else { this.pendingActivityProjections.delete(id) }
      }
    }
    const runIds = recoverDispatch ? await this.stateStore.getAllRunIds() : await this.stateStore.getStartedRetryRunIds()
    const scheduledInPass = new Set<string>()
    for (const runId of runIds) {
      const run = await this.stateStore.getRun(runId)
      if (!run || !this.ownsRun(run)) { continue }
      const pendingRecovery = run.jobs.filter((job) => job.recoveryPending || job.terminationPending).map((job) => job.id)
      if (pendingRecovery.length) { await this.recoverAbandonedJobs(runId, pendingRecovery) }
      if (pendingRecovery.length) {
        const refreshed = await this.stateStore.getRun(runId)
        if (refreshed && isTerminal(refreshed.status, 'run')) {
          await this.reconcileTerminalActivity(refreshed)
          continue
        }
      }
      if (isTerminal(run.status, 'run')) {
        if (run.status === 'failed' || run.status === 'success' || run.status === 'cancelled') {
          await this.reconcileTerminalActivity(run)
        }
        continue
      }
      const abandoned = [] as string[]
      for (const job of run.jobs) {
        const owner = job.executionOwnerId ?? job.retryIntent?.ownerInstanceId
        if (job.status === 'running' && owner && owner !== this.instanceId
            && !(await this.stateStore.hasDaemonOwnerLease(owner))) {
          abandoned.push(job.id)
        }
      }
      if (abandoned.length) {
        const expected = new Map(run.jobs.filter((job) => abandoned.includes(job.id))
          .map((job) => [job.id, { owner: job.executionOwnerId ?? job.retryIntent?.ownerInstanceId, attempt: job.attempt }]))
        const failed = await this.failAbandonedJobs(runId, abandoned, new Date().toISOString(), expected)
        if (failed.length) { await this.recoverAbandonedJobs(runId, failed) }
      }
      if (!recoverDispatch || run.activityControlState) { continue }
      const dispatch = { jobs: [] as JobRun[], skipped: [] as JobRun[] }
      for (const job of run.jobs) {
        if (job.status === 'success') { await this.persistSuccessfulDependents(runId, job, run, dispatch) }
        else if (job.status === 'failed' && !hasPendingWorkflowRetry(job)) {
          await this.cancelDownstreamJobs(runId, job.jobName, job.error?.message ?? 'Upstream job failed')
        }
      }
      const current = await this.stateStore.getRun(runId)
      if (!current) { continue }
      for (const job of current.jobs) {
        const jobExprCtx = this.buildExpressionContext(current, job)
        if (job.status === 'queued' && !job.blocked && job.if && !this.evaluateJobIf(job.if, jobExprCtx)
            && await this.skipQueuedJob(runId, job.id)) {
          await this.persistSuccessfulDependents(runId, job, current, dispatch)
        }
      }
      const ready = await this.stateStore.getRun(runId)
      if (!ready || isTerminal(ready.status, 'run')) { continue }
      // Restore expired concurrency group ownership for active or parked runs
      // even when they currently have no queued jobs to dispatch (`V2-01-C`).
      const concurrencyGroup = ready.metadata?.concurrencyGroup
      let activeRunIdForGroup: string | null = null
      if (concurrencyGroup) {
        activeRunIdForGroup = await this.concurrency.getActiveRun(concurrencyGroup)
        if (!activeRunIdForGroup && this.isRunActiveOrParked(ready)) {
          if (await this.acquireRecoveryLease(concurrencyGroup, ready.id, true)) {
            activeRunIdForGroup = ready.id
            this.activeConcurrencyRuns.set(ready.id, concurrencyGroup)
          } else {
            const rechecked = await this.stateStore.getRun(ready.id)
            if (!rechecked || isTerminal(rechecked.status, 'run')) {
              continue
            }
            activeRunIdForGroup = await this.concurrency.getActiveRun(concurrencyGroup)
          }
        }
      }
      // Re-delivery is safe: document-backed starts require a queued job and
      // atomically claim its revision before executing any effects.
      // Respect concurrency group ownership before re-enqueueing queued jobs (`V2-01-C`).
      const queuedJobs = ready.jobs.filter((job) => job.status === 'queued' && !job.blocked)
      if (queuedJobs.length > 0) {
        if (!concurrencyGroup) {
          const toEnqueue = await this.filterUnscheduledJobs(queuedJobs)
          for (const job of toEnqueue) {
            await this.scheduler.enqueueJob(runId, job, job.priority ?? 'normal')
          }
          scheduledInPass.add(ready.id)
        } else if (activeRunIdForGroup === ready.id) {
          if (ready.status === 'queued') {
            await this.concurrency.removeFromQueue(concurrencyGroup, ready.id)
          }
          const toEnqueue = await this.filterUnscheduledJobs(queuedJobs)
          for (const job of toEnqueue) {
            await this.scheduler.enqueueJob(runId, job, job.priority ?? 'normal')
          }
          scheduledInPass.add(ready.id)
        } else if (activeRunIdForGroup) {
          await this.concurrency.enqueue(concurrencyGroup, ready.id)
        }
        // If no active owner exists yet, defer to reconcileStrandedConcurrencyGroups
        // so queue order (`peekQueue`) and active/parked ownership are resolved globally.
      }
      await this.checkRunCompletion(runId, run.jobs[0]?.id ?? '')
    }
    const allRunIds = recoverDispatch ? runIds : await this.stateStore.getAllRunIds()
    await this.reconcileStrandedConcurrencyGroups(allRunIds, scheduledInPass)
  }

  private async reconcileStrandedConcurrencyGroups(
    allRunIds: readonly string[],
    alreadyScheduled: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const groups = new Map<string, WorkflowRun[]>()
    for (const runId of allRunIds) {
      const candidate = await this.stateStore.getRun(runId)
      if (!candidate || !this.ownsRun(candidate) || isTerminal(candidate.status, 'run')) {
        continue
      }
      if (candidate.activityControlState) {
        continue
      }
      const group = candidate.metadata?.concurrencyGroup
      if (!group) {
        continue
      }
      const list = groups.get(group)
      if (list) {
        list.push(candidate)
      } else {
        groups.set(group, [candidate])
      }
    }

    for (const [group, groupRuns] of groups) {
      const activeOrParkedRuns = groupRuns.filter((candidate) => this.shouldRenewConcurrencyForRun(candidate))
      let activeRunId = await this.concurrency.getActiveRun(group)
      if (activeRunId !== null) {
        const ownedActive = activeOrParkedRuns.find((candidate) => candidate.id === activeRunId)
        if (ownedActive) {
          const refreshed = await this.concurrency.refreshExisting(group, ownedActive.id)
          if (refreshed) {
            this.activeConcurrencyRuns.set(ownedActive.id, group)
          } else {
            this.activeConcurrencyRuns.delete(ownedActive.id)
          }
        } else if (!groupRuns.some((candidate) => candidate.id === activeRunId)) {
          try {
            const activeRun = await this.stateStore.getRun(activeRunId)
            if (activeRun && this.ownsRun(activeRun) && isTerminal(activeRun.status, 'run')) {
              await this.releaseSafely(group, activeRunId)
              this.activeConcurrencyRuns.delete(activeRunId)
              activeRunId = await this.concurrency.getActiveRun(group)
            }
          } catch (error) {
            this.logger.warn(
              'Unable to verify active concurrency group owner; retaining lease',
              {
                concurrencyGroup: group,
                runId: activeRunId,
                error: error instanceof Error ? error.message : String(error),
              },
            )
          }
        }
      }

      const queuedCandidates = groupRuns.filter((candidate) =>
        candidate.jobs.some((job) => this.isQueuedJobEligibleForDispatch(job)),
      )
      if (queuedCandidates.length === 0) {
        continue
      }

      if (activeRunId !== null) {
        // Recover a run that acquired the lease before throwing a lost acknowledgement
        // and was therefore never removed from the queue or dispatched, as well as an
        // active/running parent with eligible queued jobs missing from the scheduler.
        const ownedRun = queuedCandidates.find((candidate) => candidate.id === activeRunId)
        if (ownedRun && !alreadyScheduled.has(ownedRun.id)) {
          if (ownedRun.status === 'queued' && !this.isRunActiveOrParked(ownedRun)) {
            await this.concurrency.removeFromQueue(group, ownedRun.id)
          }
          await this.scheduleMissingQueuedJobsForRun(ownedRun)
        }
        continue
      }

      const activeOrParked = groupRuns.find((candidate) => this.isRunActiveOrParked(candidate))
      let eligibleQueuedCandidates = queuedCandidates
      if (activeOrParked) {
        const acquired = await this.acquireRecoveryLease(group, activeOrParked.id, true)
        if (acquired) {
          this.activeConcurrencyRuns.set(activeOrParked.id, group)
          if (!alreadyScheduled.has(activeOrParked.id)) {
            await this.scheduleMissingQueuedJobsForRun(activeOrParked)
          }
          for (const candidate of queuedCandidates) {
            if (candidate.id !== activeOrParked.id) {
              await this.concurrency.enqueue(group, candidate.id)
            }
          }
          continue
        }
        const refreshedOwner = await this.concurrency.getActiveRun(group)
        if (refreshedOwner !== null) {
          for (const candidate of queuedCandidates) {
            if (candidate.id !== refreshedOwner) {
              await this.concurrency.enqueue(group, candidate.id)
            }
          }
          continue
        }
        eligibleQueuedCandidates = queuedCandidates.filter((candidate) => candidate.id !== activeOrParked.id)
        if (eligibleQueuedCandidates.length === 0) {
          continue
        }
      }

      const queuedOrder = await this.concurrency.peekQueue(group)
      const byId = new Map(eligibleQueuedCandidates.map((candidate) => [candidate.id, candidate]))
      let winner: WorkflowRun | undefined
      for (const queuedId of queuedOrder) {
        const match = byId.get(queuedId)
        if (match) {
          winner = match
          break
        }
      }
      const sortedCandidates = [...eligibleQueuedCandidates].sort((a, b) => {
        const aTime = Date.parse(a.queuedAt ?? a.createdAt ?? '')
        const bTime = Date.parse(b.queuedAt ?? b.createdAt ?? '')
        const aMs = Number.isFinite(aTime) ? aTime : 0
        const bMs = Number.isFinite(bTime) ? bTime : 0
        if (aMs !== bMs) {
          return aMs - bMs
        }
        return a.id.localeCompare(b.id)
      })
      if (!winner) {
        winner = sortedCandidates[0]
      }
      if (!winner) {
        continue
      }

      const acquired = await this.acquireRecoveryLease(group, winner.id)
      if (!acquired) {
        continue
      }
      this.activeConcurrencyRuns.set(winner.id, group)
      await this.concurrency.removeFromQueue(group, winner.id)
      const queuedSet = new Set(queuedOrder)
      for (const candidate of sortedCandidates) {
        if (candidate.id !== winner.id && !queuedSet.has(candidate.id)) {
          await this.concurrency.enqueue(group, candidate.id)
        }
      }
      const queuedJobs = winner.jobs.filter((job) => job.status === 'queued' && !job.blocked)
      const missingJobs = await this.filterUnscheduledJobs(queuedJobs)
      if (missingJobs.length === 0) {
        continue
      }
      const runToSchedule = missingJobs.length === winner.jobs.length
        ? winner
        : { ...winner, jobs: missingJobs }
      try {
        await this.scheduler.scheduleRun(runToSchedule)
      } catch (error) {
        await this.reenqueueSafely(group, winner.id)
        await this.releaseSafely(group, winner.id)
        throw error
      }
    }
  }

  private async acquireRecoveryLease(
    group: string,
    runId: string,
    requireActiveOrParked = false,
  ): Promise<boolean> {
    const before = await this.stateStore.getRun(runId)
    if (
      !before
      || isTerminal(before.status, 'run')
      || !this.ownsRun(before)
      || (requireActiveOrParked && !this.isRunActiveOrParked(before))
    ) {
      return false
    }
    let acquired: boolean
    try {
      acquired = await this.concurrency.acquire(group, runId)
    } catch (error) {
      // Acquisition may have committed before throwing a lost acknowledgement.
      // Only release when a fresh authoritative read positively proves the run
      // is no longer eligible to hold the lease; retain ownership on any
      // inconclusive read.
      try {
        const afterError = await this.stateStore.getRun(runId)
        if (this.uncertainRecoveryLeases.get(group) === runId) {
          this.uncertainRecoveryLeases.delete(group)
        }
        if (
          !afterError
          || isTerminal(afterError.status, 'run')
          || !this.ownsRun(afterError)
          || (requireActiveOrParked && !this.isRunActiveOrParked(afterError))
        ) {
          await this.releaseSafely(group, runId)
          this.activeConcurrencyRuns.delete(runId)
        }
      } catch (checkError) {
        this.uncertainRecoveryLeases.set(group, runId)
        this.logger.warn(
          'Unable to verify run eligibility after ambiguous concurrency acquire failure; retaining potential lease',
          {
            concurrencyGroup: group,
            runId,
            error: checkError instanceof Error ? checkError.message : String(checkError),
          },
        )
      }
      throw error
    }
    if (!acquired) {
      return false
    }
    let after: WorkflowRun | null
    try {
      after = await this.stateStore.getRun(runId)
    } catch (error) {
      // A failed post-acquire read does not prove the run stopped. Retain
      // ownership so competing runs cannot execute concurrently, and track it
      // for revalidation on subsequent healthy reconciliation ticks.
      this.uncertainRecoveryLeases.set(group, runId)
      this.logger.warn(
        'Failed to revalidate run eligibility after acquiring recovery lease; retaining lease',
        {
          concurrencyGroup: group,
          runId,
          error: error instanceof Error ? error.message : String(error),
        },
      )
      throw error
    }
    if (this.uncertainRecoveryLeases.get(group) === runId) {
      this.uncertainRecoveryLeases.delete(group)
    }
    if (
      !after
      || isTerminal(after.status, 'run')
      || !this.ownsRun(after)
      || (requireActiveOrParked && !this.isRunActiveOrParked(after))
    ) {
      await this.releaseSafely(group, runId)
      this.activeConcurrencyRuns.delete(runId)
      return false
    }
    return true
  }

  private isRunActiveOrParked(run: WorkflowRun): boolean {
    if (isTerminal(run.status, 'run')) {
      return false
    }
    if (run.status === 'running') {
      return true
    }
    return run.jobs.some(
      (job) =>
        job.status === 'running'
        || job.status === 'waiting_child'
        || job.status === 'waiting_approval'
        || job.status === 'success'
        || job.status === 'interrupted'
        || hasPendingWorkflowRetry(job),
    )
  }

  /**
   * Mark stale running/queued jobs as failed on daemon startup — their
   * executor process is gone, so they're unrecoverable. The run itself is
   * only finalized as 'failed' if nothing else could still complete it;
   * a run with one abandoned job and one job legitimately parked on a human
   * approval or a child workflow stays 'running' (only the abandoned job is
   * failed) until the parked one resolves.
   *
   * Before touching anything, this checks the shared daemon liveness lease
   * (see `StateStore.getDaemonLease`/`writeDaemonLease`). Being CALLED is not
   * by itself evidence of a restart — that's exactly what let a stray or
   * duplicate daemon process (e.g. a second launch racing a daemon that never
   * actually restarted) force-fail a genuinely in-flight run out from under
   * a still-alive sibling instance, purely because it, too, executed its own
   * one-time startup sweep against the same shared state store. A lease still
   * fresh under a DIFFERENT instanceId is real, recent (within
   * `DAEMON_LEASE_TTL_MS`) evidence that some other process is currently
   * alive and heartbeating — in that case this pass must not run at all, no
   * matter how long any individual job has been "running": elapsed job
   * runtime is never a substitute for genuine restart evidence, and is not
   * even consulted here.
   */
  async cleanupStaleRuns(): Promise<void> {
    if (this.options.documentDatabase) {
      await this.stateStore.writeDaemonOwnerLease(this.instanceId)
      await this.reconcileDurableRuns(true)
    } else {
      await this.revalidateUncertainRecoveryLeases()
    }
    const priorLease = this.options.documentDatabase ? null : await this.stateStore.getDaemonLease()
    if (priorLease && priorLease.instanceId !== this.instanceId) {
      this.logger.error(
        'cleanupStaleRuns: a daemon liveness lease held by a different instance is still fresh — ' +
          'skipping stale-run cleanup entirely to avoid abandoning runs that may genuinely still be ' +
          'in flight under that instance. If no other workflow daemon is actually running, this lease ' +
          'is simply stale past its own restart window and the next daemon start will clean up normally.',
        undefined,
        {
          thisInstanceId: this.instanceId,
          otherInstanceId: priorLease.instanceId,
          otherHeartbeatAt: priorLease.heartbeatAt,
        },
      )
      return
    }
    await this.stateStore.writeDaemonLease(this.instanceId)

    const runIds = await this.stateStore.getAllRunIds()
    const now = new Date().toISOString()
    let count = 0
    const runs = (await this.listStoredRuns()).filter((run) => this.ownsRun(run))
    const protectedChildRunIds = new Set(
      runs.flatMap((run) => run.jobs.flatMap((job) => job.steps
        .filter((step) => step.status === 'waiting_child')
        .map((step) => step.metadata?.['childRunId'])
        .filter((id): id is string => typeof id === 'string'))),
    )

    await Promise.all(
      runIds.map(async (runId) => {
        const run = await this.stateStore.getRun(runId)
        if (!run || !this.ownsRun(run)) { return }
        if (run.status !== 'running' && run.status !== 'queued') { return }
        // NOTE on what changed here vs. what stayed: the old code had a
        // bespoke early-return scanning this run's OWN steps for
        // `waiting_child` before ever looking at job statuses. That's gone —
        // a job whose step is waiting_approval/waiting_child now carries
        // that status itself (see markStepWaitingApproval/markStepWaitingChild),
        // so the force-fail loop below already skips it structurally, just by
        // virtue of not being 'running'/'queued'. No special-cased `if` needed.
        //
        // `protectedChildRunIds` below is a DIFFERENT, still-needed concern:
        // it protects a CHILD run's OWN in-flight jobs (not the parent's
        // parked step) — if this run IS someone's child and its jobs were
        // running when the daemon died, they're durable orchestration state
        // too and get a resumable 'interrupted' instead of a hard 'failed'.
        if (protectedChildRunIds.has(run.id)) {
          const hasRunningJob = run.jobs.some((job) => job.status === 'running')
          if (hasRunningJob) {
            await this.stateStore.updateRun(runId, (draft) => {
              for (const job of draft.jobs) {
                if (job.status === 'running' && !job.recoveryPending && !job.executionOwnerId && job.retryIntent?.state !== 'started') {
                  job.status = 'interrupted'
                  job.finishedAt = now
                  for (const step of job.steps) {
                    if (step.status === 'running') {
                      step.status = 'queued'
                      step.startedAt = undefined
                      step.finishedAt = undefined
                    }
                  }
                }
              }
            })
          }
          return
        }

        // A job legitimately parked (waiting_approval/waiting_child) keeps
        // the run alive even if some OTHER job in the same run really was
        // abandoned by the crashed daemon — finalizing the whole run here
        // would recreate this rework's original bug shape (run=failed while
        // a step is still waiting_approval), just one level up. Only the
        // genuinely abandoned jobs get failed; the run itself is only
        // finalized if nothing is left that could still bring it home.
        const hasParkedJob = run.jobs.some((job) => job.status === 'waiting_approval' || job.status === 'waiting_child')
        const abandonedJobIds = run.jobs
          .filter((job) => (job.status === 'running' && !job.executionOwnerId && job.retryIntent?.state !== 'started')
            || (job.status === 'queued' && !this.options.documentDatabase))
          .map((job) => job.id)

        if (abandonedJobIds.length === 0) {
          return
        }

        if (hasParkedJob) {
          const failedJobIds = await this.failAbandonedJobs(runId, abandonedJobIds, now)
          if (failedJobIds.length > 0) {
            await this.recoverAbandonedJobs(runId, failedJobIds)
            count++
          }
          return
        }

        const failedJobIds = await this.failAbandonedJobs(runId, abandonedJobIds, now)
        if (failedJobIds.length > 0) {
          await this.recoverAbandonedJobs(runId, failedJobIds)
          count++
        }
      }),
    )

    if (count > 0) {
      this.logger.warn('Cleaned up stale runs from previous daemon process', { count })
    }
  }

  /**
   * Record abandoned jobs and their process identities in one revision.
   * Recovery uses the committed revision for subsequent process termination.
   */
  private async failAbandonedJobs(
    runId: string, jobIds: string[], finishedAt: string,
    expected?: Map<string, { owner: string | undefined; attempt: number }>,
    finalize = false,
  ): Promise<string[]> {
    const failed: string[] = []
    const retained: Array<{ jobId: string; jobStatus: JobRun['status'] }> = []
    const message = 'Daemon restarted — run was abandoned'
    await this.stateStore.updateRunIfRetrying(runId, (run) => {
      failed.length = 0
      retained.length = 0
      for (const jobId of jobIds) {
        const job = run.jobs.find((candidate) => candidate.id === jobId)
        if (!job) { continue }
        const previous = expected?.get(jobId)
        if (previous && ((job.executionOwnerId ?? job.retryIntent?.ownerInstanceId) !== previous.owner || job.attempt !== previous.attempt)) { continue }
        if (job.status !== 'running' && job.status !== 'queued') {
          retained.push({ jobId, jobStatus: job.status })
          continue
        }
        if (!finalize) {
          job.terminationPending = job.steps.some((step) => step.status === 'running' && !!step.processIdentity) || undefined
          job.recoveryPending = true
          failed.push(jobId)
          continue
        }
        if (!job.recoveryPending) { continue }
        job.recoveryPending = true
        for (const step of job.steps) {
          if (step.status !== 'running') { continue }
          assertTransition('step', step.status, 'failed')
          step.status = 'failed'
          step.error = {
            message: `${message}; outcome unknown. Inspect the external system before explicitly rerunning.`,
            details: { terminationReason: 'daemon-restart', outcome: 'unknown', processIdentity: step.processIdentity },
          }
          step.finishedAt = finishedAt
          step.eventSequence = run.eventSequence
        }
        assertTransition('job', job.status, 'failed')
        job.status = 'failed'
        job.error = {
          message,
          details: {
            terminationReason: 'daemon-restart',
            processIdentities: job.steps.flatMap((step) => step.processIdentity ? [step.processIdentity] : []),
          },
        }
        job.finishedAt = finishedAt
        job.eventSequence = run.eventSequence
        failed.push(jobId)
      }
      return true
    })
    for (const job of retained) {
      this.logger.debug('Restart reconciliation kept a job that is no longer abandoned', { runId, ...job })
    }
    return failed
  }

  private async terminateOwnedProcesses(run: WorkflowRun, jobIds: string[]): Promise<void> {
    for (const jobId of jobIds) {
      const job = run.jobs.find((candidate) => candidate.id === jobId)
      if (!job) { continue }
      for (const step of job.steps) {
        const identity = step.processIdentity
        const abandonedStep = job.terminationPending && step.status === 'failed'
          && step.error?.details?.['terminationReason'] === 'daemon-restart'
        if ((step.status !== 'running' && !abandonedStep) || !identity || !(await isProcessIdentityAlive(identity))) { continue }
        const processTarget = process.platform === 'darwin' || process.platform === 'linux' ? -identity.pid : identity.pid
        this.signalProcess(processTarget, 'SIGTERM')
        await new Promise<void>((resolve) => { setTimeout(resolve, 250) })
        if (await isProcessIdentityAlive(identity)) {
          this.signalProcess(processTarget, 'SIGKILL')
          await new Promise<void>((resolve) => { setTimeout(resolve, 100) })
        }
        if (await isProcessIdentityAlive(identity)) {
          throw new Error(`Workflow daemon could not terminate process ${identity.pid} during restart reconciliation`)
        }
      }
    }
  }

  private async terminateAbandonedProcesses(run: WorkflowRun, jobIds: string[]): Promise<void> {
    await this.terminateOwnedProcesses(run, jobIds)
    await this.stateStore.updateRunIfRetrying(run.id, (draft) => {
      let changed = false
      for (const job of draft.jobs) {
        if (jobIds.includes(job.id) && job.terminationPending) { job.terminationPending = undefined; changed = true }
      }
      return changed
    })
  }

  private async recoverAbandonedJobs(runId: string, jobIds: string[]): Promise<void> {
    // The recovery marker fences the previous owner while preserving process identity.
    const committed = await this.stateStore.getRun(runId)
    if (!committed) { return }
    await this.terminateAbandonedProcesses(committed, jobIds)
    await this.failAbandonedJobs(runId, jobIds, new Date().toISOString(), undefined, true)
    for (const job of committed.jobs.filter((candidate) => jobIds.includes(candidate.id))) {
      await this.cancelDownstreamJobs(runId, job.jobName, 'Daemon restarted — run was abandoned')
    }
    await this.checkRunCompletion(runId, jobIds[0]!)
    // Keep recovery discoverable until both cancellation and finalization finish.
    await this.stateStore.updateRunIfRetrying(runId, (draft) => {
      let changed = false
      for (const job of draft.jobs) {
        if (jobIds.includes(job.id) && job.recoveryPending) { job.recoveryPending = undefined; changed = true }
      }
      return changed
    })
  }

  private signalProcess(pid: number, signal: NodeJS.Signals): void {
    try {
      process.kill(pid, signal)
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ESRCH') { return }
      throw error
    }
  }

  /**
   * Resume interrupted jobs on daemon startup.
   * Re-queues jobs that were interrupted during previous shutdown.
   */
  async resumeInterruptedJobs(): Promise<void> {
    const runIds = await this.stateStore.getAllRunIds()

    // Process all runs in parallel
    const results = await Promise.all(
      runIds.map(async runId => {
        const run = await this.stateStore.getRun(runId)
        if (!run || !this.ownsRun(run)) { return 0 }

        if (run.activityControlState === 'paused') { return 0 }
        const interruptedJobs = run.jobs.filter(job => job.status === 'interrupted' && !job.recoveryPending
          && !this.jobHasUnknownOutcome(job) && job.retryIntent?.state !== 'started')

        // Process all interrupted jobs in this run in parallel
        await Promise.all(
          interruptedJobs.map(async job => {
            this.logger.info('Resuming interrupted job', { runId, jobId: job.id })

            const queued = await this.stateStore.updateRunIfRetrying(runId, draft => {
              if (draft.activityControlState || isTerminal(draft.status, 'run')) { return false }
              const current = draft.jobs.find(candidate => candidate.id === job.id)
              if (!current || current.status !== 'interrupted' || current.recoveryPending || this.jobHasUnknownOutcome(current)) { return false }
              assertTransition('job', current.status, 'queued')
              current.status = 'queued'
              current.startedAt = undefined
              current.finishedAt = undefined
              current.executionOwnerId = undefined
              current.eventSequence = draft.eventSequence
              return true
            })
            const queuedJob = queued?.jobs.find(candidate => candidate.id === job.id)
            if (queuedJob) { await this.scheduler.enqueueJob(runId, queuedJob, queuedJob.priority ?? 'normal') }
          }),
        )

        return interruptedJobs.length
      }),
    )

    const resumedCount = results.reduce((sum, count) => sum + count, 0)

    if (resumedCount > 0) {
      this.logger.info('Resumed interrupted jobs', { count: resumedCount })
    }
  }

  /**
   * Move permanently failed job to Dead Letter Queue.
   */
  /**
   * Record a dead-letter entry for a job that exhausted its retries. This is an
   * observability artifact only — it does NOT change the run status. The run
   * outcome is decided by checkRunCompletion (→ 'failed'). 'dlq' as a run status
   * is reserved for infrastructure failures and is no longer set here (B-029).
   */
  private async deadLetterJob(runId: string, jobId: string, error: Error): Promise<void> {
    this.logger.warn('Job dead-lettered after max retries', { runId, jobId })

    const dlqPath = workflowDeadLetterPath(this.options.projectId, workflowDeadLetterIdentity(runId, jobId))
    const run = await this.stateStore.getRun(runId)
    const job = run?.jobs.find((j) => j.id === jobId)
    const now = Date.now()
    const payload = Buffer.from(
      JSON.stringify({
        runId,
        jobId,
        jobName: job?.jobName,
        error: {
          message: error.message,
          stack: error.stack,
        },
        timestamp: new Date(now).toISOString(),
        expiresAt: now + WORKFLOW_SNAPSHOT_TTL_MS,
        attempts: job?.attempt || 0,
      }),
      'utf8',
    )

    await withStoragePathLock(this.options.storage, dlqPath, () =>
      this.options.storage.write(dlqPath, payload),
    )
  }

  async updateRun(
    runId: string,
    mutator: (run: WorkflowRun) => WorkflowRun | void,
  ): Promise<WorkflowRun | null> {
    const updated = await this.stateStore.updateRun(runId, mutator)
    if (updated) {
      await this.publishRunEvent(EVENT_NAMES.run.updated, updated)
    }
    return updated
  }

  /** Apply a synchronous, side effect free mutation, retrying revision conflicts. */
  async updateRunRetrying(runId: string, mutator: (run: WorkflowRun) => boolean): Promise<WorkflowRun | null> {
    const updated = await this.stateStore.updateRunIfRetrying(runId, mutator)
    if (updated) { await this.publishRunEvent(EVENT_NAMES.run.updated, updated) }
    return updated
  }

  async finalizeRun(
    runId: string,
    status: TerminalRunState,
    context: Partial<RunContext> = {},
  ): Promise<{ run: WorkflowRun | null; ancillaryFailures: WorkflowAncillaryFailure[] }> {
    const ancillaryFailures: WorkflowAncillaryFailure[] = []
    const updated = await this.transitionRunTerminal(runId, status, (run) => {
      const now = new Date().toISOString()
      run.finishedAt = now
      run.durationMs = computeDurationMs(run.startedAt ?? run.queuedAt, now)
      if (context.jobs) {
        run.jobs = context.jobs
      }
      if (context.steps) {
        // optional override steps already included in jobs
      }
      return run
    })

    if (updated) {
      await this.runAncillaryOperation(runId, '', 'concurrency.release', () => this.releaseConcurrencyAndScheduleNext(updated), ancillaryFailures)
      await this.runAncillaryOperation(runId, '', 'event.publish.run.finalized', () => this.publishRunEvent(
        status === 'failed' ? EVENT_NAMES.run.failed : status === 'cancelled' ? EVENT_NAMES.run.cancelled : EVENT_NAMES.run.finished,
        updated,
      ), ancillaryFailures)
      await this.runAncillaryOperation(runId, '', 'snapshot.create', () => this.snapshotTerminalRun(updated), ancillaryFailures)
    }

    return { run: updated, ancillaryFailures }
  }

  /**
   * Persist a snapshot for a run that just reached a terminal state, so it
   * can be replayed from any step later (`replayRun`, used by both
   * `workflow runs restart --from-step` and `rerun --failed-only`). Only
   * 'success'/'failed' carry meaningful step output data worth snapshotting.
   *
   * Shared by finalizeRun() and checkRunCompletion() — checkRunCompletion is
   * the run-completion path actually driven by the worker in production, so
   * without this call here, no snapshot is ever created outside of tests
   * that call finalizeRun() directly (issue #263).
   */
  private async snapshotTerminalRun(run: WorkflowRun): Promise<void> {
    if (run.status !== 'success' && run.status !== 'failed') {
      return
    }

    const stepOutputs: Record<string, Record<string, unknown>> = {}
    for (const job of run.jobs) {
      for (const step of job.steps) {
        if (step.outputs && Object.keys(step.outputs).length > 0) {
          stepOutputs[step.id] = step.outputs
        }
      }
    }

    await this.snapshotStorage.createSnapshot(run, stepOutputs, run.env ?? {})
  }

  async nextJob(signal?: AbortSignal): Promise<JobQueueEntry | null> {
    const retry = this.options.documentDatabase ? await this.nextDurableRetry(signal) : null
    const entry = await this.scheduler.dequeueJob(signal, retry?.priority)
    const admission = this.options.projectAdmission
    if (!entry) { return signal?.aborted ? null : retry }
    if (!admission) {
      if (!this.options.documentDatabase) { return entry }
      const run = await this.stateStore.getRun(entry.runId)
      return run && this.ownsRun(run) ? entry : null
    }
    try {
      return await admission.admit(async () => {
        const run = await this.stateStore.getRun(entry.runId)
        return run && this.ownsRun(run) ? entry : null
      })
    } catch (error) {
      if (admission.isUnavailable(error)) { return null }
      // A transient registry/storage failure must not discard this dispatch.
      // Requeue immediately (delayMs=0) for direct callers while suppressing
      // wake-up notification so WorkflowWorker backs off on the thrown error.
      await this.scheduler.reschedule(entry, 0, { notify: false })
      throw error
    }
  }

  private async nextDurableRetry(signal?: AbortSignal): Promise<JobQueueEntry | null> {
    if (!this.options.documentDatabase || signal?.aborted) { return null }
    const admission = this.options.projectAdmission
    const now = Date.now()
    for (const [id, until] of this.deferredRetrySelections) {
      if (until <= now) { this.deferredRetrySelections.delete(id) }
    }
    const runs = await this.stateStore.getDueRetryRuns(admission?.registrationId, now)
    const entries = runs.filter((run) => !isTerminal(run.status, 'run') && this.ownsRun(run)).flatMap((run) => run.jobs.flatMap((job) => {
      if (!hasPendingWorkflowRetry(job) || job.retryIntent.dueAt > now) { return [] }
      return [{
        id: `${job.id}:retry:${job.retryIntent.attempt}`, runId: run.id, jobId: job.id,
        jobName: job.jobName, priority: job.priority ?? this.scheduler.getDefaultPriority(),
        enqueuedAt: job.finishedAt ?? job.queuedAt, availableAt: job.retryIntent.dueAt,
        retryAttempt: job.retryIntent.attempt,
      }]
    }))
    const priority = { high: 0, normal: 1, low: 2 } as const
    const candidate = entries
      .filter((entry) => !this.deferredRetrySelections.has(entry.id))
      .sort((a, b) => priority[a.priority] - priority[b.priority] || a.availableAt - b.availableAt)[0]
    if (!candidate || signal?.aborted) { return null }
    try {
      return admission ? await admission.admit(() => signal?.aborted ? null : candidate) : candidate
    } catch (error) {
      if (admission?.isUnavailable(error) || admission?.isTransientlyUnavailable?.(error)) {
        this.retryAdmissionBackoffUntil = Date.now() + 1000
        return null
      }
      throw error
    }
  }

  async rescheduleJob(entry: JobQueueEntry, delayMs: number): Promise<void> {
    if (entry.retryAttempt !== undefined) {
      // The intent remains durable. Delay only this runtime's selection so
      // other jobs can run while preparation or admission is unavailable.
      const effectiveDelayMs = Math.max(1000, delayMs)
      this.deferredRetrySelections.set(entry.id, Date.now() + effectiveDelayMs)
      this.scheduler.notifyEnqueued(effectiveDelayMs)
      return
    }
    await this.scheduler.reschedule(entry, delayMs)
  }

  async publishRunEvent(
    type: WorkflowEventName,
    run: WorkflowRun,
  ): Promise<void> {
    await this.publishEvent({
      type,
      runId: run.id,
      payload: {
        status: run.status,
        name: run.name,
        version: run.version,
      },
    })
  }

  /**
   * Publish a log entry for real-time streaming to Studio UI.
   */
  async publishLog(
    runId: string,
    jobId: string,
    stepId: string,
    entry: { level: string; message: string; stream: string; lineNo: number; timestamp: string; meta?: Record<string, unknown> },
    stepName?: string,
  ): Promise<void> {
    await this.publishEvent({
      type: EVENT_NAMES.log.appended,
      runId,
      jobId,
      stepId,
      payload: stepName ? { ...entry, stepName } : entry,
    })
  }

  /**
   * Create a snapshot of the current run state
   */
  async createSnapshot(
    runId: string,
    stepOutputs: Record<string, Record<string, unknown>>,
    env: Record<string, string>,
    refs?: RunSnapshot['refs'],
  ): Promise<RunSnapshot | null> {
    const run = await this.getRun(runId)
    if (!run) {
      this.logger.warn('Cannot create snapshot: run not found', { runId })
      return null
    }

    return this.snapshotStorage.createSnapshot(run, stepOutputs, env, refs)
  }

  /**
   * Get a snapshot for a run
   */
  async getSnapshot(runId: string): Promise<RunSnapshot | null> {
    return this.snapshotStorage.getSnapshot(runId)
  }

  /** Recover an attempt saved before its queue delivery completed. */
  private async scheduleActivityRetry(run: WorkflowRun): Promise<void> {
    const published = await this.publishRunActivity(run)
    await this.scheduler.scheduleRun({
      ...published,
      jobs: published.jobs.filter(job => job.status === 'queued'),
    })
    await this.stateStore.updateRun(run.id, draft => { draft.activityRetryNeedsSchedule = undefined })
  }

  /**
   * Replay a run from a snapshot, optionally starting from a specific step
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity -- Replay orchestration: handles snapshot loading, step state transitions (before/at/after fromStep), env merging, job traversal, and conditional status reset logic
  async replayRun(
    runId: string,
    options: {
      fromStepId?: string
      controlReceiptId?: string
      stepOutputs?: Record<string, Record<string, unknown>>
      env?: Record<string, string>
      metadataOverrides?: Record<string, unknown>
    } = {},
  ): Promise<WorkflowRun | null> {
    if (options.controlReceiptId) {
      const existing = await this.getRun(options.controlReceiptId.replace(/^command-/, ''))
      if (existing) {
        if (existing.activityRetryNeedsSchedule) { await this.scheduleActivityRetry(existing) }
        return await this.getRun(existing.id) ?? existing
      }
    }
    // Load snapshot
    const snapshot = await this.snapshotStorage.getSnapshot(runId)
    if (!snapshot) {
      this.logger.warn('Cannot replay: snapshot not found', { runId })
      return null
    }

    if (snapshot.refs?.workspaceSnapshotId || snapshot.refs?.environmentSnapshotId) {
      if (!this.options.snapshotManager) {
        throw new Error('SnapshotManager is required for replay with infra snapshot references')
      }

      if (snapshot.refs.workspaceSnapshotId) {
        await this.options.snapshotManager.restoreSnapshot({
          snapshotId: snapshot.refs.workspaceSnapshotId,
          metadata: { source: 'workflow.replay', runId },
        })
      }

      if (snapshot.refs.environmentSnapshotId) {
        await this.options.snapshotManager.restoreSnapshot({
          snapshotId: snapshot.refs.environmentSnapshotId,
          metadata: { source: 'workflow.replay', runId },
        })
      }
    }

    // Restore run state
    const restoredRun = snapshot.run
    requireWorkflowId(restoredRun)

    // Restore env if provided
    if (options.env) {
      restoredRun.env = { ...snapshot.env, ...options.env }
    } else {
      restoredRun.env = snapshot.env
    }

    // Validate fromStepId before any state mutation — a non-existent ID must be
    // a hard error (404), not a silent success that saves a broken run state.
    if (options.fromStepId) {
      const stepExists = restoredRun.jobs.some(job =>
        job.steps.some(s => s.id === options.fromStepId),
      )
      if (!stepExists) {
        throw new Error(`Step not found: ${options.fromStepId}`)
      }
    }

    // If fromStepId is specified, mark all steps before it as completed.
    // foundStep is declared outside the job loop so jobs after the job
    // containing fromStepId have all their steps correctly reset to queued.
    if (options.fromStepId) {
      let foundStep = false
      const restartJob = restoredRun.jobs.find((job) =>
        job.steps.some((step) => step.id === options.fromStepId),
      )
      for (const job of restoredRun.jobs) {
        if (job.status === 'success' && job !== restartJob) {
          continue
        }
        for (const step of job.steps) {
          if (step.id === options.fromStepId) {
            foundStep = true
            step.status = 'queued'
            step.startedAt = undefined
            step.finishedAt = undefined
            continue
          }
          if (!foundStep) {
            // Mark previous steps as completed
            if (step.status === 'running' || step.status === 'queued') {
              step.status = 'success'
              step.finishedAt = step.finishedAt ?? new Date().toISOString()
            }
          } else {
            // Reset steps after the target step
            step.status = 'queued'
            step.startedAt = undefined
            step.finishedAt = undefined
          }
        }
      }
    } else {
      // Reset all steps to queued
      for (const job of restoredRun.jobs) {
        for (const step of job.steps) {
          step.status = 'queued'
          step.startedAt = undefined
          step.finishedAt = undefined
        }
      }
    }

    // Create a new run identity before rebuilding its nested job and step IDs.
    const newRunId = options.controlReceiptId ? options.controlReceiptId.replace(/^command-/, '') : randomUUID()
    const newNow = new Date().toISOString()

    // A replay is a new run with new identities. Keep completed work before a
    // restart point, and make every job with queued work executable again.
    const replayJobs = restoredRun.jobs.map((job) => {
      const jobId = `${newRunId}:${job.jobName}`
      const steps = job.steps.map((step) => {
        const completed = step.status === 'success' || step.status === 'skipped'
        return {
          ...step,
          processIdentity: undefined,
          activityId: undefined, activityReceiptId: undefined, approvalInteractionId: undefined,
          id: `${jobId}:${step.index}`,
          runId: newRunId,
          jobId,
          queuedAt: completed ? step.queuedAt : newNow,
          startedAt: completed ? step.startedAt : undefined,
          finishedAt: completed ? step.finishedAt : undefined,
          durationMs: completed ? step.durationMs : undefined,
          attempt: 0,
          outputs: completed ? step.outputs : undefined,
          error: completed ? step.error : undefined,
        }
      })
      const completed = steps.every((step) => step.status === 'success' || step.status === 'skipped')
      return {
        ...job,
        recoveryPending: undefined, terminationPending: undefined, executionOwnerId: undefined, retryIntent: undefined,
        id: jobId,
        runId: newRunId,
        status: completed ? 'success' as const : 'queued' as const,
        queuedAt: newNow,
        startedAt: completed ? job.startedAt : undefined,
        finishedAt: completed ? job.finishedAt : undefined,
        durationMs: completed ? job.durationMs : undefined,
        attempt: 0,
        error: completed ? job.error : undefined,
        steps,
      }
    })

    // Reconstruct job.blocked and job.pendingDependencies based on the reset
    // step state. In a completed run all jobs have blocked=false, so without
    // this step scheduleRun would enqueue all jobs simultaneously, ignoring
    // declared dependency ordering (needs: [...]).
    const isJobComplete = (job: JobRun): boolean =>
      job.steps.every(s => s.status === 'success' || s.status === 'skipped')

    for (const job of replayJobs) {
      if (!job.needs || job.needs.length === 0) {
        job.blocked = false
        job.pendingDependencies = []
        continue
      }
      const pendingDeps = job.needs.filter(depName => {
        const depJob = restoredRun.jobs.find(j => j.jobName === depName)
        return depJob !== undefined && !isJobComplete(depJob)
      })
      job.pendingDependencies = pendingDeps
      job.blocked = pendingDeps.length > 0
    }

    // Create a new run ID so the original run's history is preserved.
    // Overwriting the same ID would destroy history and corrupt state if the
    // original run's worker is still live (race condition).
    const newRun: WorkflowRun = {
      ...restoredRun,
      activityId: undefined,
      activityParentId: options.controlReceiptId ? restoredRun.activityId : restoredRun.activityParentId,
      activityControlState: undefined,
      activityControlReceiptId: undefined,
      activityRetryNeedsSchedule: options.controlReceiptId ? true : undefined,
      id: newRunId,
      jobs: replayJobs,
      status: 'queued',
      createdAt: newNow,
      queuedAt: newNow,
      startedAt: undefined,
      finishedAt: undefined,
      durationMs: undefined,
      result: undefined,
    }

    for (const job of newRun.jobs) { job.retryIntent = undefined }

    if (options.metadataOverrides) {
      newRun.metadata = {
        ...(newRun.metadata ?? {}),
        ...options.metadataOverrides,
      }
    }

    // Save the new run (original run at its own ID is untouched)
    const admission = this.options.projectAdmission
    if (admission) {
      newRun.metadata = { ...newRun.metadata, workflowRegistrationId: admission.registrationId }
      await admission.admit(() => this.stateStore.saveRun(newRun))
    } else {
      await this.stateStore.saveRun(newRun)
    }
    if (options.controlReceiptId) {
      await this.scheduleActivityRetry(newRun)
    } else {
      if (this.options.activityService) { await this.publishRunActivity(newRun) }
      await this.scheduler.scheduleRun(newRun)
    }

    this.logger.info('Run replayed as new run from snapshot', {
      originalRunId: runId,
      newRunId,
      fromStepId: options.fromStepId,
    })

    return options.controlReceiptId ? await this.getRun(newRun.id) ?? newRun : newRun
  }

  /**
   * Delete a snapshot
   */
  async deleteSnapshot(runId: string): Promise<void> {
    await this.snapshotStorage.deleteSnapshot(runId)
  }

  /**
   * Get all active workflow executions (running or queued).
   * Returns array of WorkflowRun objects with status 'running' or 'queued'.
   */
  async getActiveExecutions(): Promise<WorkflowRun[]> {
    // Get all run IDs from sorted set index
    const runIds = await this.stateStore.getAllRunIds()

    // Fetch all runs in parallel and filter for active ones
    const runs = await Promise.all(runIds.map(id => this.stateStore.getRun(id)))

    return runs.filter(
      (run): run is WorkflowRun =>
        run !== null && this.ownsRun(run) && (run.status === 'running' || run.status === 'queued'),
    )
  }

  /**
   * Get all workflow runs (all statuses).
   * Returns array of all WorkflowRun objects ordered by creation time.
   */
  async getAllRuns(): Promise<WorkflowRun[]> {
    // Get all run IDs from sorted set index
    const runIds = await this.stateStore.getAllRunIds()

    // Fetch all runs in parallel and filter out nulls
    const runs = await Promise.all(runIds.map(id => this.stateStore.getRun(id)))

    return runs.filter((run): run is WorkflowRun => run !== null)
  }

  /**
   * List all workflow runs.
   * Returns array of all runs in the system.
   * Alias for getAllRuns() - maintained for backward compatibility.
   */
  async listRuns(): Promise<WorkflowRun[]> {
    return this.getAllRuns()
  }

  /**
   * Get workflow engine metrics.
   * Returns statistics about runs, jobs, and system health.
   */
  // eslint-disable-next-line sonarjs/cognitive-complexity -- Metrics aggregation: iterates all runs and jobs, counts by status (6 run statuses + 4 job statuses), handles nulls
  async getMetrics(): Promise<{
    runs: {
      total: number
      queued: number
      running: number
      success: number
      failed: number
      cancelled: number
      dlq: number
    }
    jobs: {
      total: number
      queued: number
      running: number
      success: number
      failed: number
    }
  }> {
    // Get all run IDs
    const runIds = await this.stateStore.getAllRunIds()

    const metrics = {
      runs: {
        total: 0,
        queued: 0,
        running: 0,
        success: 0,
        failed: 0,
        cancelled: 0,
        dlq: 0,
      },
      jobs: {
        total: 0,
        queued: 0,
        running: 0,
        success: 0,
        failed: 0,
      },
    }

    // Fetch all runs in parallel
    const runs = await Promise.all(runIds.map(id => this.stateStore.getRun(id)))

    // Aggregate metrics from all runs
    for (const run of runs) {
      if (!run) {continue}

      metrics.runs.total++

      // Count run status
      if (run.status === 'queued') {metrics.runs.queued++}
      else if (run.status === 'running') {metrics.runs.running++}
      else if (run.status === 'success') {metrics.runs.success++}
      else if (run.status === 'failed') {metrics.runs.failed++}
      else if (run.status === 'cancelled') {metrics.runs.cancelled++}
      else if (run.status === 'dlq') {metrics.runs.dlq++}

      // Count job statuses
      for (const job of run.jobs) {
        metrics.jobs.total++
        if (job.status === 'queued') {metrics.jobs.queued++}
        else if (job.status === 'running') {metrics.jobs.running++}
        else if (job.status === 'success') {metrics.jobs.success++}
        else if (job.status === 'failed') {metrics.jobs.failed++}
      }
    }

    return metrics
  }
}

function computeDurationMs(
  startedAt: string | undefined,
  finishedAt: string,
): number | undefined {
  if (!startedAt) {
    return undefined
  }
  const start = Date.parse(startedAt)
  const end = Date.parse(finishedAt)
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return undefined
  }
  return Math.max(0, end - start)
}
