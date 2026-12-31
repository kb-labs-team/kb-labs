import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform'
import type { JobRun, WorkflowRun } from '@kb-labs/workflow-contracts'
import { isActive, isTerminal } from '@kb-labs/workflow-constants'

const COLLECTION = 'workflow_run_records_v1'
const OWNER_COLLECTION = 'workflow_runtime_leases_v1'

export class WorkflowRuntimeLeaseLostError extends Error {
  constructor() {
    super('Workflow runtime lease expired or was lost. Restart the runtime before continuing.')
    this.name = 'WorkflowRuntimeLeaseLostError'
  }
}

interface OwnerLease extends BaseDocument {
  projectId: string
  ownerId: string
  expiresAt: number
}

interface RunDocument extends BaseDocument {
  projectId: string
  runId: string
  revision: number
  registrationId: string | null
  admissionKey?: string | null
  admissionDedupKey?: string
  nextRetryAt: number | null
  hasStartedRetry: boolean
  hasActiveWork?: boolean
  payload: string
}

export class WorkflowRunConflictError extends Error {
  constructor(runId: string) {
    super(`Workflow run ${runId} changed while it was being written`)
    this.name = 'WorkflowRunConflictError'
  }
}

export class WorkflowRunDocuments {
  private collectionReady: Promise<void> | undefined
  private leasesReady: Promise<void> | undefined
  private activeBackfilled = false
  private readonly initializedOwners = new Set<string>()

  constructor(private readonly database: IDocumentDatabase, private readonly projectId: string) {}

  private ready(): Promise<void> {
    this.collectionReady ??= this.database.ensureCollection(COLLECTION, { indexes: [
      { path: ['projectId', 'runId'], unique: true },
      { path: ['projectId', 'admissionKey'] },
      { path: 'admissionDedupKey', unique: true },
      { path: ['projectId', 'registrationId', 'nextRetryAt'] },
      { path: ['projectId', 'hasStartedRetry'] },
      { path: ['projectId', 'hasActiveWork'] },
    ] }).catch((error: unknown) => {
      this.collectionReady = undefined
      throw error
    })
    return this.collectionReady
  }

  async find(runId: string): Promise<RunDocument | null> {
    await this.ready()
    return (await this.database.find<RunDocument>(COLLECTION, { projectId: this.projectId, runId }, { limit: 1 }))[0] ?? null
  }

  async findByAdmissionKey(admissionKey: string): Promise<RunDocument | null> {
    await this.ready()
    return (await this.database.find<RunDocument>(
      COLLECTION,
      { projectId: this.projectId, admissionKey },
      { limit: 1 },
    ))[0] ?? null
  }

  async list(): Promise<RunDocument[]> {
    await this.ready()
    return this.database.find<RunDocument>(COLLECTION, { projectId: this.projectId })
  }

  async due(registrationId: string | undefined, now: number): Promise<RunDocument[]> {
    await this.ready()
    return this.database.find<RunDocument>(COLLECTION, {
      projectId: this.projectId,
      registrationId: registrationId ?? null,
      nextRetryAt: { $gte: 0, $lte: now },
    })
  }

  async earliestRetryAt(registrationId: string | undefined, afterMs?: number): Promise<number | null> {
    await this.ready()
    const rows = await this.database.find<RunDocument>(
      COLLECTION,
      {
        projectId: this.projectId,
        registrationId: registrationId ?? null,
        nextRetryAt: afterMs !== undefined ? { $ne: null, $gt: afterMs } : { $ne: null, $gte: 0 },
      },
      { sort: { nextRetryAt: 1 }, limit: 1 },
    )
    const nextRetryAt = rows[0]?.nextRetryAt
    return typeof nextRetryAt === 'number' && Number.isFinite(nextRetryAt) ? nextRetryAt : null
  }

  async startedRetries(): Promise<RunDocument[]> {
    await this.ready()
    return this.database.find<RunDocument>(COLLECTION, { projectId: this.projectId, hasStartedRetry: true })
  }

