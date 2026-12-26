import { CONCURRENCY_TTL_ENV } from '@kb-labs/workflow-constants'
import type { ConcurrencyGroup } from '@kb-labs/workflow-contracts'
import type { ICache } from '@kb-labs/core-platform'
import { withLock } from './lock'
import type { EngineLogger } from './types'

const DEFAULT_TTL_MS = 1000 * 60 * 30 // 30 minutes
const cacheKeyQueues = new WeakMap<ICache, Map<string, Promise<void>>>()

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

export interface ReplaceConcurrencyResult {
  replaced: boolean
  previousRunId: string | null
}

export class ConcurrencyManager {
  private readonly cache: ICache
  private readonly ttlMs: number

  constructor(
    cache: ICache,
    private readonly logger: EngineLogger,
    options: AcquireOptions = {},
  ) {
    this.cache = cache
    this.ttlMs = resolveTtlMs(options.ttlMs)
  }

  private lockKey(group: ConcurrencyGroup): string {
    return `kb:concurrency:${group}`
  }

  private queueKey(group: ConcurrencyGroup): string {
    return `kb:concurrency:queue:${group}`
  }

  async acquire(
    group: ConcurrencyGroup,
    runId: string,
    options: AcquireOptions = {},
  ): Promise<boolean> {
    const ttl = resolveTtlMs(options.ttlMs ?? this.ttlMs)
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

  async refresh(
    group: ConcurrencyGroup,
    runId: string,
    options: AcquireOptions = {},
  ): Promise<boolean> {
    const ttl = resolveTtlMs(options.ttlMs ?? this.ttlMs)
    const key = this.lockKey(group)
    const refreshed = await withCacheKeyLock(this.cache, key, async () => {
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
    const key = this.lockKey(group)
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
    const key = this.lockKey(group)
    await withCacheKeyLock(this.cache, key, async () => {
      const current = await this.cache.get<string>(key)
      if (current === runId) {
        await this.cache.delete(key)
        this.logger.debug('Concurrency lock released', { group, runId })
      }
    })
  }

  async getActiveRun(group: ConcurrencyGroup): Promise<string | null> {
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


