import { randomUUID } from 'node:crypto'
import { IDEMPOTENCY_TTL_ENV } from '@kb-labs/workflow-constants'
import type {
  JobRun,
  JobSpec,
  StepRun,
  WorkflowRun,
} from '@kb-labs/workflow-contracts'
import type { ICache } from '@kb-labs/core-platform'
import type { StateStore } from './state-store'
import { isUniqueConstraintError, withCacheKeyLock, type ConcurrencyManager } from './concurrency-manager'
import type {
  EngineLogger,
  CreateRunInput,
  ConcurrencyPolicy,
  SubmitAutomationInput,
  SubmitAutomationResult,
} from './types'

const DEFAULT_IDEMPOTENCY_TTL_MS = 1000 * 60 * 60 * 24 // 24h
const PENDING_ADMISSION_RESERVATION_TTL_MS = 30_000
const ADMISSION_POLL_MAX_ATTEMPTS = 25
const ADMISSION_POLL_BASE_MS = 10
const ADMISSION_POLL_MAX_MS = 100
const ADMISSION_CLAIM_MAX_RETRIES = 3
const CANCEL_REPLACE_MAX_ATTEMPTS = 5
const UNRESOLVED_OWNER_POLL_MAX_ATTEMPTS = 10
const UNRESOLVED_OWNER_POLL_INTERVAL_MS = 15

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

export interface SubmitAutomationHooks {
  onCancelRun?: (runId: string) => Promise<void>
  onLockReleased?: (group: string) => Promise<void>
}

function resolveIdempotencyTtlMs(explicit?: number): number {
  if (typeof explicit === 'number' && explicit > 0) {
    return explicit
  }
  const envValue = process.env[IDEMPOTENCY_TTL_ENV]
  const parsed = envValue ? Number(envValue) : undefined
  if (parsed && Number.isFinite(parsed) && parsed > 0) {
    return parsed
  }
  return DEFAULT_IDEMPOTENCY_TTL_MS
}

export interface RunCoordinatorOptions {
  idempotencyTtlMs?: number
}

export class RunCoordinator {
  private readonly cache: ICache
  private readonly idempotencyTtlMs: number
  private readonly inFlightAdmissions = new Map<string, Promise<SubmitAutomationResult>>()

  constructor(
    cache: ICache,
    private readonly stateStore: StateStore,
    private readonly concurrencyManager: ConcurrencyManager,
    private readonly logger: EngineLogger,
    options: RunCoordinatorOptions = {},
  ) {
    this.cache = cache
    this.idempotencyTtlMs = resolveIdempotencyTtlMs(options.idempotencyTtlMs)
  }

  async ensureRun(input: CreateRunInput): Promise<WorkflowRun> {
    if (input.idempotencyKey) {
      const existing = await this.loadByIdempotencyKey(input.idempotencyKey)
      if (existing) {
        this.logger.info('Idempotent workflow run reused', {
          runId: existing.id,
          idempotencyKey: input.idempotencyKey,
        })
        return existing
      }
    }

    const runId = randomUUID()
    const now = new Date().toISOString()

    let attemptedLockAcquire = false
    let lockAcquired = false
    let attemptedSaveRun = false
    let runPersisted = false
    try {
      if (input.concurrencyGroup) {
        attemptedLockAcquire = true
        const acquired = await this.concurrencyManager.acquire(
          input.concurrencyGroup,
          runId,
        )

        if (!acquired) {
          attemptedLockAcquire = false
          const active = await this.concurrencyManager.getActiveRun(
            input.concurrencyGroup,
          )
          const message = active
            ? `Concurrency group ${input.concurrencyGroup} already locked by run ${active}`
            : `Failed to acquire concurrency lock for ${input.concurrencyGroup}`
          this.logger.warn(message, {
            concurrencyGroup: input.concurrencyGroup,
            activeRunId: active,
          })
          throw new Error(message)
        }
        lockAcquired = true
      }

      const run = this.buildInitialRun(input, runId, now)
      attemptedSaveRun = true
      await this.stateStore.saveRun(run)
      runPersisted = true

      if (input.idempotencyKey) {
        await this.registerIdempotencyKey(input.idempotencyKey, run.id)
      }

      this.logger.info('Workflow run created', {
        runId: run.id,
        name: run.name,
        version: run.version,
      })

      return run
    } catch (error) {
      if (!runPersisted && input.concurrencyGroup && (lockAcquired || attemptedLockAcquire)) {
        const persisted = attemptedSaveRun
          ? await this.stateStore.getRun(runId).catch(() => null)
          : null
        if (!persisted) {
          await this.releaseConcurrencyConditionally(input.concurrencyGroup, runId)
        }
      }
      throw error
    }
  }