  private async backfillActiveWork(): Promise<void> {
    if (this.activeBackfilled) { return }
    const legacy = await this.database.find<RunDocument>(COLLECTION, {
      projectId: this.projectId,
      hasActiveWork: { $exists: false },
    })
    for (const doc of legacy) {
      let active = false
      try {
        const parsed = JSON.parse(doc.payload) as Partial<WorkflowRun> | null
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.jobs)) {
          active = (typeof parsed.status === 'string' && isActive(parsed.status, 'run'))
            || parsed.jobs.some((job) => job && typeof job.status === 'string' && isActive(job.status, 'job'))
        }
      } catch {
        active = false
      }
      await this.database.updateById<RunDocument>(COLLECTION, doc.id, {
        $set: { hasActiveWork: active },
      })
    }
    this.activeBackfilled = true
  }

  async listActive(): Promise<RunDocument[]> {
    await this.ready()
    await this.backfillActiveWork()
    return this.database.find<RunDocument>(COLLECTION, { projectId: this.projectId, hasActiveWork: true })
  }

  private readyLeases(): Promise<void> {
    this.leasesReady ??= this.database.ensureCollection(OWNER_COLLECTION, {
      indexes: [{ path: ['projectId', 'ownerId'], unique: true }],
    }).catch((error: unknown) => { this.leasesReady = undefined; throw error })
    return this.leasesReady
  }

  async renewOwner(ownerId: string, expiresAt: number): Promise<void> {
    await this.readyLeases()
    const filter = { projectId: this.projectId, ownerId }
    const existing = (await this.database.find<OwnerLease>(OWNER_COLLECTION, filter, { limit: 1 }))[0]
    if (!existing) {
      if (this.initializedOwners.has(ownerId)) { throw new WorkflowRuntimeLeaseLostError() }
      await this.database.insertOne<OwnerLease>(OWNER_COLLECTION, { ...filter, expiresAt })
      this.initializedOwners.add(ownerId)
      return
    }
    const renewed = await this.database.updateOne<OwnerLease>(OWNER_COLLECTION,
      { ...filter, expiresAt: { $gt: Date.now() } }, { $set: { expiresAt } })
    if (!renewed) { throw new WorkflowRuntimeLeaseLostError() }
    this.initializedOwners.add(ownerId)
  }

  async ownerExpired(ownerId: string, now: number): Promise<boolean> {
    await this.readyLeases()
    const lease = (await this.database.find<OwnerLease>(OWNER_COLLECTION, { projectId: this.projectId, ownerId }, { limit: 1 }))[0]
    // Missing evidence is not proof that the owner stopped.
    return !!lease && lease.expiresAt <= now
  }

  async create(run: WorkflowRun): Promise<void> {
    await this.ready()
    await this.database.insertOne<RunDocument>(COLLECTION, {
      projectId: this.projectId,
      runId: run.id,
      revision: 1,
      ...this.fields(run),
    })
  }

  async write(previous: RunDocument, run: WorkflowRun): Promise<void> {
    const updated = await this.database.updateOne<RunDocument>(COLLECTION, {
      id: previous.id, projectId: this.projectId, runId: run.id, revision: previous.revision,
    }, {
      $set: this.fields(run),
      $inc: { revision: 1 },
    })
    if (!updated) { throw new WorkflowRunConflictError(run.id) }
  }

  async delete(document: RunDocument): Promise<void> {
    await this.database.deleteById(COLLECTION, document.id)
  }

  private fields(run: WorkflowRun): Pick<RunDocument, 'registrationId' | 'admissionKey' | 'admissionDedupKey' | 'nextRetryAt' | 'hasStartedRetry' | 'hasActiveWork' | 'payload'> {
    const due = !isTerminal(run.status, 'run') && !run.activityControlState
      ? run.jobs.flatMap((job) => hasPendingWorkflowRetry(job) ? [job.retryIntent.dueAt] : [])
      : []
    const admissionKey = run.metadata?.admissionKey ?? null
    return {
      registrationId: run.metadata?.workflowRegistrationId ?? null,
      admissionKey,
      admissionDedupKey: admissionKey
        ? `${this.projectId}:${admissionKey}`
        : `unscoped:${this.projectId}:${run.id}`,
      nextRetryAt: due.length ? Math.min(...due) : null,
      hasStartedRetry: run.jobs.some((job) => job.recoveryPending || job.terminationPending || (!isTerminal(run.status, 'run') &&
        (job.retryIntent?.state === 'started' || (job.status === 'running' && !!job.executionOwnerId)))),
      hasActiveWork: isActive(run.status, 'run') || run.jobs.some((job) => isActive(job.status, 'job')),
      payload: JSON.stringify(run),
    }
  }
}

export function hasPendingWorkflowRetry(job: JobRun): job is JobRun & { retryIntent: NonNullable<JobRun['retryIntent']> } {
  return job.status === 'failed' && !job.blocked && job.retryIntent?.state === 'pending'
    && job.retryIntent.attempt === job.attempt && Number.isSafeInteger(job.retryIntent.dueAt)
}
