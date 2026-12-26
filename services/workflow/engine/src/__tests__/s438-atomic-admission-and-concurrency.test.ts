import { describe, it, expect, beforeEach } from 'vitest'
import type { WorkflowSpec } from '@kb-labs/workflow-contracts'
import {
  InMemoryCache,
  InMemoryEventBus,
  InMemoryStorage,
  createInMemoryDocumentDatabase,
} from '@kb-labs/core-platform/inmemory'
import { NoOpLogger } from '@kb-labs/core-platform/noop'
import { ConcurrencyManager } from '../concurrency-manager.js'
import { WorkflowEngine } from '../engine.js'
import { RunCoordinator } from '../run-coordinator.js'
import { createDefaultSecretProvider } from '../secrets.js'
import { StateStore } from '../state-store.js'
import type { SubmitAutomationInput } from '../types.js'

const PROJECT_ID = 'prj_0000000000000001'
const SUBSCRIPTION_ID = 'sub_incident_remediation'

function makeSpec(name = 'ci-recovery'): WorkflowSpec {
  return {
    name,
    version: '1.0.0',
    jobs: {
      repair: {
        runsOn: 'local',
        steps: [
          {
            name: 'fix',
            uses: 'builtin:noop',
          },
        ],
      },
    },
  } as WorkflowSpec
}

function makeInput(overrides: Partial<SubmitAutomationInput> = {}): SubmitAutomationInput {
  return {
    projectId: PROJECT_ID,
    subscriptionId: SUBSCRIPTION_ID,
    spec: makeSpec(),
    trigger: { type: 'manual' },
    ...overrides,
  }
}