  async submitAutomation(
    input: SubmitAutomationInput,
    hooks?: SubmitAutomationHooks,
  ): Promise<SubmitAutomationResult> {
    const admissionKey = input.idempotencyKey
      ? `admission:${input.projectId}:${input.subscriptionId}:${input.idempotencyKey}`
      : undefined

    if (!admissionKey) {
      return this.admitAutomation(input, undefined, hooks)
    }

    const existingFlight = this.inFlightAdmissions.get(admissionKey)
    if (existingFlight) {
      const result = await existingFlight
      if (result.status === 'suppressed') {
        return { ...result }
      }
      return {
        status: 'reused',
        run: result.run,
      }
    }

    const flight = this.admitAutomation(input, admissionKey, hooks)
    this.inFlightAdmissions.set(admissionKey, flight)
    try {
      return await flight
    } finally {
      if (this.inFlightAdmissions.get(admissionKey) === flight) {
        this.inFlightAdmissions.delete(admissionKey)
      }
    }
  }

  private async admitAutomation(
    input: SubmitAutomationInput,
    admissionKey: string | undefined,
    hooks?: SubmitAutomationHooks,
  ): Promise<SubmitAutomationResult> {
    const policy: ConcurrencyPolicy = input.concurrencyPolicy ?? 'error'

    for (let attempt = 0; attempt < ADMISSION_CLAIM_MAX_RETRIES; attempt += 1) {
      const runId = randomUUID()
      const now = new Date().toISOString()

      if (admissionKey) {
        const pendingTtlMs = Math.min(
          PENDING_ADMISSION_RESERVATION_TTL_MS,
          this.idempotencyTtlMs,
        )
        const claimed = await withCacheKeyLock(this.cache, admissionKey, () =>
          this.cache.setIfNotExists(
            admissionKey,
            runId,
            pendingTtlMs,
          ),
        )
        if (!claimed) {
          const resolved = await this.waitForAdmittedRun(admissionKey)
          if (resolved === 'retry') {
            continue
          }
          this.logger.info('Atomic automation admission reused', {
            runId: resolved.id,
            admissionKey,
            projectId: input.projectId,
            subscriptionId: input.subscriptionId,
          })
          return { status: 'reused', run: resolved }
        }
      }

      let attemptedLockAcquire = false
      let lockAcquired = false
      let attemptedSaveRun = false
      let runPersisted = false
      let cancelledRunId: string | undefined

      try {
        if (admissionKey) {
          const existing = await this.stateStore.findRunByAdmissionKey(admissionKey)
          if (existing) {
            await this.promoteAdmissionKey(admissionKey, runId, existing.id)
            this.logger.info('Durable automation admission reused', {
              runId: existing.id,
              admissionKey,
              projectId: input.projectId,
              subscriptionId: input.subscriptionId,
            })
            return { status: 'reused', run: existing }
          }
        }

        if (input.concurrencyGroup) {
          attemptedLockAcquire = true
          const acquired = await this.concurrencyManager.acquire(
            input.concurrencyGroup,
            runId,
          )

          if (!acquired) {
            attemptedLockAcquire = false
            const activeRunId = await this.concurrencyManager.getActiveRun(
              input.concurrencyGroup,
            )

            if (policy === 'skip') {
              await this.releaseAdmissionKey(admissionKey, runId)
              this.logger.info('Automation run suppressed by concurrency policy', {
                concurrencyGroup: input.concurrencyGroup,
                activeRunId,
                projectId: input.projectId,
                subscriptionId: input.subscriptionId,
              })
              return {
                status: 'suppressed',
                ...(activeRunId ? { activeRunId } : {}),
                reason: 'concurrency_skip',
              }
            }

            if (policy === 'queue') {
              const run = this.buildInitialRun(input, runId, now, admissionKey)
              attemptedSaveRun = true
              await this.stateStore.saveRun(run)
              runPersisted = true
              await this.promoteAdmissionKey(admissionKey, run.id)
              await this.concurrencyManager.enqueue(input.concurrencyGroup, run.id)
              const currentActive = await this.concurrencyManager.getActiveRun(input.concurrencyGroup)
              if (!currentActive) {
                const reacquired = await this.concurrencyManager.acquire(input.concurrencyGroup, run.id)
                if (reacquired) {
                  lockAcquired = true
                  await this.concurrencyManager.removeFromQueue(input.concurrencyGroup, run.id)
                  this.logger.info('Automation run acquired free concurrency lock after enqueue', {
                    runId: run.id,
                    concurrencyGroup: input.concurrencyGroup,
                    projectId: input.projectId,
                    subscriptionId: input.subscriptionId,
                  })
                  return {
                    status: 'admitted',
                    run,
                  }
                }
              }
              this.logger.info('Automation run queued by concurrency policy', {
                runId: run.id,
                concurrencyGroup: input.concurrencyGroup,
                activeRunId,
                projectId: input.projectId,
                subscriptionId: input.subscriptionId,
              })
              return {
                status: 'queued',
                run,
                ...(activeRunId ? { activeRunId } : {}),
              }
            }

            if (policy === 'cancel-in-progress') {
              attemptedLockAcquire = true
              const replaced = await this.replaceActiveRun(
                input.concurrencyGroup,
                activeRunId,
                runId,
                admissionKey,
                hooks,
              )
              if ('reusedRun' in replaced) {
                attemptedLockAcquire = false
                await this.promoteDurableAdmissionKey(admissionKey!, replaced.reusedRun.id)
                await this.releaseAdmissionKey(admissionKey, runId)
                this.logger.info('Duplicate admission avoided cancelling its own winning run', {
                  runId: replaced.reusedRun.id,
                  discardedRunId: runId,
                  admissionKey,
                  projectId: input.projectId,
                  subscriptionId: input.subscriptionId,
                })
                return { status: 'reused', run: replaced.reusedRun }
              }
              lockAcquired = true
              cancelledRunId = replaced.cancelledRunId
            } else {
              const message = activeRunId
                ? `Concurrency group ${input.concurrencyGroup} already locked by run ${activeRunId}`
                : `Failed to acquire concurrency lock for ${input.concurrencyGroup}`
              this.logger.warn(message, {
                concurrencyGroup: input.concurrencyGroup,
                activeRunId,
              })
              throw new Error(message)
            }
          } else {
            lockAcquired = true
          }
        }

        const run = this.buildInitialRun(input, runId, now, admissionKey)
        attemptedSaveRun = true
        await this.stateStore.saveRun(run)
        runPersisted = true
        await this.promoteAdmissionKey(admissionKey, run.id)

        this.logger.info('Automation workflow run admitted', {
          runId: run.id,
          name: run.name,
          version: run.version,
          projectId: input.projectId,
          subscriptionId: input.subscriptionId,
          ...(cancelledRunId ? { cancelledRunId } : {}),
        })

        return {
          status: 'admitted',
          run,
          ...(cancelledRunId ? { cancelledRunId } : {}),
        }
      } catch (error) {
        if (!runPersisted) {
          const persisted = attemptedSaveRun
            ? await this.stateStore.getRun(runId).catch(() => null)
            : null
          if (!persisted) {
            const shouldReleaseLock = Boolean(input.concurrencyGroup && (lockAcquired || attemptedLockAcquire))
            if (admissionKey && isUniqueConstraintError(error)) {
              const existing = await this.stateStore.findRunByAdmissionKey(admissionKey)
              if (existing) {
                if (shouldReleaseLock && input.concurrencyGroup) {
                  await this.releaseConcurrencyConditionally(input.concurrencyGroup, runId)
                  await this.invokeLockReleasedHook(hooks, input.concurrencyGroup, runId)
                }
                await this.promoteDurableAdmissionKey(admissionKey, existing.id)
                this.logger.info('Durable automation admission conflict resolved by reusing existing run', {
                  runId: existing.id,
                  discardedRunId: runId,
                  admissionKey,
                  projectId: input.projectId,
                  subscriptionId: input.subscriptionId,
                })
                return { status: 'reused', run: existing }
              }
            }
            let released = false
            if (shouldReleaseLock && input.concurrencyGroup) {
              released = await this.releaseConcurrencyConditionally(input.concurrencyGroup, runId)
            }
            await this.releaseAdmissionKey(admissionKey, runId)
            if (shouldReleaseLock && input.concurrencyGroup && (lockAcquired || released)) {
              await this.invokeLockReleasedHook(hooks, input.concurrencyGroup, runId)
            }
          }
        }
        throw error
      }
    }

    throw new Error(
      `Failed to claim admission reservation for ${admissionKey ?? input.subscriptionId} after ${ADMISSION_CLAIM_MAX_RETRIES} attempts`,
    )
  }

