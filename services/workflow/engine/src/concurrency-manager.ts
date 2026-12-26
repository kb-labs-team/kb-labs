import { CONCURRENCY_TTL_ENV } from '@kb-labs/workflow-constants'
import type { ConcurrencyGroup } from '@kb-labs/workflow-contracts'
import type { BaseDocument, ICache, IDocumentDatabase } from '@kb-labs/core-platform'
import { withLock } from './lock'
import type { EngineLogger } from './types'

const DEFAULT_TTL_MS = 1000 * 60 * 30 // 30 minutes
const LEASE_COLLECTION = 'workflow_concurrency_leases'
const cacheKeyQueues = new WeakMap<ICache, Map<string, Promise<void>>>()

interface ConcurrencyLeaseDocument extends BaseDocument {
  group: string
  owner: string
  expiresAtMs: number
}

export function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined
  if (
    code === 11000
    || code === '23505'
    || code === 'SQLITE_CONSTRAINT_UNIQUE'
    || code === 'SQLITE_CONSTRAINT'
  ) {
    return true
  }
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
  return (
    message.includes('unique')
    || message.includes('duplicate')
    || message.includes('e11000')
  )
}

/**
 * Serialize in-process async operations on the same (cache, key) pair.
 * Some ICache implementations (notably InMemoryCache.setIfNotExists) await
 * between checking and writing, so concurrent callers in the same event loop
 * can otherwise both observe an absent key.
 */
export async function withCacheKeyLock<T>(
  cache: ICache,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  let perKey = cacheKeyQueues.get(cache)
  if (!perKey) {
    perKey = new Map()
    cacheKeyQueues.set(cache, perKey)
  }
  const previous = perKey.get(key) ?? Promise.resolve()
  const result = previous.then(fn)
  const tail = result.then(
    () => undefined,
    () => undefined,
  )
  perKey.set(key, tail)
  try {
    return await result
  } finally {
    if (perKey.get(key) === tail) {
      perKey.delete(key)
    }
  }
}

function resolveTtlMs(explicit?: number): number {
  if (typeof explicit === 'number' && explicit > 0) {
    return explicit
  }
  const envValue = process.env[CONCURRENCY_TTL_ENV]
  const parsed = envValue ? Number(envValue) : undefined
  if (parsed && Number.isFinite(parsed) && parsed > 0) {
    return parsed
  }
  return DEFAULT_TTL_MS
}

export interface AcquireOptions {
  ttlMs?: number
}

export interface ConcurrencyManagerOptions extends AcquireOptions {
  /**
   * Optional authoritative document database for atomic cross-replica leases.
   * When omitted, lease operations fall back to ICache. Cache-only mode is
   * single-process unless the ICache adapter implements atomic `refreshIfEquals`,
   * `deleteIfEquals`, and `replaceIfEquals` alongside `setIfNotExists`; multi-replica
   * automation requires `docs`.
   */
  docs?: IDocumentDatabase
  /** Optional namespace prefix for lease group keys when multiple engines share `docs`. */
  scope?: string
  /**
   * Optional predicate consulted before taking over an expired lease owned by
   * a different run. Returning `false` prevents stealing ownership from a run
   * that is still active or parked.
   */
  canTakeoverExpired?: (expiredOwnerRunId: string) => Promise<boolean>
}

export interface ReplaceConcurrencyResult {
  replaced: boolean
  previousRunId: string | null
}

export class ConcurrencyManager {
  private readonly cache: ICache
  private readonly ttlMs: number
  private readonly docs?: IDocumentDatabase
  private readonly scope?: string
  private readonly canTakeoverExpired?: (expiredOwnerRunId: string) => Promise<boolean>
  private leaseCollectionReady: Promise<void> | undefined