describe('RunCoordinator.submitAutomation & ConcurrencyManager (ADR-0069)', () => {
  let cache: InMemoryCache
  let storage: InMemoryStorage
  let logger: NoOpLogger
  let stateStore: StateStore
  let concurrencyManager: ConcurrencyManager
  let coordinator: RunCoordinator

  beforeEach(() => {
    cache = new InMemoryCache()
    storage = new InMemoryStorage()
    logger = new NoOpLogger()
    stateStore = new StateStore(cache, storage, logger, PROJECT_ID)
    concurrencyManager = new ConcurrencyManager(cache, logger)
    coordinator = new RunCoordinator(cache, stateStore, concurrencyManager, logger)
  })

  // case: S-438.1
  it('concurrent submitAutomation race on the same admission key produces exactly 1 logical runId', async () => {
    const secondCoordinator = new RunCoordinator(cache, stateStore, concurrencyManager, logger)

    const originalSaveRun = stateStore.saveRun.bind(stateStore)
    let saveCalls = 0
    stateStore.saveRun = async (run) => {
      saveCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 25))
      return originalSaveRun(run)
    }

    const input = makeInput({ idempotencyKey: 'delivery-123' })
    const [first, second, third] = await Promise.all([
      coordinator.submitAutomation(input),
      coordinator.submitAutomation(input),
      secondCoordinator.submitAutomation(input),
    ])

    const results = [first, second, third]
    const admitted = results.filter((r) => r.status === 'admitted')
    const reused = results.filter((r) => r.status === 'reused')

    expect(admitted).toHaveLength(1)
    expect(reused).toHaveLength(2)
    expect(saveCalls).toBe(1)

    const runId = admitted[0]!.run!.id
    for (const r of results) {
      expect(r.run?.id).toBe(runId)
    }

    // Recovery / retry after crash between saveRun() and Delivery status update
    const recovered = await secondCoordinator.submitAutomation(input)
    expect(recovered.status).toBe('reused')
    expect(recovered.run?.id).toBe(runId)
    expect(saveCalls).toBe(1)

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:delivery-123`
    expect(await cache.get<string>(admissionKey)).toBe(runId)
  })

  // case: S-438.1
  it('releases the admission key when saveRun fails before persisting so retries succeed', async () => {
    const originalSaveRun = stateStore.saveRun.bind(stateStore)
    let failOnce = true
    stateStore.saveRun = async (run) => {
      if (failOnce) {
        failOnce = false
        throw new Error('transient storage failure')
      }
      return originalSaveRun(run)
    }

    const input = makeInput({ idempotencyKey: 'delivery-retry-after-fail' })
    await expect(coordinator.submitAutomation(input)).rejects.toThrow('transient storage failure')

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:delivery-retry-after-fail`
    expect(await cache.get<string>(admissionKey)).toBeNull()

    const retried = await coordinator.submitAutomation(input)
    expect(retried.status).toBe('admitted')
    expect(retried.run?.id).toBeTruthy()
  })

  // case: S-433.2
  it('concurrencyPolicy skip admits exactly 1 run and suppresses subsequent ones without ghost admission keys', async () => {
    const inputs = Array.from({ length: 10 }, (_, idx) =>
      makeInput({
        idempotencyKey: `flap-${idx}`,
        concurrencyGroup: 'argocd:payments',
        concurrencyPolicy: 'skip',
      }),
    )

    const results = await Promise.all(inputs.map((input) => coordinator.submitAutomation(input)))
    const admitted = results.filter((r) => r.status === 'admitted')
    const suppressed = results.filter((r) => r.status === 'suppressed')

    expect(admitted).toHaveLength(1)
    expect(suppressed).toHaveLength(9)

    const activeRunId = admitted[0]!.run!.id
    for (const s of suppressed) {
      expect(s.activeRunId).toBe(activeRunId)
      expect(s.reason).toBe('concurrency_skip')
      expect(s.run).toBeUndefined()
    }

    // Active lock remains owned by the admitted run
    expect(await concurrencyManager.getActiveRun('argocd:payments')).toBe(activeRunId)
  })

  // case: S-433.2
  it('concurrencyPolicy cancel-in-progress cancels run #1, replaces lock owner, and admits run #2', async () => {
    const cancelled: string[] = []

    const first = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'evt-1',
        concurrencyGroup: 'argocd:checkout',
        concurrencyPolicy: 'cancel-in-progress',
      }),
    )
    expect(first.status).toBe('admitted')
    const run1Id = first.run!.id

    const second = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'evt-2',
        concurrencyGroup: 'argocd:checkout',
        concurrencyPolicy: 'cancel-in-progress',
      }),
      {
        onCancelRun: async (runId) => {
          cancelled.push(runId)
        },
      },
    )

    expect(second.status).toBe('admitted')
    expect(second.cancelledRunId).toBe(run1Id)
    expect(second.run!.id).not.toBe(run1Id)
    expect(cancelled).toEqual([run1Id])
    expect(await concurrencyManager.getActiveRun('argocd:checkout')).toBe(second.run!.id)
  })

  // case: S-433.2
  it('concurrencyPolicy queue saves waiting runs in queued status and persists FIFO order in cache', async () => {
    const first = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'q-1',
        concurrencyGroup: 'argocd:billing',
        concurrencyPolicy: 'queue',
      }),
    )
    const second = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'q-2',
        concurrencyGroup: 'argocd:billing',
        concurrencyPolicy: 'queue',
      }),
    )
    const third = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'q-3',
        concurrencyGroup: 'argocd:billing',
        concurrencyPolicy: 'queue',
      }),
    )

    expect(first.status).toBe('admitted')
    expect(second.status).toBe('queued')
    expect(second.activeRunId).toBe(first.run!.id)
    expect(second.run?.status).toBe('queued')
    expect(third.status).toBe('queued')
    expect(third.activeRunId).toBe(first.run!.id)

    expect(await concurrencyManager.peekQueue('argocd:billing')).toEqual([
      second.run!.id,
      third.run!.id,
    ])
    expect(await concurrencyManager.dequeue('argocd:billing')).toBe(second.run!.id)
    expect(await concurrencyManager.peekQueue('argocd:billing')).toEqual([third.run!.id])
    expect(await concurrencyManager.dequeue('argocd:billing')).toBe(third.run!.id)
    expect(await concurrencyManager.dequeue('argocd:billing')).toBeNull()
  })

  // case: S-433.2
  it('concurrencyPolicy error preserves existing throw behavior and releases admission key', async () => {
    const first = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'err-1',
        concurrencyGroup: 'argocd:orders',
      }),
    )
    expect(first.status).toBe('admitted')

    await expect(
      coordinator.submitAutomation(
        makeInput({
          idempotencyKey: 'err-2',
          concurrencyGroup: 'argocd:orders',
        }),
      ),
    ).rejects.toThrow(`already locked by run ${first.run!.id}`)

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:err-2`
    expect(await cache.get<string>(admissionKey)).toBeNull()
  })

  // case: S-433.2
  it('ConcurrencyManager.replace swaps owner only when expectedRunId matches', async () => {
    await concurrencyManager.acquire('deploy', 'run-1')

    const mismatch = await concurrencyManager.replace('deploy', 'run-wrong', 'run-2')
    expect(mismatch).toEqual({ replaced: false, previousRunId: 'run-1' })
    expect(await concurrencyManager.getActiveRun('deploy')).toBe('run-1')

    const match = await concurrencyManager.replace('deploy', 'run-1', 'run-2')
    expect(match).toEqual({ replaced: true, previousRunId: 'run-1' })
    expect(await concurrencyManager.getActiveRun('deploy')).toBe('run-2')
  })

  // case: S-438.1
  it('claims admission with a short 30s pending TTL, upgrades to full TTL only after saveRun succeeds, and rolls back on failure', async () => {
    const claimedTtls: Array<{ key: string; ttl?: number }> = []
    const promotedTtls: Array<{ key: string; ttl?: number }> = []
    const origSetIfNotExists = cache.setIfNotExists.bind(cache)
    const origSet = cache.set.bind(cache)
    let insideSetIfNotExists = false

    cache.setIfNotExists = async (key, value, ttl) => {
      if (key.startsWith('admission:')) {
        claimedTtls.push({ key, ttl })
      }
      insideSetIfNotExists = true
      try {
        return await origSetIfNotExists(key, value, ttl)
      } finally {
        insideSetIfNotExists = false
      }
    }
    cache.set = async (key, value, ttl) => {
      if (!insideSetIfNotExists && key.startsWith('admission:')) {
        promotedTtls.push({ key, ttl })
      }
      return origSet(key, value, ttl)
    }

    const originalSaveRun = stateStore.saveRun.bind(stateStore)
    let shouldFail = true
    stateStore.saveRun = async (run) => {
      if (shouldFail) {
        shouldFail = false
        throw new Error('crash before saveRun commit')
      }
      return originalSaveRun(run)
    }

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:ttl-rollback-1`
    const input = makeInput({ idempotencyKey: 'ttl-rollback-1' })

    // 1. Failed saveRun: claimed with 30_000ms pending TTL, never promoted, immediately deleted
    await expect(coordinator.submitAutomation(input)).rejects.toThrow('crash before saveRun commit')
    expect(claimedTtls).toEqual([{ key: admissionKey, ttl: 30_000 }])
    expect(promotedTtls).toEqual([])
    expect(await cache.get<string>(admissionKey)).toBeNull()

    // 2. Retry succeeds: claimed with 30_000ms pending TTL, then promoted to full 24h TTL after saveRun
    const admitted = await coordinator.submitAutomation(input)
    expect(admitted.status).toBe('admitted')
    expect(claimedTtls).toEqual([
      { key: admissionKey, ttl: 30_000 },
      { key: admissionKey, ttl: 30_000 },
    ])
    expect(promotedTtls).toEqual([{ key: admissionKey, ttl: 1000 * 60 * 60 * 24 }])
    expect(await cache.get<string>(admissionKey)).toBe(admitted.run?.id)
  })

  // case: S-433.2
  it('WorkflowEngine.submitAutomation schedules queued run when active run reaches terminal status', async () => {
    const engine = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
    })

    const first = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'eng-q-1',
        concurrencyGroup: 'eng-group',
        concurrencyPolicy: 'queue',
      }),
    )
    const second = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'eng-q-2',
        concurrencyGroup: 'eng-group',
        concurrencyPolicy: 'queue',
      }),
    )

    expect(first.status).toBe('admitted')
    expect(second.status).toBe('queued')

    // Only run #1's job should be scheduled initially
    const dequeued1 = await engine.nextJob(AbortSignal.timeout(500))
    expect(dequeued1?.runId).toBe(first.run!.id)
    const nothingYet = await engine.nextJob(AbortSignal.timeout(100))
    expect(nothingYet).toBeNull()

    // Finalizing run #1 releases the lock and dequeues + schedules run #2
    await engine.finalizeRun(first.run!.id, 'success')
    const dequeued2 = await engine.nextJob(AbortSignal.timeout(500))
    expect(dequeued2?.runId).toBe(second.run!.id)

    await engine.cancelRun(second.run!.id)
    await engine.dispose()
  })

  // case: V2-01-A
  it('recovers durable admission identity across cache loss before promoteAdmissionKey (storage & document store)', async () => {
    for (const mode of ['storage', 'document'] as const) {
      const localCache = new InMemoryCache()
      const localStorage = new InMemoryStorage()
      const docs = mode === 'document' ? createInMemoryDocumentDatabase() : undefined
      const localStateStore = new StateStore(localCache, localStorage, logger, PROJECT_ID, docs)
      const localConcurrency = new ConcurrencyManager(localCache, logger)
      const localCoordinator = new RunCoordinator(localCache, localStateStore, localConcurrency, logger)

      const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:crash-before-promote-${mode}`
      const input = makeInput({
        idempotencyKey: `crash-before-promote-${mode}`,
        concurrencyGroup: `grp-${mode}`,
        concurrencyPolicy: 'skip',
      })

      const first = await localCoordinator.submitAutomation(input)
      expect(first.status).toBe('admitted')
      expect(first.run?.metadata?.admissionKey).toBe(admissionKey)

      // Simulate process crash after saveRun() and pending-TTL eviction/loss in cache
      await localCache.delete(admissionKey)
      expect(await localCache.get<string>(admissionKey)).toBeNull()

      const persisted = await localStateStore.findRunByAdmissionKey(admissionKey)
      expect(persisted?.id).toBe(first.run!.id)

      const originalSaveRun = localStateStore.saveRun.bind(localStateStore)
      let extraSaves = 0
      localStateStore.saveRun = async (run) => {
        extraSaves += 1
        return originalSaveRun(run)
      }

      // Retry must reuse the durable run instead of creating a duplicate or suppressing via concurrency
      const retry = await localCoordinator.submitAutomation(input)
      expect(retry.status).toBe('reused')
      expect(retry.run?.id).toBe(first.run!.id)
      expect(extraSaves).toBe(0)
      expect(await localCache.get<string>(admissionKey)).toBe(first.run!.id)
    }
  })

  // case: V2-01-B
  it('re-acquires a free concurrency lock after enqueue when release raced ahead of enqueue', async () => {
    const first = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'race-q-1',
        concurrencyGroup: 'race-group',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(first.status).toBe('admitted')

    // Simulate releaseConcurrencyAndScheduleNext seeing an empty queue and releasing
    // the lock right after run #2 calls enqueue()
    const origEnqueue = concurrencyManager.enqueue.bind(concurrencyManager)
    concurrencyManager.enqueue = async (group, runId) => {
      await origEnqueue(group, runId)
      await concurrencyManager.release(group, first.run!.id)
    }

    const second = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'race-q-2',
        concurrencyGroup: 'race-group',
        concurrencyPolicy: 'queue',
      }),
    )

    expect(second.status).toBe('admitted')
    expect(second.run?.id).toBeTruthy()
    expect(await concurrencyManager.getActiveRun('race-group')).toBe(second.run!.id)
    expect(await concurrencyManager.peekQueue('race-group')).toEqual([])
  })

  // case: V2-01-C
  it('restart dispatch recovery respects concurrency group ownership and acquires before scheduling', async () => {
    const docs = createInMemoryDocumentDatabase()
    const engine = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })
    const engineConcurrency = (engine as unknown as { concurrency: ConcurrencyManager }).concurrency

    const owner = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'restart-owner',
        concurrencyGroup: 'restart-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    const waiter = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'restart-waiter',
        concurrencyGroup: 'restart-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(owner.status).toBe('admitted')
    expect(waiter.status).toBe('queued')

    // Drain in-memory queue to simulate fresh restart state
    while (await engine.nextJob(AbortSignal.timeout(30))) {
      // discard
    }

    // 1. While owner still holds the lock, recovery must NOT schedule waiter
    await engine.cleanupStaleRuns()
    const recovered1 = await engine.nextJob(AbortSignal.timeout(100))
    expect(recovered1?.runId).toBe(owner.run!.id)
    const shouldStayQueued = await engine.nextJob(AbortSignal.timeout(100))
    expect(shouldStayQueued).toBeNull()
    expect(await engineConcurrency.peekQueue('restart-grp')).toContain(waiter.run!.id)

    // 2. Standalone queued run on a free group acquires the lock before scheduling
    await engineConcurrency.acquire('restart-free-grp', 'stale-holder')
    const freeRun = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'restart-free-run',
        concurrencyGroup: 'restart-free-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(freeRun.status).toBe('queued')
    await engineConcurrency.release('restart-free-grp', 'stale-holder')

    await engine.cleanupStaleRuns()
    expect(await engineConcurrency.getActiveRun('restart-free-grp')).toBe(freeRun.run!.id)
    const dispatchedIds: string[] = []
    for (let i = 0; i < 4; i += 1) {
      const next = await engine.nextJob(AbortSignal.timeout(60))
      if (!next) break
      dispatchedIds.push(next.runId)
    }
    expect(dispatchedIds).toContain(freeRun.run!.id)
    expect(dispatchedIds).not.toContain(waiter.run!.id)

    await engine.cancelRun(owner.run!.id)
    await engine.cancelRun(waiter.run!.id)
    await engine.cancelRun(freeRun.run!.id)
    await engine.dispose()
  })
})