  private async replaceActiveRun(
    group: string,
    initialActiveRunId: string | null,
    nextRunId: string,
    admissionKey: string | undefined,
    hooks?: SubmitAutomationHooks,
  ): Promise<{ reusedRun: WorkflowRun } | { cancelledRunId?: string }> {
    let targetRunId = initialActiveRunId
    const cancelledIds = new Set<string>()

    for (let attempt = 0; attempt < CANCEL_REPLACE_MAX_ATTEMPTS; attempt += 1) {
      if (targetRunId) {
        const activeTargetId = targetRunId
        let targetRun = await this.stateStore.getRun(activeTargetId)
        if (!targetRun) {
          let ownerChanged = false
          for (let waitAttempt = 0; waitAttempt < UNRESOLVED_OWNER_POLL_MAX_ATTEMPTS; waitAttempt += 1) {
            if (admissionKey) {
              const byAdmission = await this.stateStore.findRunByAdmissionKey(admissionKey)
              if (byAdmission) {
                return { reusedRun: byAdmission }
              }
            }
            await sleep(UNRESOLVED_OWNER_POLL_INTERVAL_MS)
            targetRun = await this.stateStore.getRun(activeTargetId)
            if (targetRun) {
              break
            }
            if (admissionKey) {
              const byAdmission = await this.stateStore.findRunByAdmissionKey(admissionKey)
              if (byAdmission) {
                return { reusedRun: byAdmission }
              }
            }
            const currentOwner = await this.concurrencyManager.getActiveRun(group)
            if (currentOwner !== activeTargetId) {
              targetRunId = currentOwner
              ownerChanged = true
              break
            }
          }
          if (ownerChanged) {
            continue
          }
          if (!targetRun) {
            const currentOwner = await this.concurrencyManager.getActiveRun(group)
            if (currentOwner === activeTargetId) {
              throw new Error(
                `Concurrency owner ${activeTargetId} is unresolved; refusing destructive cancel-in-progress`,
              )
            }
            targetRunId = currentOwner
            continue
          }
        }
        if (admissionKey && targetRun.metadata?.admissionKey === admissionKey) {
          return { reusedRun: targetRun }
        }
        if (!cancelledIds.has(activeTargetId)) {
          await hooks?.onCancelRun?.(activeTargetId)
          cancelledIds.add(activeTargetId)
        }
        const replaced = await this.concurrencyManager.replace(
          group,
          activeTargetId,
          nextRunId,
        )
        if (replaced.replaced) {
          return { cancelledRunId: replaced.previousRunId ?? activeTargetId }
        }
        targetRunId = replaced.previousRunId
        continue
      }

      const acquired = await this.concurrencyManager.acquire(group, nextRunId)
      if (acquired) {
        return {}
      }
      targetRunId = await this.concurrencyManager.getActiveRun(group)
    }

    throw new Error(
      `Failed to replace active run lock for concurrency group ${group}`,
    )
  }