  constructor(
    cache: ICache,
    private readonly logger: EngineLogger,
    options: ConcurrencyManagerOptions = {},
  ) {
    this.cache = cache
    this.ttlMs = resolveTtlMs(options.ttlMs)
    this.docs = options.docs
    this.scope = options.scope
    this.canTakeoverExpired = options.canTakeoverExpired
  }

  private lockKey(group: ConcurrencyGroup): string {
    return `kb:concurrency:${group}`
  }

  private leaseKey(group: ConcurrencyGroup): string {
    return this.scope ? `${this.scope}:${group}` : group
  }

  private queueKey(group: ConcurrencyGroup): string {
    return `kb:concurrency:queue:${group}`
  }

  private ensureLeaseCollection(): Promise<void> {
    if (!this.docs) {
      return Promise.resolve()
    }
    this.leaseCollectionReady ??= this.docs
      .ensureCollection(LEASE_COLLECTION, {
        indexes: [{ path: 'group', unique: true }],
      })
      .catch((error: unknown) => {
        this.leaseCollectionReady = undefined
        throw error
      })
    return this.leaseCollectionReady
  }

  private async tryTakeoverExpired(
    key: string,
    nextRunId: string,
    nowMs: number,
    expiresAtMs: number,
  ): Promise<'acquired' | 'missing' | 'blocked'> {
    if (!this.docs) {
      return 'blocked'
    }
    const [existing] = await this.docs.find<ConcurrencyLeaseDocument>(
      LEASE_COLLECTION,
      { group: key },
      { limit: 1 },
    )
    if (!existing) {
      return 'missing'
    }
    if (existing.expiresAtMs > nowMs) {
      return 'blocked'
    }
    if (existing.owner !== nextRunId && this.canTakeoverExpired) {
      const allowed = await this.canTakeoverExpired(existing.owner)
      if (!allowed) {
        return 'blocked'
      }
    }
    const taken = await this.docs.updateOne<ConcurrencyLeaseDocument>(
      LEASE_COLLECTION,
      { group: key, owner: existing.owner, expiresAtMs: { $lte: nowMs } },
      { $set: { owner: nextRunId, expiresAtMs } },
    )
    return taken !== null ? 'acquired' : 'blocked'
  }

