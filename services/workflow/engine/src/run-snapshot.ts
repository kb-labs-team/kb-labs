import type { WorkflowRun } from '@kb-labs/workflow-contracts'
import type { ICache, IStorage } from '@kb-labs/core-platform'
import type { EngineLogger } from './types'
import {
  workflowProjectSnapshotPrefix,
  workflowSnapshotPath,
} from './project-run-storage.js'

export interface RunSnapshot {
  runId: string
  run: WorkflowRun
  stepOutputs: Record<string, Record<string, unknown>>
  env: Record<string, string>
  refs?: {
    workspaceSnapshotId?: string
    environmentSnapshotId?: string
  }
  createdAt: string
  version: string
}

interface StoredRunSnapshotEnvelope extends RunSnapshot {
  expiresAt?: number
}

const SNAPSHOT_VERSION = '1.0.0'
export const WORKFLOW_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const SWEEP_CONCURRENCY = 8

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Shared per-path FIFO serialization queue keyed by IStorage instance so
 * snapshot/DLQ writes, deletes, and expiry sweeps never race on the same path.
 */
const storagePathQueues = new WeakMap<IStorage, Map<string, Promise<void>>>()

export async function withStoragePathLock<T>(
  storage: IStorage,
  path: string,
  operation: () => Promise<T>,
): Promise<T> {
  let queues = storagePathQueues.get(storage)
  if (!queues) {
    queues = new Map()
    storagePathQueues.set(storage, queues)
  }
  const previous = queues.get(path) ?? Promise.resolve()
  const result = previous.then(operation)
  const tail = result.then(() => undefined, () => undefined)
  queues.set(path, tail)
  try {
    return await result
  } finally {
    if (queues.get(path) === tail) {
      queues.delete(path)
    }
  }
}

export async function sweepExpiredStoragePrefix(
  storage: IStorage,
  prefix: string,
  now: number,
  logger: EngineLogger,
  beforeDelete?: (path: string) => Promise<void>,
): Promise<number> {
  const paths = typeof storage.listWithMetadata === 'function'
    ? (await storage.listWithMetadata(prefix)).map((entry) => entry.path)
    : await storage.list(prefix)
  const jsonPaths = paths.filter((entry) => entry.endsWith('.json'))
  let removed = 0

  for (let i = 0; i < jsonPaths.length; i += SWEEP_CONCURRENCY) {
    const batch = jsonPaths.slice(i, i + SWEEP_CONCURRENCY)
    const results = await Promise.allSettled(batch.map(async (path) => {
      await withStoragePathLock(storage, path, async () => {
        const buffer = await storage.read(path)
        if (!buffer) {
          return
        }
        let parsed: { expiresAt?: unknown }
        try {
          parsed = JSON.parse(buffer.toString('utf8')) as { expiresAt?: unknown }
        } catch (error) {
          logger.warn('Failed to inspect workflow artifact during expiry sweep', {
            path,
            error: error instanceof Error ? error.message : String(error),
          })
          return
        }
        if (typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt) && parsed.expiresAt <= now) {
          if (beforeDelete) {
            await beforeDelete(path)
          }
          await storage.delete(path)
          removed++
        }
      })
    }))

    for (let j = 0; j < results.length; j++) {
      const result = results[j]!
      if (result.status === 'rejected') {
        logger.warn('Failed to sweep workflow artifact', {
          path: batch[j],
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        })
      }
    }
  }

  return removed
}

export class RunSnapshotStorage {
  private sweepInFlight: Promise<number> | null = null

  constructor(
    private readonly storage: IStorage,
    private readonly projectId: string,
    private readonly logger: EngineLogger,
    private readonly legacyCache?: ICache,
    private readonly now: () => number = Date.now,
  ) {}

  private getLegacyCacheKey(runId: string): string {
    return `workflow:snapshot:${runId}`
  }

  async createSnapshot(
    run: WorkflowRun,
    stepOutputs: Record<string, Record<string, unknown>>,
    env: Record<string, string>,
    refs?: RunSnapshot['refs'],
  ): Promise<RunSnapshot> {
    const createdAtMs = this.now()
    const snapshot: RunSnapshot = {
      runId: run.id,
      run,
      stepOutputs,
      env,
      refs,
      createdAt: new Date(createdAtMs).toISOString(),
      version: SNAPSHOT_VERSION,
    }
    const envelope: StoredRunSnapshotEnvelope = {
      ...snapshot,
      expiresAt: createdAtMs + WORKFLOW_SNAPSHOT_TTL_MS,
    }

    const path = workflowSnapshotPath(this.projectId, run.id)
    await withStoragePathLock(this.storage, path, () =>
      this.storage.write(path, Buffer.from(JSON.stringify(envelope), 'utf8')),
    )

    this.logger.info('Snapshot created', { runId: run.id, path })
    return snapshot
  }