  private async waitForAdmittedRun(
    admissionKey: string,
  ): Promise<WorkflowRun | 'retry'> {
    let delayMs = ADMISSION_POLL_BASE_MS
    let lastClaimedRunId: string | null = null

    for (let attempt = 0; attempt < ADMISSION_POLL_MAX_ATTEMPTS; attempt += 1) {
      const claimedRunId = await this.cache.get<string>(admissionKey)
      if (!claimedRunId) {
        return 'retry'
      }
      lastClaimedRunId = claimedRunId
      const existing = (await this.stateStore.getRun(claimedRunId))
        ?? (await this.stateStore.findRunByAdmissionKey(admissionKey))
      if (existing) {
        return existing
      }
      await sleep(delayMs)
      delayMs = Math.min(delayMs * 2, ADMISSION_POLL_MAX_MS)
    }

    throw new Error(
      `Timed out waiting for admitted run ${lastClaimedRunId ?? 'unknown'} for admission key ${admissionKey}`,
    )
  }

  private async promoteAdmissionKey(
    admissionKey: string | undefined,
    expectedRunId: string,
    targetRunId: string = expectedRunId,
  ): Promise<void> {
    if (!admissionKey) {
      return
    }
    await withCacheKeyLock(this.cache, admissionKey, async () => {
      const current = await this.cache.get<string>(admissionKey)
      if (current === expectedRunId) {
        await this.cache.set(admissionKey, targetRunId, this.idempotencyTtlMs)
      }
    })
  }