  async acquire(
    group: ConcurrencyGroup,
    runId: string,
    options: AcquireOptions = {},
  ): Promise<boolean> {
    const ttl = resolveTtlMs(options.ttlMs ?? this.ttlMs)
    if (this.docs) {
      await this.ensureLeaseCollection()
      const key = this.leaseKey(group)
      const nowMs = Date.now()
      const expiresAtMs = nowMs + ttl
      let acquired = false
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await this.docs.insertOne<ConcurrencyLeaseDocument>(LEASE_COLLECTION, {
            group: key,
            owner: runId,
            expiresAtMs,
          })
          acquired = true
          break
        } catch (error) {
          if (!isUniqueConstraintError(error)) {
            throw error
          }
          const takeover = await this.tryTakeoverExpired(key, runId, nowMs, expiresAtMs)
          if (takeover === 'missing') {
            continue
          }
          acquired = takeover === 'acquired'
          break
        }
      }
      this.logger.debug('Concurrency acquire attempt', {
        group,
        runId,
        acquired,
      })
      return acquired
    }

    // ICache fallback when no documentDatabase is configured.
    const key = this.lockKey(group)
    const acquired = await withCacheKeyLock(this.cache, key, () =>
      this.cache.setIfNotExists(key, runId, ttl),
    )

    this.logger.debug('Concurrency acquire attempt', {
      group,
      runId,
      acquired,
    })
    return acquired
  }

  private async refreshCacheKey(key: string, runId: string, ttl: number): Promise<boolean> {
    if (typeof this.cache.refreshIfEquals === 'function') {
      return this.cache.refreshIfEquals(key, runId, ttl)
    }
    return withCacheKeyLock(this.cache, key, async () => {
      const current = await this.cache.get<string>(key)
      if (current !== runId) {
        return false
      }
      await this.cache.set(key, runId, ttl)
      return true
    })
  }

  /**
   * Renew an existing concurrency lease owned by `runId` without creating a
   * missing lease or taking over an expired lease owned by another run.
   */
  async refreshExisting(
    group: ConcurrencyGroup,
    runId: string,
    options: AcquireOptions = {},
  ): Promise<boolean> {
    const ttl = resolveTtlMs(options.ttlMs ?? this.ttlMs)
    if (this.docs) {
      await this.ensureLeaseCollection()
      const key = this.leaseKey(group)
      const expiresAtMs = Date.now() + ttl
      const renewed = await this.docs.updateOne<ConcurrencyLeaseDocument>(
        LEASE_COLLECTION,
        { group: key, owner: runId },
        { $set: { expiresAtMs } },
      )
      const refreshed = renewed !== null
      this.logger.debug('Concurrency lease refreshExisting attempt', {
        group,
        runId,
        refreshed,
      })
      return refreshed
    }

    const key = this.lockKey(group)
    const refreshed = await this.refreshCacheKey(key, runId, ttl)
    this.logger.debug('Concurrency lease refreshExisting attempt', {
      group,
      runId,
      refreshed,
    })
    return refreshed
  }

  async refresh(
    group: ConcurrencyGroup,
    runId: string,
    options: AcquireOptions = {},
  ): Promise<boolean> {
    const ttl = resolveTtlMs(options.ttlMs ?? this.ttlMs)
    if (this.docs) {
      await this.ensureLeaseCollection()
      const key = this.leaseKey(group)
      const expiresAtMs = Date.now() + ttl
      const renewed = await this.docs.updateOne<ConcurrencyLeaseDocument>(
        LEASE_COLLECTION,
        { group: key, owner: runId },
        { $set: { expiresAtMs } },
      )
      let refreshed = renewed !== null
      if (!refreshed) {
        const existing = await this.docs.find<ConcurrencyLeaseDocument>(
          LEASE_COLLECTION,
          { group: key },
          { limit: 1 },
        )
        if (existing.length === 0) {
          try {
            await this.docs.insertOne<ConcurrencyLeaseDocument>(LEASE_COLLECTION, {
              group: key,
              owner: runId,
              expiresAtMs,
            })
            refreshed = true
          } catch (error) {
            if (!isUniqueConstraintError(error)) {
              throw error
            }
            refreshed = false
          }
        }
      }
      this.logger.debug('Concurrency lease refresh attempt', {
        group,
        runId,
        refreshed,
      })
      return refreshed
    }

    // ICache fallback when no documentDatabase is configured.
    const key = this.lockKey(group)
    let refreshed: boolean
    if (typeof this.cache.refreshIfEquals === 'function') {
      refreshed = (await this.cache.refreshIfEquals(key, runId, ttl))
        || (await this.cache.setIfNotExists(key, runId, ttl))
    } else {
      refreshed = await withCacheKeyLock(this.cache, key, async () => {
        const current = await this.cache.get<string>(key)
        if (current === null) {
          return this.cache.setIfNotExists(key, runId, ttl)
        }
        if (current === runId) {
          await this.cache.set(key, runId, ttl)
          return true
        }
        return false
      })
    }

    this.logger.debug('Concurrency lease refresh attempt', {
      group,
      runId,
      refreshed,
    })
    return refreshed
  }

  async replace(
    group: ConcurrencyGroup,
    expectedRunId: string | null,
    nextRunId: string,
    options: AcquireOptions = {},
  ): Promise<ReplaceConcurrencyResult> {
    const ttl = resolveTtlMs(options.ttlMs ?? this.ttlMs)
    if (this.docs) {
      await this.ensureLeaseCollection()
      const key = this.leaseKey(group)
      const nowMs = Date.now()
      const expiresAtMs = nowMs + ttl
      if (expectedRunId === null) {
        try {
          await this.docs.insertOne<ConcurrencyLeaseDocument>(LEASE_COLLECTION, {
            group: key,
            owner: nextRunId,
            expiresAtMs,
          })
          this.logger.debug('Concurrency lock acquired via replace', { group, nextRunId })
          return { replaced: true, previousRunId: null }
        } catch (error) {
          if (!isUniqueConstraintError(error)) {
            throw error
          }
        }
        const takeover = await this.tryTakeoverExpired(key, nextRunId, nowMs, expiresAtMs)
        if (takeover === 'acquired') {
          this.logger.debug('Concurrency lock acquired via replace', { group, nextRunId })
          return { replaced: true, previousRunId: null }
        }
        const [current] = await this.docs.find<ConcurrencyLeaseDocument>(
          LEASE_COLLECTION,
          { group: key },
          { limit: 1 },
        )
        return {
          replaced: false,
          previousRunId: current && current.expiresAtMs > nowMs ? current.owner : null,
        }
      }

      const swapped = await this.docs.updateOne<ConcurrencyLeaseDocument>(
        LEASE_COLLECTION,
        { group: key, owner: expectedRunId },
        { $set: { owner: nextRunId, expiresAtMs } },
      )
      if (swapped !== null) {
        this.logger.debug('Concurrency lock replaced', {
          group,
          previousRunId: expectedRunId,
          nextRunId,
        })
        return { replaced: true, previousRunId: expectedRunId }
      }
      const [current] = await this.docs.find<ConcurrencyLeaseDocument>(
        LEASE_COLLECTION,
        { group: key },
        { limit: 1 },
      )
      return {
        replaced: false,
        previousRunId: current && current.expiresAtMs > nowMs ? current.owner : null,
      }
    }

    // ICache fallback when no documentDatabase is configured.
    const key = this.lockKey(group)
    if (typeof this.cache.replaceIfEquals === 'function') {
      if (expectedRunId === null) {
        const acquired = await withCacheKeyLock(this.cache, key, () =>
          this.cache.setIfNotExists(key, nextRunId, ttl),
        )
        if (!acquired) {
          return { replaced: false, previousRunId: await this.cache.get<string>(key) }
        }
        this.logger.debug('Concurrency lock acquired via replace', { group, nextRunId })
        return { replaced: true, previousRunId: null }
      }

      const replaced = await this.cache.replaceIfEquals(key, expectedRunId, nextRunId, ttl)
      if (!replaced) {
        return { replaced: false, previousRunId: await this.cache.get<string>(key) }
      }
      this.logger.debug('Concurrency lock replaced', {
        group,
        previousRunId: expectedRunId,
        nextRunId,
      })
      return { replaced: true, previousRunId: expectedRunId }
    }

    const guardKey = `kb:concurrency:lock:${group}`

    return withCacheKeyLock(this.cache, guardKey, () =>
      withLock(this.cache, guardKey, () =>
        withCacheKeyLock(this.cache, key, async () => {
          const current = await this.cache.get<string>(key)
          if (expectedRunId === null) {
            if (current !== null) {
              return { replaced: false, previousRunId: current }
            }
            const acquired = await this.cache.setIfNotExists(key, nextRunId, ttl)
            if (!acquired) {
              return { replaced: false, previousRunId: await this.cache.get<string>(key) }
            }
            this.logger.debug('Concurrency lock acquired via replace', { group, nextRunId })
            return { replaced: true, previousRunId: null }
          }

          if (current !== expectedRunId) {
            return { replaced: false, previousRunId: current }
          }

          await this.cache.set(key, nextRunId, ttl)
          this.logger.debug('Concurrency lock replaced', {
            group,
            previousRunId: current,
            nextRunId,
          })
          return { replaced: true, previousRunId: current }
        }),
      ),
    )
  }

  async release(group: ConcurrencyGroup, runId: string): Promise<void> {
    if (this.docs) {
      await this.ensureLeaseCollection()
      const key = this.leaseKey(group)
      const deleted = await this.docs.deleteMany<ConcurrencyLeaseDocument>(
        LEASE_COLLECTION,
        { group: key, owner: runId },
      )
      if (deleted > 0) {
        this.logger.debug('Concurrency lock released', { group, runId })
      }
      return
    }

    // ICache fallback when no documentDatabase is configured.
    const key = this.lockKey(group)
    if (typeof this.cache.deleteIfEquals === 'function') {
      const deleted = await this.cache.deleteIfEquals(key, runId)
      if (deleted) {
        this.logger.debug('Concurrency lock released', { group, runId })
      }
      return
    }
    await withCacheKeyLock(this.cache, key, async () => {
      const current = await this.cache.get<string>(key)
      if (current === runId) {
        await this.cache.delete(key)
        this.logger.debug('Concurrency lock released', { group, runId })
      }
    })
  }

  async getActiveRun(group: ConcurrencyGroup): Promise<string | null> {
    if (this.docs) {
      await this.ensureLeaseCollection()
      const key = this.leaseKey(group)
      const nowMs = Date.now()
      const [lease] = await this.docs.find<ConcurrencyLeaseDocument>(
        LEASE_COLLECTION,
        { group: key, expiresAtMs: { $gt: nowMs } },
        { limit: 1 },
      )
      return lease ? lease.owner : null
    }

    // ICache fallback when no documentDatabase is configured.
    const key = this.lockKey(group)
    return this.cache.get<string>(key)
  }

  async enqueue(group: ConcurrencyGroup, runId: string): Promise<void> {
    const key = this.queueKey(group)
    const guardKey = `kb:concurrency:queue-lock:${group}`
    await withCacheKeyLock(this.cache, key, () =>
      withLock(this.cache, guardKey, async () => {
        const existing = await this.cache.get<string[]>(key)
        const queue = Array.isArray(existing) ? [...existing] : []
        if (!queue.includes(runId)) {
          queue.push(runId)
          await this.cache.set(key, queue)
        }
        this.logger.debug('Concurrency queue enqueued', {
          group,
          runId,
          depth: queue.length,
        })
      }),
    )
  }

  async dequeue(group: ConcurrencyGroup): Promise<string | null> {
    const key = this.queueKey(group)
    const guardKey = `kb:concurrency:queue-lock:${group}`
    return withCacheKeyLock(this.cache, key, () =>
      withLock(this.cache, guardKey, async () => {
        const existing = await this.cache.get<string[]>(key)
        const queue = Array.isArray(existing) ? existing : []
        if (queue.length === 0) {
          return null
        }
        const [next, ...rest] = queue
        if (rest.length === 0) {
          await this.cache.delete(key)
        } else {
          await this.cache.set(key, rest)
        }
        this.logger.debug('Concurrency queue dequeued', {
          group,
          runId: next,
          remaining: rest.length,
        })
        return next ?? null
      }),
    )
  }

  async removeFromQueue(group: ConcurrencyGroup, runId: string): Promise<boolean> {
    const key = this.queueKey(group)
    const guardKey = `kb:concurrency:queue-lock:${group}`
    return withCacheKeyLock(this.cache, key, () =>
      withLock(this.cache, guardKey, async () => {
        const existing = await this.cache.get<string[]>(key)
        const queue = Array.isArray(existing) ? existing : []
        const next = queue.filter((id) => id !== runId)
        if (next.length === queue.length) {
          return false
        }
        if (next.length === 0) {
          await this.cache.delete(key)
        } else {
          await this.cache.set(key, next)
        }
        this.logger.debug('Concurrency queue entry removed', {
          group,
          runId,
          remaining: next.length,
        })
        return true
      }),
    )
  }

  async peekQueue(group: ConcurrencyGroup): Promise<string[]> {
    const key = this.queueKey(group)
    const existing = await this.cache.get<string[]>(key)
    return Array.isArray(existing) ? [...existing] : []
  }
}