  async getSnapshot(runId: string): Promise<RunSnapshot | null> {
    const path = workflowSnapshotPath(this.projectId, runId)
    let buffer: Buffer | null
    try {
      buffer = await withStoragePathLock(this.storage, path, () => this.storage.read(path))
    } catch (error) {
      // Never fall back to legacy cache on storage read errors.
      this.logger.error('Failed to read snapshot from storage', error instanceof Error ? error : undefined, {
        runId,
        path,
      })
      return null
    }

    if (buffer !== null) {
      return this.parseSnapshotJson(runId, buffer.toString('utf8'), true)
    }

    // Genuine absence in IStorage: fall back transparently to legacy ICache entry.
    if (!this.legacyCache) {
      return null
    }
    const stored = await this.legacyCache.get<string>(this.getLegacyCacheKey(runId))
    if (!stored) {
      return null
    }
    return this.parseSnapshotJson(runId, stored, false)
  }

  private parseSnapshotJson(runId: string, raw: string, enforceExpiry: boolean): RunSnapshot | null {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (!isPlainObject(parsed)) {
        this.logger.warn('Invalid snapshot payload: expected object', { runId })
        return null
      }
      const candidate = parsed
      if (
        candidate.runId !== runId ||
        !isPlainObject(candidate.run) ||
        candidate.run.id !== runId ||
        !Array.isArray(candidate.run.jobs) ||
        typeof candidate.run.status !== 'string' ||
        !isPlainObject(candidate.stepOutputs) ||
        !Object.values(candidate.stepOutputs).every(isPlainObject) ||
        !isPlainObject(candidate.env) ||
        !Object.values(candidate.env).every((v) => typeof v === 'string') ||
        (candidate.refs !== undefined && !isPlainObject(candidate.refs)) ||
        typeof candidate.createdAt !== 'string'
      ) {
        this.logger.warn('Invalid snapshot payload: missing required fields', { runId })
        return null
      }
      if (enforceExpiry) {
        if (
          typeof candidate.expiresAt !== 'number' ||
          !Number.isFinite(candidate.expiresAt) ||
          candidate.expiresAt <= this.now()
        ) {
          return null
        }
      }
      if (candidate.version !== SNAPSHOT_VERSION) {
        this.logger.warn('Snapshot version mismatch', {
          runId,
          expected: SNAPSHOT_VERSION,
          actual: candidate.version,
        })
      }
      const { expiresAt: _expiresAt, ...snapshot } = candidate as unknown as StoredRunSnapshotEnvelope
      return snapshot
    } catch (error) {
      this.logger.error('Failed to parse snapshot', error instanceof Error ? error : undefined, {
        runId,
      })
      return null
    }
  }

  async deleteSnapshot(runId: string): Promise<void> {
    const path = workflowSnapshotPath(this.projectId, runId)

    await withStoragePathLock(this.storage, path, async () => {
      // Delete legacy cache first inside the path lock so concurrent writes cannot be clobbered
      // and a cache failure never deletes storage and causes resurrection.
      if (this.legacyCache) {
        await this.legacyCache.delete(this.getLegacyCacheKey(runId))
      }
      await this.storage.delete(path)
    })

    this.logger.debug('Snapshot deleted', { runId, path })
  }

  async sweepExpired(now: number = this.now()): Promise<number> {
    if (this.sweepInFlight) {
      return this.sweepInFlight
    }
    const prefix = workflowProjectSnapshotPrefix(this.projectId)
    const beforeDelete = this.legacyCache
      ? async (path: string) => {
          if (!path.startsWith(prefix) || !path.endsWith('.json')) {
            return
          }
          const runId = path.slice(prefix.length, -'.json'.length)
          if (!runId || runId.includes('/')) {
            return
          }
          await this.legacyCache!.delete(this.getLegacyCacheKey(runId))
        }
      : undefined
    const promise = sweepExpiredStoragePrefix(this.storage, prefix, now, this.logger, beforeDelete)
      .finally(() => {
        if (this.sweepInFlight === promise) {
          this.sweepInFlight = null
        }
      })
    this.sweepInFlight = promise
    return promise
  }
}