  private async promoteDurableAdmissionKey(
    admissionKey: string,
    targetRunId: string,
  ): Promise<void> {
    await withCacheKeyLock(this.cache, admissionKey, async () => {
      await this.cache.set(admissionKey, targetRunId, this.idempotencyTtlMs)
    })
  }

  private async releaseConcurrencyConditionally(
    group: string,
    runId: string,
  ): Promise<boolean> {
    try {
      await this.concurrencyManager.release(group, runId)
      return true
    } catch (releaseError) {
      this.logger.warn('Failed to conditionally release concurrency lock after failure', {
        concurrencyGroup: group,
        runId,
        error: releaseError instanceof Error ? releaseError.message : String(releaseError),
      })
      return false
    }
  }

  private async invokeLockReleasedHook(
    hooks: SubmitAutomationHooks | undefined,
    group: string,
    runId: string,
  ): Promise<void> {
    if (!hooks?.onLockReleased) {
      return
    }
    try {
      await hooks.onLockReleased(group)
    } catch (error) {
      this.logger.warn('Failed to hand off concurrency group after lock release', {
        concurrencyGroup: group,
        runId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async releaseAdmissionKey(
    admissionKey: string | undefined,
    runId: string,
  ): Promise<void> {
    if (!admissionKey) {
      return
    }
    await withCacheKeyLock(this.cache, admissionKey, async () => {
      const current = await this.cache.get<string>(admissionKey)
      if (current === runId) {
        await this.cache.delete(admissionKey)
      }
    })
  }

  private buildInitialRun(
    input: CreateRunInput,
    runId: string,
    timestamp: string,
    admissionKey?: string,
  ): WorkflowRun {
    const jobs: JobRun[] = []

    for (const [jobName, jobSpec] of Object.entries(
      input.spec.jobs,
    ) as Array<[string, JobSpec]>) {
      const jobId = `${runId}:${jobName}`
      const needs = Array.isArray(jobSpec.needs) ? [...jobSpec.needs] : []
      const priority = jobSpec.priority ?? 'normal'
      const effectiveTarget = jobSpec.target ?? input.spec.target
      const effectiveIsolation = jobSpec.isolation ?? input.spec.isolation
      const stepRuns: StepRun[] = jobSpec.steps.map((step, index) => ({
        id: `${jobId}:${index}`,
        runId,
        jobId,
        name: step.name,
        index,
        status: 'queued',
        eventSequence: 0,
        queuedAt: timestamp,
        attempt: 0,
        timeoutMs: step.timeoutMs,
        continueOnError: step.continueOnError,
        spec: step,
      }))

      jobs.push({
        id: jobId,
        runId,
        jobName,
        status: 'queued',
        eventSequence: 0,
        runsOn: jobSpec.runsOn,
        queuedAt: timestamp,
        attempt: 0,
        steps: stepRuns,
        concurrency: jobSpec.concurrency,
        retries: jobSpec.retries,
        timeoutMs: jobSpec.timeoutMs,
        target: effectiveTarget,
        isolation: effectiveIsolation,
        artifacts: jobSpec.artifacts,
        env: jobSpec.env,
        secrets: jobSpec.secrets,
        hooks: jobSpec.hooks,
        needs,
        pendingDependencies: [...needs],
        blocked: needs.length > 0,
        priority,
        if: jobSpec.if,
        ...(jobSpec.outputs ? { outputDeclarations: jobSpec.outputs } : {}),
      })
    }

    const workflowRun: WorkflowRun = {
      id: runId,
      ...(input.activityTenantId ? { activityTenantId: input.activityTenantId } : {}),
      ...(input.activityParentId ? { activityParentId: input.activityParentId } : {}),
      name: input.spec.name,
      version: input.spec.version,
      status: 'queued',
      eventSequence: 0,
      createdAt: timestamp,
      queuedAt: timestamp,
      trigger: input.trigger,
      env: input.env ?? input.spec.env,
      inputs: input.inputs,
      secrets: input.spec.secrets,
      jobs,
      metadata: {
        idempotencyKey: input.idempotencyKey,
        concurrencyGroup: input.concurrencyGroup,
        target: input.spec.target,
        isolation: input.spec.isolation,
        outputDeclarations: input.spec.outputs,
        ...input.metadata,
        ...(admissionKey ? { admissionKey } : {}),
      },
      artifacts: [],
    }

    return workflowRun
  }

  private async registerIdempotencyKey(
    key: string,
    runId: string,
  ): Promise<void> {
    const cacheKey = `kb:idempotency:${key}`
    const registered = await this.cache.setIfNotExists(
      cacheKey,
      runId,
      this.idempotencyTtlMs,
    )

    if (!registered) {
      const existingRunId = await this.cache.get<string>(cacheKey)
      if (existingRunId) {
        const existing = await this.stateStore.getRun(existingRunId)
        if (existing) {
          throw new Error(
            `Idempotency key ${key} already associated with run ${existingRunId}`,
          )
        }
      }
      throw new Error(`Failed to register idempotency key ${key}`)
    }
  }

  private async loadByIdempotencyKey(
    key: string,
  ): Promise<WorkflowRun | null> {
    const cacheKey = `kb:idempotency:${key}`
    const existingRunId = await this.cache.get<string>(cacheKey)
    if (!existingRunId) {
      return null
    }
    return this.stateStore.getRun(existingRunId)
  }

  async releaseConcurrency(run: WorkflowRun): Promise<void> {
    const group = run.metadata?.concurrencyGroup
    if (!group) {
      return
    }
    await this.concurrencyManager.release(group, run.id)
    this.logger.debug('Released concurrency group', {
      runId: run.id,
      group,
    })
  }
}
