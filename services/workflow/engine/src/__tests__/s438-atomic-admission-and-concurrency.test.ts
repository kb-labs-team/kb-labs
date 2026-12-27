import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { BaseDocument } from '@kb-labs/core-platform'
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
import { workflowProjectCacheKey } from '../project-scoped-cache.js'
import { RunCoordinator } from '../run-coordinator.js'
import { createDefaultSecretProvider } from '../secrets.js'
import { StateStore } from '../state-store.js'
import type { SubmitAutomationInput } from '../types.js'

const PROJECT_ID = 'prj_0000000000000001'
const SUBSCRIPTION_ID = 'sub_incident_remediation'

interface ConcurrencyLeaseDoc extends BaseDocument {
  group: string
  owner?: string
  expiresAtMs?: number
}

function makeSpec(name = 'ci-recovery'): WorkflowSpec {
  return {
    name,
    version: '1.0.0',
    on: { manual: true },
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
  }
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

describe('RunCoordinator.submitAutomation & ConcurrencyManager (ADR-0071)', () => {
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

  // case: S-447.1
  it('concurrent submitAutomation race on the same admission key produces exactly 1 logical runId', async () => {
    const secondCoordinator = new RunCoordinator(cache, stateStore, concurrencyManager, logger)

    const originalSaveRun = stateStore.saveRun.bind(stateStore)
    let saveCalls = 0
    stateStore.saveRun = async (run) => {
      saveCalls += 1
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25)
      })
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

  // case: S-447.1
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

  // case: S-442.2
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

  // case: S-442.2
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

  // case: S-442.2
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

  // case: S-442.2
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

  // case: S-442.2
  it('ConcurrencyManager.replace swaps owner only when expectedRunId matches', async () => {
    await concurrencyManager.acquire('deploy', 'run-1')

    const mismatch = await concurrencyManager.replace('deploy', 'run-wrong', 'run-2')
    expect(mismatch).toEqual({ replaced: false, previousRunId: 'run-1' })
    expect(await concurrencyManager.getActiveRun('deploy')).toBe('run-1')

    const match = await concurrencyManager.replace('deploy', 'run-1', 'run-2')
    expect(match).toEqual({ replaced: true, previousRunId: 'run-1' })
    expect(await concurrencyManager.getActiveRun('deploy')).toBe('run-2')
  })

  // case: S-447.1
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

  // case: S-442.2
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

  // probe: V2-01-A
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

  // probe: V2-01-B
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

  // probe: V2-01-C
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
      if (!next) { break }
      dispatchedIds.push(next.runId)
    }
    expect(dispatchedIds).toContain(freeRun.run!.id)
    expect(dispatchedIds).not.toContain(waiter.run!.id)

    await engine.cancelRun(owner.run!.id)
    await engine.cancelRun(waiter.run!.id)
    await engine.cancelRun(freeRun.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-A
  it('enforces durable admission uniqueness when writer A stalls past 30s reservation TTL and writer B persists first', async () => {
    const docs = createInMemoryDocumentDatabase()
    const engineA = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })
    const engineB = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })

    // Non-admission runs must not collide on the unique admissionDedupKey index
    const plain1 = await engineA.createRun({
      spec: makeSpec('plain-1'),
      trigger: { type: 'manual' },
    })
    const plain2 = await engineA.createRun({
      spec: makeSpec('plain-2'),
      trigger: { type: 'manual' },
    })
    expect(plain1.id).not.toBe(plain2.id)
    while (await engineA.nextJob(AbortSignal.timeout(20))) {
      // drain plain jobs
    }

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:expired-ttl-race`
    const input = makeInput({
      idempotencyKey: 'expired-ttl-race',
      concurrencyGroup: 'v201a-grp',
      concurrencyPolicy: 'queue',
    })

    const stateStoreA = engineA.getStateStore()
    const originalSaveRunA = stateStoreA.saveRun.bind(stateStoreA)
    let releaseWriterA!: () => void
    const writerAStalled = new Promise<void>((resolve) => {
      releaseWriterA = resolve
    })
    let markWriterAAtSave!: () => void
    const writerAAtSave = new Promise<void>((resolve) => {
      markWriterAAtSave = resolve
    })
    let intercepted = false
    stateStoreA.saveRun = async (run) => {
      if (!intercepted && run.metadata?.admissionKey === admissionKey) {
        intercepted = true
        markWriterAAtSave()
        await writerAStalled
      }
      return originalSaveRunA(run)
    }

    // 1. Writer A claims cache reservation & concurrency lock, then stalls before saveRun
    const writerAPromise = engineA.submitAutomation(input)
    await writerAAtSave

    // 2. Simulate 30s pending reservation TTL expiration in cache
    const scopedAdmissionKey = workflowProjectCacheKey(
      PROJECT_ID,
      workflowProjectCacheKey('run-documents-v1', admissionKey),
    )
    expect(await cache.get<string>(scopedAdmissionKey)).toBeTruthy()
    await cache.delete(scopedAdmissionKey)
    expect(await cache.get<string>(scopedAdmissionKey)).toBeNull()

    // 3. Writer B acquires expired reservation and persists Run B
    const resultB = await engineB.submitAutomation(input)
    expect(resultB.run).toBeDefined()
    const runB = resultB.run!

    // 4. Writer A resumes, hits durable unique index violation, releases its lock (handing off to Run B), and reuses Run B
    releaseWriterA()
    const resultA = await writerAPromise
    expect(resultA.status).toBe('reused')
    expect(resultA.run?.id).toBe(runB.id)

    // Only 1 run persisted for this admission key (+ the 2 plain runs above)
    const allRunIds = await stateStoreA.getAllRunIds()
    const admittedForKey = (await Promise.all(allRunIds.map((id) => stateStoreA.getRun(id))))
      .filter((r) => r?.metadata?.admissionKey === admissionKey)
    expect(admittedForKey).toHaveLength(1)
    expect(admittedForKey[0]?.id).toBe(runB.id)
    expect(await cache.get<string>(scopedAdmissionKey)).toBe(runB.id)

    // Concurrency lock must have transferred from discarded Writer A to Run B and scheduled Run B
    const engineAConcurrency = (engineA as unknown as { concurrency: ConcurrencyManager }).concurrency
    expect(await engineAConcurrency.getActiveRun('v201a-grp')).toBe(runB.id)
    const scheduled = await engineA.nextJob(AbortSignal.timeout(500))
    expect(scheduled?.runId).toBe(runB.id)

    await engineA.cancelRun(runB.id)
    await engineA.cancelRun(plain1.id)
    await engineA.cancelRun(plain2.id)
    await engineA.dispose()
    await engineB.dispose()
  })

  // probe: V2-01-B
  it('hands off concurrency group to a queued successor when admitted run persistence fails', async () => {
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
    const store = engine.getStateStore()
    const originalSaveRun = store.saveRun.bind(store)

    let releaseRunA!: () => void
    const runAStalled = new Promise<void>((resolve) => {
      releaseRunA = resolve
    })
    let markRunAAtSave!: () => void
    const runAAtSave = new Promise<void>((resolve) => {
      markRunAAtSave = resolve
    })
    store.saveRun = async (run) => {
      if (run.metadata?.idempotencyKey === 'persist-fail-a') {
        markRunAAtSave()
        await runAStalled
        throw new Error('simulated storage write failure')
      }
      return originalSaveRun(run)
    }

    // 1. Run A acquires concurrency lock and stalls at saveRun
    const runAPromise = engine.submitAutomation(
      makeInput({
        idempotencyKey: 'persist-fail-a',
        concurrencyGroup: 'persist-fail-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    await runAAtSave

    // 2. Run B sees lock held by Run A and queues durably
    const runBResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'persist-fail-b',
        concurrencyGroup: 'persist-fail-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runBResult.status).toBe('queued')
    const runBId = runBResult.run!.id
    expect(await engineConcurrency.peekQueue('persist-fail-grp')).toEqual([runBId])

    // 3. Run A fails persistence -> releases lock AND invokes onLockReleased to schedule Run B
    releaseRunA()
    await expect(runAPromise).rejects.toThrow('simulated storage write failure')

    expect(await engineConcurrency.getActiveRun('persist-fail-grp')).toBe(runBId)
    expect(await engineConcurrency.peekQueue('persist-fail-grp')).toEqual([])
    const scheduled = await engine.nextJob(AbortSignal.timeout(500))
    expect(scheduled?.runId).toBe(runBId)

    await engine.cancelRun(runBId)
    await engine.dispose()
  })

  // probe: V2-01-C
  it('restart recovery restores expired concurrency group ownership to parked waiting_child run and keeps queued successor queued', async () => {
    const docs = createInMemoryDocumentDatabase()
    const engine1 = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })

    const owner = await engine1.submitAutomation(
      makeInput({
        idempotencyKey: 'parked-owner',
        concurrencyGroup: 'parked-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    const waiter = await engine1.submitAutomation(
      makeInput({
        idempotencyKey: 'parked-waiter',
        concurrencyGroup: 'parked-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(owner.status).toBe('admitted')
    expect(waiter.status).toBe('queued')

    // Park owner in waiting_child (e.g., builtin:wait-event)
    await engine1.getStateStore().updateRunIfRetrying(owner.run!.id, (draft) => {
      draft.status = 'running'
      const job = draft.jobs[0]!
      const step = job.steps[0]!
      job.status = 'waiting_child'
      step.status = 'waiting_child'
      return true
    })
    await engine1.dispose()

    // Simulate daemon restart with wiped/expired cache (lock + queue keys gone)
    const freshCache = new InMemoryCache()
    const engine2 = new WorkflowEngine({
      cache: freshCache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })
    const engine2Concurrency = (engine2 as unknown as { concurrency: ConcurrencyManager }).concurrency

    await engine2.cleanupStaleRuns()

    // Lock must be restored to parked owner, NOT stolen by queued waiter
    expect(await engine2Concurrency.getActiveRun('parked-grp')).toBe(owner.run!.id)
    expect(await engine2Concurrency.peekQueue('parked-grp')).toContain(waiter.run!.id)
    expect(await engine2.nextJob(AbortSignal.timeout(100))).toBeNull()

    await engine2.cancelRun(owner.run!.id)
    await engine2.cancelRun(waiter.run!.id)
    await engine2.dispose()
  })

  // probe: V2-01-A
  it('cancel-in-progress duplicate admission never cancels its own winning run after reservation TTL expiry', async () => {
    const docs = createInMemoryDocumentDatabase()
    const engineA = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })
    const engineB = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:cancel-dup-race`
    const input = makeInput({
      idempotencyKey: 'cancel-dup-race',
      concurrencyGroup: 'v201a-cancel-grp',
      concurrencyPolicy: 'cancel-in-progress',
    })

    const engineAConcurrency = (engineA as unknown as { concurrency: ConcurrencyManager }).concurrency
    const originalAcquire = engineAConcurrency.acquire.bind(engineAConcurrency)
    let intercepted = false
    let markWriterAStalled!: () => void
    const writerAStalled = new Promise<void>((resolve) => {
      markWriterAStalled = resolve
    })
    let releaseWriterA!: () => void
    const writerAResume = new Promise<void>((resolve) => {
      releaseWriterA = resolve
    })
    const acquireSpy = vi.spyOn(engineAConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (!intercepted && group === 'v201a-cancel-grp') {
        intercepted = true
        markWriterAStalled()
        await writerAResume
      }
      return originalAcquire(group, runId, opts)
    })
    const cancelSpy = vi.spyOn(engineA, 'cancelRun')

    // 1. Writer A claims admission reservation, passes initial DB check, and stalls before acquiring lock
    const writerAPromise = engineA.submitAutomation(input)
    await writerAStalled

    // 2. Simulate reservation TTL expiration in shared cache
    const scopedAdmissionKey = workflowProjectCacheKey(
      PROJECT_ID,
      workflowProjectCacheKey('run-documents-v1', admissionKey),
    )
    await cache.delete(scopedAdmissionKey)

    // 3. Writer B admits the exact same delivery (persists Run B and holds concurrency lock)
    const resultB = await engineB.submitAutomation(input)
    expect(resultB.status).toBe('admitted')
    const runB = resultB.run!

    // 4. Writer A resumes, sees Run B holds the lock with the same admissionKey, and MUST reuse Run B without cancelling it
    releaseWriterA()
    const resultA = await writerAPromise
    expect(resultA.status).toBe('reused')
    expect(resultA.run?.id).toBe(runB.id)
    expect(cancelSpy).not.toHaveBeenCalledWith(runB.id)
    expect((await engineA.getRun(runB.id))?.status).not.toBe('cancelled')
    expect(await engineAConcurrency.getActiveRun('v201a-cancel-grp')).toBe(runB.id)
    expect(await cache.get<string>(scopedAdmissionKey)).toBe(runB.id)

    acquireSpy.mockRestore()
    cancelSpy.mockRestore()
    await engineA.cancelRun(runB.id)
    await engineA.dispose()
    await engineB.dispose()
  })

  // probe: V2-01-A
  it('cancel-in-progress retry loop avoids cancelling same-admission winner when contention swaps active owner', async () => {
    const coordinator = new RunCoordinator(cache, stateStore, concurrencyManager, logger)
    const input = makeInput({
      idempotencyKey: 'cancel-retry-race',
      concurrencyGroup: 'v201a-retry-grp',
      concurrencyPolicy: 'cancel-in-progress',
    })
    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:cancel-retry-race`

    // Seed unrelated active Run X holding the group lock
    const runX = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'unrelated-x',
        concurrencyGroup: 'v201a-retry-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runX.status).toBe('admitted')
    const runXId = runX.run!.id

    // Seed Run B with the SAME admissionKey (created by a racing writer that swaps Run X out during cancel)
    const runB = await coordinator.submitAutomation(
      makeInput({
        idempotencyKey: 'cancel-retry-race',
        concurrencyGroup: 'other-grp-tmp',
        concurrencyPolicy: 'error',
      }),
    )
    expect(runB.status).toBe('admitted')
    const runBId = runB.run!.id
    // Drop cache admission entry so Writer A enters the race path as after TTL expiry
    await cache.delete(admissionKey)
    const origFind = stateStore.findRunByAdmissionKey.bind(stateStore)
    let findCount = 0
    vi.spyOn(stateStore, 'findRunByAdmissionKey').mockImplementation(async (key) => {
      findCount += 1
      if (findCount === 1) {
        return null
      }
      return origFind(key)
    })

    const origReplace = concurrencyManager.replace.bind(concurrencyManager)
    let replacedOnce = false
    vi.spyOn(concurrencyManager, 'replace').mockImplementation(async (group, expectedRunId, nextRunId, opts) => {
      if (!replacedOnce && expectedRunId === runXId) {
        replacedOnce = true
        // Racing writer B takes the lock from Run X right before Writer A's replace commits
        await origReplace(group, runXId, runBId, opts)
      }
      return origReplace(group, expectedRunId, nextRunId, opts)
    })

    const cancelled: string[] = []
    const resultA = await coordinator.submitAutomation(input, {
      onCancelRun: async (id) => {
        cancelled.push(id)
      },
    })

    expect(resultA.status).toBe('reused')
    expect(resultA.run?.id).toBe(runBId)
    expect(cancelled).toEqual([runXId])
    expect(cancelled).not.toContain(runBId)
    expect(await concurrencyManager.getActiveRun('v201a-retry-grp')).toBe(runBId)
    expect(await cache.get<string>(admissionKey)).toBe(runBId)
    vi.restoreAllMocks()
  })

  // probe: V2-01-B
  it('recovers stranded queued successor via reconcileAbandonedRuns after combined persistence and scheduling failure', async () => {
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
    const store = engine.getStateStore()
    const scheduler = engine.getScheduler()
    const originalSaveRun = store.saveRun.bind(store)
    const originalScheduleRun = scheduler.scheduleRun.bind(scheduler)

    let releaseRunA!: () => void
    const runAStalled = new Promise<void>((resolve) => {
      releaseRunA = resolve
    })
    let markRunAAtSave!: () => void
    const runAAtSave = new Promise<void>((resolve) => {
      markRunAAtSave = resolve
    })
    store.saveRun = async (run) => {
      if (run.metadata?.idempotencyKey === 'combined-fail-a') {
        markRunAAtSave()
        await runAStalled
        throw new Error('simulated storage write failure')
      }
      return originalSaveRun(run)
    }

    const runAPromise = engine.submitAutomation(
      makeInput({
        idempotencyKey: 'combined-fail-a',
        concurrencyGroup: 'combined-fail-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    await runAAtSave

    const runBResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'combined-fail-b',
        concurrencyGroup: 'combined-fail-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runBResult.status).toBe('queued')
    const runBId = runBResult.run!.id

    let scheduleFailed = false
    const scheduleSpy = vi.spyOn(scheduler, 'scheduleRun').mockImplementation(async (run) => {
      if (!scheduleFailed && run.id === runBId) {
        scheduleFailed = true
        throw new Error('simulated scheduleRun failure')
      }
      return originalScheduleRun(run)
    })

    // Run A fails persistence; handoff to Run B ALSO fails scheduleRun
    releaseRunA()
    await expect(runAPromise).rejects.toThrow('simulated storage write failure')
    expect(scheduleFailed).toBe(true)

    // Run B must stay queued with no active lock owner
    expect(await engineConcurrency.getActiveRun('combined-fail-grp')).toBeNull()
    expect(await engineConcurrency.peekQueue('combined-fail-grp')).toEqual([runBId])
    expect(await engine.nextJob(AbortSignal.timeout(50))).toBeNull()

    // Next reconciliation tick recovers and schedules Run B automatically
    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun('combined-fail-grp')).toBe(runBId)
    expect(await engineConcurrency.peekQueue('combined-fail-grp')).toEqual([])
    const scheduled = await engine.nextJob(AbortSignal.timeout(500))
    expect(scheduled?.runId).toBe(runBId)

    scheduleSpy.mockRestore()
    await engine.cancelRun(runBId)
    await engine.dispose()
  })

  // probe: V2-01-B
  it('restores queued successor on transient getRun failure right after dequeue and recovers on next reconcileAbandonedRuns tick', async () => {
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
    const store = engine.getStateStore()
    const originalSaveRun = store.saveRun.bind(store)
    const originalGetRun = store.getRun.bind(store)

    let releaseRunA!: () => void
    const runAStalled = new Promise<void>((resolve) => {
      releaseRunA = resolve
    })
    let markRunAAtSave!: () => void
    const runAAtSave = new Promise<void>((resolve) => {
      markRunAAtSave = resolve
    })
    store.saveRun = async (run) => {
      if (run.metadata?.idempotencyKey === 'getrun-fail-a') {
        markRunAAtSave()
        await runAStalled
        throw new Error('simulated storage write failure')
      }
      return originalSaveRun(run)
    }

    const runAPromise = engine.submitAutomation(
      makeInput({
        idempotencyKey: 'getrun-fail-a',
        concurrencyGroup: 'getrun-fail-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    await runAAtSave

    const runBResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'getrun-fail-b',
        concurrencyGroup: 'getrun-fail-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runBResult.status).toBe('queued')
    const runBId = runBResult.run!.id

    let getRunFailed = false
    store.getRun = async (id) => {
      if (!getRunFailed && id === runBId) {
        getRunFailed = true
        throw new Error('transient getRun failure')
      }
      return originalGetRun(id)
    }

    releaseRunA()
    await expect(runAPromise).rejects.toThrow('simulated storage write failure')
    expect(getRunFailed).toBe(true)

    // Restore getRun; Run B must NOT have been lost from the queue
    store.getRun = originalGetRun
    expect(await engineConcurrency.getActiveRun('getrun-fail-grp')).toBeNull()
    expect(await engineConcurrency.peekQueue('getrun-fail-grp')).toEqual([runBId])
    expect(await engine.nextJob(AbortSignal.timeout(50))).toBeNull()

    // Reconciliation tick acquires lock and schedules Run B
    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun('getrun-fail-grp')).toBe(runBId)
    expect(await engineConcurrency.peekQueue('getrun-fail-grp')).toEqual([])
    const scheduled = await engine.nextJob(AbortSignal.timeout(500))
    expect(scheduled?.runId).toBe(runBId)

    await engine.cancelRun(runBId)
    await engine.dispose()
  })

  // probe: V2-01-A (Astra v6 P0 #1 commit-gap probe)
  it('cancel-in-progress waits through the saveRun commit gap instead of cancelling an unreadable owner', async () => {
    const docs = createInMemoryDocumentDatabase()
    const engineA = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })
    const engineB = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
    })

    const admissionKey = `admission:${PROJECT_ID}:${SUBSCRIPTION_ID}:commit-gap-race`
    const input = makeInput({
      idempotencyKey: 'commit-gap-race',
      concurrencyGroup: 'v201a-commit-gap-grp',
      concurrencyPolicy: 'cancel-in-progress',
    })

    const engineAConcurrency = (engineA as unknown as { concurrency: ConcurrencyManager }).concurrency
    const originalAcquireA = engineAConcurrency.acquire.bind(engineAConcurrency)
    let interceptedA = false
    let markWriterAStalled!: () => void
    const writerAStalled = new Promise<void>((resolve) => {
      markWriterAStalled = resolve
    })
    let releaseWriterA!: () => void
    const writerAResume = new Promise<void>((resolve) => {
      releaseWriterA = resolve
    })
    const acquireSpyA = vi.spyOn(engineAConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (!interceptedA && group === 'v201a-commit-gap-grp') {
        interceptedA = true
        markWriterAStalled()
        await writerAResume
      }
      return originalAcquireA(group, runId, opts)
    })

    const stateStoreB = engineB.getStateStore()
    const originalSaveRunB = stateStoreB.saveRun.bind(stateStoreB)
    let runBId = ''
    let markWriterBStalledAtSave!: () => void
    const writerBStalledAtSave = new Promise<void>((resolve) => {
      markWriterBStalledAtSave = resolve
    })
    let releaseWriterB!: () => void
    const writerBResume = new Promise<void>((resolve) => {
      releaseWriterB = resolve
    })
    stateStoreB.saveRun = async (run) => {
      if (run.metadata?.admissionKey === admissionKey) {
        runBId = run.id
        markWriterBStalledAtSave()
        await writerBResume
      }
      return originalSaveRunB(run)
    }

    const stateStoreA = engineA.getStateStore()
    const originalGetRunA = stateStoreA.getRun.bind(stateStoreA)
    let writerAReadNull = false
    let markWriterAReadNull!: () => void
    const writerADidReadNull = new Promise<void>((resolve) => {
      markWriterAReadNull = resolve
    })
    stateStoreA.getRun = async (id) => {
      const found = await originalGetRunA(id)
      if (!found && id === runBId && !writerAReadNull) {
        writerAReadNull = true
        markWriterAReadNull()
      }
      return found
    }

    const cancelSpy = vi.spyOn(engineA, 'cancelRun')

    // 1. Writer A claims reservation and stalls before acquire()
    const writerAPromise = engineA.submitAutomation(input)
    await writerAStalled

    // 2. Reservation TTL expires in cache
    const scopedAdmissionKey = workflowProjectCacheKey(
      PROJECT_ID,
      workflowProjectCacheKey('run-documents-v1', admissionKey),
    )
    await cache.delete(scopedAdmissionKey)

    // 3. Writer B acquires group lock and stalls BEFORE saveRun() completes
    const writerBPromise = engineB.submitAutomation(input)
    await writerBStalledAtSave
    expect(runBId).toBeTruthy()
    expect(await engineAConcurrency.getActiveRun('v201a-commit-gap-grp')).toBe(runBId)

    // 4. Writer A resumes, sees Run B holds the lock, reads null for Run B, and enters bounded wait
    releaseWriterA()
    await writerADidReadNull
    expect(writerAReadNull).toBe(true)

    // 5. Writer B completes saveRun() while Writer A is polling
    releaseWriterB()
    const resultB = await writerBPromise
    expect(resultB.status).toBe('admitted')
    const runB = resultB.run!

    // 6. Writer A resolves Run B and reuses it with 0 cancellations
    const resultA = await writerAPromise
    expect(resultA.status).toBe('reused')
    expect(resultA.run?.id).toBe(runB.id)
    expect(cancelSpy).not.toHaveBeenCalled()
    expect((await engineA.getRun(runB.id))?.status).not.toBe('cancelled')
    expect(await engineAConcurrency.getActiveRun('v201a-commit-gap-grp')).toBe(runB.id)

    acquireSpyA.mockRestore()
    cancelSpy.mockRestore()
    stateStoreA.getRun = originalGetRunA
    stateStoreB.saveRun = originalSaveRunB
    await engineA.cancelRun(runB.id)
    await engineA.dispose()
    await engineB.dispose()
  })

  // probe: V2-01-A (Astra v6 P0 #1 unresolved owner refuses destructive cancel)
  it('cancel-in-progress throws retryable error without cancelling when owner stays unreadable past bounded retries', async () => {
    const unresolvedId = 'unreadable-owner-run'
    await concurrencyManager.acquire('unresolved-grp', unresolvedId)

    const cancelled: string[] = []
    await expect(
      coordinator.submitAutomation(
        makeInput({
          idempotencyKey: 'unresolved-test',
          concurrencyGroup: 'unresolved-grp',
          concurrencyPolicy: 'cancel-in-progress',
        }),
        {
          onCancelRun: async (id) => {
            cancelled.push(id)
          },
        },
      ),
    ).rejects.toThrow(`Concurrency owner ${unresolvedId} is unresolved; refusing destructive cancel-in-progress`)

    expect(cancelled).toEqual([])
    expect(await concurrencyManager.getActiveRun('unresolved-grp')).toBe(unresolvedId)
  })

  // probe: V2-01-B (Astra v6 P0 #2 ambiguous acquire failure probe)
  it('reconcileAbandonedRuns schedules a queued successor whose acquire() wrote the lease before throwing', async () => {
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
    const store = engine.getStateStore()
    const scheduler = engine.getScheduler()
    const originalSaveRun = store.saveRun.bind(store)
    const originalAcquire = engineConcurrency.acquire.bind(engineConcurrency)
    const originalScheduleRun = scheduler.scheduleRun.bind(scheduler)

    let releaseRunA!: () => void
    const runAStalled = new Promise<void>((resolve) => {
      releaseRunA = resolve
    })
    let markRunAAtSave!: () => void
    const runAAtSave = new Promise<void>((resolve) => {
      markRunAAtSave = resolve
    })
    store.saveRun = async (run) => {
      if (run.metadata?.idempotencyKey === 'ambig-acq-a') {
        markRunAAtSave()
        await runAStalled
        throw new Error('simulated storage write failure')
      }
      return originalSaveRun(run)
    }

    const runAPromise = engine.submitAutomation(
      makeInput({
        idempotencyKey: 'ambig-acq-a',
        concurrencyGroup: 'ambig-acq-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    await runAAtSave

    const runBResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'ambig-acq-b',
        concurrencyGroup: 'ambig-acq-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runBResult.status).toBe('queued')
    const runBId = runBResult.run!.id

    let injectedThrow = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      const result = await originalAcquire(group, runId, opts)
      if (!injectedThrow && group === 'ambig-acq-grp' && runId === runBId) {
        injectedThrow = true
        throw new Error('lost acquire acknowledgement')
      }
      return result
    })

    let scheduledCount = 0
    const scheduleSpy = vi.spyOn(scheduler, 'scheduleRun').mockImplementation(async (run) => {
      if (run.id === runBId) {
        scheduledCount += 1
      }
      return originalScheduleRun(run)
    })

    // Run A fails persistence -> releases lock -> handoff calls acquire(group, B),
    // which writes the lease and then throws a lost acknowledgement.
    releaseRunA()
    await expect(runAPromise).rejects.toThrow('simulated storage write failure')
    expect(injectedThrow).toBe(true)
    expect(await engineConcurrency.getActiveRun('ambig-acq-grp')).toBe(runBId)
    expect(await engineConcurrency.peekQueue('ambig-acq-grp')).toEqual([])
    expect(scheduledCount).toBe(0)

    // Reconciliation must discover that B owns the lease while still queued and schedule it once.
    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun('ambig-acq-grp')).toBe(runBId)
    expect(await engineConcurrency.peekQueue('ambig-acq-grp')).toEqual([])
    expect(scheduledCount).toBe(1)
    const scheduled = await engine.nextJob(AbortSignal.timeout(500))
    expect(scheduled?.runId).toBe(runBId)

    acquireSpy.mockRestore()
    scheduleSpy.mockRestore()
    await engine.cancelRun(runBId)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v7 P0-1 expired lease must never permit two executing owners)
  it('fences execution leases against lost concurrency ownership and prevents expired takeover of active runs', async () => {
    const docs = createInMemoryDocumentDatabase()
    const engine = new WorkflowEngine({
      cache,
      storage,
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
      documentDatabase: docs,
      concurrency: { ttlMs: 2_000 },
    })
    const leaseGroup = `${PROJECT_ID}:p01-active-grp`

    const runAResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p01-a',
        concurrencyGroup: 'p01-active-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runAResult.status).toBe('admitted')
    const runA = runAResult.run!
    const jobA = runA.jobs[0]!
    expect(await engine.markJobStarted(runA.id, jobA.id)).toBe(true)
    expect(await engine.assertJobExecutionLease(runA.id, jobA.id)).toBe(true)

    // Periodic daemon lease renewal keeps active run A's concurrency lease alive.
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup, owner: runA.id },
      { $set: { expiresAtMs: Date.now() + 200 } },
    )
    await engine.renewDaemonLease()
    const [renewedDoc] = await docs.find<{ id: string; createdAt: number; updatedAt: number; group: string; owner: string; expiresAtMs: number }>(
      'workflow_concurrency_leases',
      { group: leaseGroup },
      { limit: 1 },
    )
    expect(renewedDoc?.owner).toBe(runA.id)
    expect((renewedDoc?.expiresAtMs ?? 0) > Date.now() + 1_000).toBe(true)

    // Force-expire A's concurrency lease while A's job remains running.
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup, owner: runA.id },
      { $set: { expiresAtMs: Date.now() - 10 } },
    )

    // Submitting B with queue must NOT steal ownership from active A.
    const runBResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p01-b',
        concurrencyGroup: 'p01-active-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runBResult.status).toBe('queued')
    const runB = runBResult.run!
    const jobB = runB.jobs[0]!
    expect(await engine.markJobStarted(runB.id, jobB.id)).toBe(false)

    // Even if ownership in the lease store is forcibly overwritten to B,
    // A and B must NEVER both hold valid execution leases simultaneously.
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup },
      { $set: { owner: runB.id, expiresAtMs: Date.now() + 5_000 } },
    )
    expect(await engine.assertJobExecutionLease(runA.id, jobA.id)).toBe(false)
    expect(await engine.markJobStarted(runB.id, jobB.id)).toBe(true)
    expect(await engine.assertJobExecutionLease(runB.id, jobB.id)).toBe(true)
    expect(await engine.assertJobExecutionLease(runA.id, jobA.id)).toBe(false)

    await engine.cancelRun(runA.id)
    await engine.cancelRun(runB.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v7 P1-1 ambiguous initial acquire must not leave a phantom owner)
  it('conditionally releases phantom lease when initial acquire commits before throwing', async () => {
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
    const originalAcquire = engineConcurrency.acquire.bind(engineConcurrency)

    let injected = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      const ok = await originalAcquire(group, runId, opts)
      if (!injected && group === 'phantom-grp') {
        injected = true
        throw new Error('lost initial acquire acknowledgement')
      }
      return ok
    })

    const input = makeInput({
      idempotencyKey: 'phantom-1',
      concurrencyGroup: 'phantom-grp',
      concurrencyPolicy: 'skip',
    })

    await expect(engine.submitAutomation(input)).rejects.toThrow('lost initial acquire acknowledgement')
    expect(injected).toBe(true)
    expect(await engineConcurrency.getActiveRun('phantom-grp')).toBeNull()
    expect(await engine.getStateStore().getAllRunIds()).toEqual([])

    // Retry must be admitted cleanly instead of being suppressed by a phantom owner.
    const retried = await engine.submitAutomation(input)
    expect(retried.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun('phantom-grp')).toBe(retried.run!.id)

    acquireSpy.mockRestore()
    await engine.cancelRun(retried.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v7 P2 foreign expired lease during ensureConcurrencyLease)
  it('reclaims an expired foreign lease for a terminal owner during ensureConcurrencyLease', async () => {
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
    const leaseGroup = `${PROJECT_ID}:expired-foreign-grp`

    const runResult = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'reclaim-1',
        concurrencyGroup: 'expired-foreign-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(runResult.status).toBe('admitted')
    const run = runResult.run!

    // Overwrite lease document with a stale/expired foreign owner that does not exist in stateStore.
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup },
      { $set: { owner: 'dead-foreign-run', expiresAtMs: Date.now() - 10 } },
    )
    expect(await engine.ensureConcurrencyLease(run.id)).toBe(true)

    const engineConcurrency = (engine as unknown as { concurrency: ConcurrencyManager }).concurrency
    expect(await engineConcurrency.getActiveRun('expired-foreign-grp')).toBe(run.id)

    await engine.cancelRun(run.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v7 P2 reconciliation must not amplify duplicate scheduler entries)
  it('does not re-enqueue an already pending job across repeated reconcileAbandonedRuns ticks', async () => {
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

    const admitted = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'dedup-reconcile-1',
        concurrencyGroup: 'dedup-reconcile-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(admitted.status).toBe('admitted')
    const runId = admitted.run!.id

    // Three reconciliation ticks before worker consumption must leave exactly 1 queued entry.
    await engine.reconcileAbandonedRuns()
    await engine.reconcileAbandonedRuns()
    await engine.reconcileAbandonedRuns()

    const first = await engine.nextJob(AbortSignal.timeout(200))
    expect(first?.runId).toBe(runId)
    const second = await engine.nextJob(AbortSignal.timeout(50))
    expect(second).toBeNull()

    await engine.cancelRun(runId)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v8 P1-1 delayed heartbeat must not resurrect cancelled owner)
  it('does not resurrect a cancelled concurrency owner when a delayed renewDaemonLease resumes', async () => {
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
    const originalRefreshExisting = engineConcurrency.refreshExisting.bind(engineConcurrency)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p11-hb-a',
        concurrencyGroup: 'p11-hb-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)

    let releaseRenewal!: () => void
    const renewalGate = new Promise<void>((resolve) => {
      releaseRenewal = resolve
    })
    let markPaused!: () => void
    const renewalPaused = new Promise<void>((resolve) => {
      markPaused = resolve
    })
    let paused = false
    const refreshSpy = vi.spyOn(engineConcurrency, 'refreshExisting').mockImplementation(async (group, runId, opts) => {
      if (!paused && group === 'p11-hb-grp' && runId === runA.id) {
        paused = true
        markPaused()
        await renewalGate
      }
      return originalRefreshExisting(group, runId, opts)
    })

    // Start heartbeat renewal; it validates A is active and pauses right before refreshExisting().
    const renewPromise = engine.renewDaemonLease()
    await renewalPaused

    // Cancel A while renewal is paused; ownership is released.
    await engine.cancelRun(runA.id)
    expect(await engineConcurrency.getActiveRun('p11-hb-grp')).toBeNull()

    // Resume delayed renewal; cancelled owner MUST stay absent.
    releaseRenewal()
    await renewPromise
    expect(await engineConcurrency.getActiveRun('p11-hb-grp')).toBeNull()
    expect((await engine.getRun(runA.id))?.status).toBe('cancelled')

    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun('p11-hb-grp')).toBeNull()

    // Subsequent skip delivery B must be admitted, NOT suppressed.
    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p11-hb-b',
        concurrencyGroup: 'p11-hb-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun('p11-hb-grp')).toBe(admittedB.run!.id)

    refreshSpy.mockRestore()
    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v8 P1-2 check-to-persistence race in markJobStarted)
  it('rolls back markJobStarted to queued when concurrency ownership transfers before persistence', async () => {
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
    const leaseGroup = `${PROJECT_ID}:p12-start-grp`
    const store = engine.getStateStore()
    const originalUpdate = store.updateRunIfRetrying.bind(store)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p12-a',
        concurrencyGroup: 'p12-start-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    const jobA = runA.jobs[0]!

    let releaseStartA!: () => void
    const startAGate = new Promise<void>((resolve) => {
      releaseStartA = resolve
    })
    let markAPaused!: () => void
    const aPaused = new Promise<void>((resolve) => {
      markAPaused = resolve
    })
    let paused = false
    store.updateRunIfRetrying = async (runId, mutator) => {
      if (!paused && runId === runA.id) {
        paused = true
        markAPaused()
        await startAGate
      }
      return originalUpdate(runId, mutator)
    }

    // Start A: passes preliminary getActiveRun check and pauses right before updateRunIfRetrying.
    const startAPromise = engine.markJobStarted(runA.id, jobA.id)
    await aPaused

    // Expire A's lease while A's job is still queued, then admit and start B.
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup, owner: runA.id },
      { $set: { expiresAtMs: Date.now() - 10 } },
    )
    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p12-b',
        concurrencyGroup: 'p12-start-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    const runB = admittedB.run!
    const jobB = runB.jobs[0]!
    expect(await engine.markJobStarted(runB.id, jobB.id)).toBe(true)

    // Resume A's delayed start claim; it must detect lost ownership, roll back to queued, and return false.
    releaseStartA()
    expect(await startAPromise).toBe(false)

    const persistedA = await engine.getRun(runA.id)
    const persistedB = await engine.getRun(runB.id)
    expect(persistedA?.status).toBe('queued')
    expect(persistedA?.startedAt).toBeUndefined()
    expect(persistedA?.jobs[0]?.status).toBe('queued')
    expect(persistedA?.jobs[0]?.executionOwnerId).toBeUndefined()
    expect(persistedA?.jobs[0]?.startedAt).toBeUndefined()
    expect(persistedB?.jobs[0]?.status).toBe('running')
    expect(await engine.assertJobExecutionLease(runA.id, jobA.id)).toBe(false)
    expect(await engine.assertJobExecutionLease(runB.id, jobB.id)).toBe(true)

    store.updateRunIfRetrying = originalUpdate
    await engine.cancelRun(runA.id)
    await engine.cancelRun(runB.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v8 P2 scheduler dedup on expired-group reacquisition)
  it('keeps exactly 1 scheduler entry across repeated lease expiries and reconciliations of an unconsumed queued run', async () => {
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
    const leaseGroup = `${PROJECT_ID}:p2-expiry-dedup-grp`

    const admitted = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p2-expiry-dedup-1',
        concurrencyGroup: 'p2-expiry-dedup-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(admitted.status).toBe('admitted')
    const runId = admitted.run!.id

    for (let i = 0; i < 3; i += 1) {
      await docs.updateOne<ConcurrencyLeaseDoc>(
        'workflow_concurrency_leases',
        { group: leaseGroup },
        { $set: { expiresAtMs: Date.now() - 10 } },
      )
      await engine.reconcileAbandonedRuns()
    }

    const first = await engine.nextJob(AbortSignal.timeout(200))
    expect(first?.runId).toBe(runId)
    const second = await engine.nextJob(AbortSignal.timeout(50))
    expect(second).toBeNull()

    await engine.cancelRun(runId)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v9 P1-1 queued run cancelled right before reconcile reads owner)
  it('does not resurrect cancelled queued ownership across reconcileAbandonedRuns passes', async () => {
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
    const origGetActiveRun = engineConcurrency.getActiveRun.bind(engineConcurrency)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p11-q-a',
        concurrencyGroup: 'v9-p11-q-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!

    // Simulate expired/missing lease so reconciliation considers re-acquiring A.
    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:v9-p11-q-grp` })
    expect(await engineConcurrency.getActiveRun('v9-p11-q-grp')).toBeNull()

    let cancelledInGap = false
    const getActiveSpy = vi.spyOn(engineConcurrency, 'getActiveRun').mockImplementation(async (group) => {
      if (!cancelledInGap && group === 'v9-p11-q-grp') {
        cancelledInGap = true
        await engine.cancelRun(runA.id)
      }
      return origGetActiveRun(group)
    })

    for (let i = 0; i < 3; i += 1) {
      await engine.reconcileAbandonedRuns()
    }
    getActiveSpy.mockRestore()

    expect(cancelledInGap).toBe(true)
    expect((await engine.getRun(runA.id))?.status).toBe('cancelled')
    expect(await engineConcurrency.getActiveRun('v9-p11-q-grp')).toBeNull()

    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p11-q-b',
        concurrencyGroup: 'v9-p11-q-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun('v9-p11-q-grp')).toBe(admittedB.run!.id)

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v9 P1-1 running run cancelled right before cleanupStaleRuns acquires)
  it('does not resurrect cancelled running ownership during cleanupStaleRuns', async () => {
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
    const origGetActiveRun = engineConcurrency.getActiveRun.bind(engineConcurrency)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p11-r-a',
        concurrencyGroup: 'v9-p11-r-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)

    // Remove lease so cleanupStaleRuns enters the active/parked reacquisition path.
    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:v9-p11-r-grp` })
    expect(await engineConcurrency.getActiveRun('v9-p11-r-grp')).toBeNull()

    let cancelledInGap = false
    const getActiveSpy = vi.spyOn(engineConcurrency, 'getActiveRun').mockImplementation(async (group) => {
      if (!cancelledInGap && group === 'v9-p11-r-grp') {
        cancelledInGap = true
        await engine.cancelRun(runA.id)
      }
      return origGetActiveRun(group)
    })

    await engine.cleanupStaleRuns()
    getActiveSpy.mockRestore()

    expect(cancelledInGap).toBe(true)
    expect((await engine.getRun(runA.id))?.status).toBe('cancelled')
    expect(await engineConcurrency.getActiveRun('v9-p11-r-grp')).toBeNull()

    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p11-r-b',
        concurrencyGroup: 'v9-p11-r-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun('v9-p11-r-grp')).toBe(admittedB.run!.id)

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v9 P1-1 post-acquire re-read releases lease cancelled inside acquire gap)
  it('releases recovery lease immediately when run is cancelled right before acquire finishes', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p11-gap-a',
        concurrencyGroup: 'v9-p11-gap-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)

    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:v9-p11-gap-grp` })

    let cancelledDuringAcquire = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (!cancelledDuringAcquire && group === 'v9-p11-gap-grp' && runId === runA.id) {
        cancelledDuringAcquire = true
        await engine.cancelRun(runA.id)
      }
      return origAcquire(group, runId, opts)
    })

    await engine.cleanupStaleRuns()
    acquireSpy.mockRestore()

    expect(cancelledDuringAcquire).toBe(true)
    expect((await engine.getRun(runA.id))?.status).toBe('cancelled')
    expect(await engineConcurrency.getActiveRun('v9-p11-gap-grp')).toBeNull()

    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p11-gap-b',
        concurrencyGroup: 'v9-p11-gap-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun('v9-p11-gap-grp')).toBe(admittedB.run!.id)

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v9 P1-2 transient throw at post-persistence lease refresh barrier)
  it('rolls back markJobStarted on transient refreshExisting error so redelivery starts and completes run A', async () => {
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

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p12-a',
        concurrencyGroup: 'v9-p12-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    const jobA = runA.jobs[0]!

    const entry = await engine.nextJob(AbortSignal.timeout(500))
    expect(entry?.runId).toBe(runA.id)
    expect(entry?.jobId).toBe(jobA.id)

    // Inject a single transient updateOne() failure on workflow_concurrency_leases.
    const originalUpdateOne = docs.updateOne.bind(docs)
    let injectedThrow = false
    docs.updateOne = async (collection, filter, update, options) => {
      if (!injectedThrow && collection === 'workflow_concurrency_leases') {
        injectedThrow = true
        throw new Error('transient concurrency lease updateOne failure')
      }
      return originalUpdateOne(collection, filter, update, options)
    }

    await expect(
      engine.markJobStarted(runA.id, jobA.id, undefined, undefined, entry!.queuedSequence ?? -1),
    ).rejects.toThrow('transient concurrency lease updateOne failure')
    expect(injectedThrow).toBe(true)

    // Job and run must roll back cleanly to queued (NOT stranded running).
    const afterFailure = await engine.getRun(runA.id)
    expect(afterFailure?.status).toBe('queued')
    expect(afterFailure?.startedAt).toBeUndefined()
    expect(afterFailure?.jobs[0]?.status).toBe('queued')
    expect(afterFailure?.jobs[0]?.executionOwnerId).toBeUndefined()
    expect(afterFailure?.jobs[0]?.startedAt).toBeUndefined()
    expect(afterFailure?.jobs[0]?.eventSequence).toBe(entry!.queuedSequence)

    // Follow worker.ts error path: reschedule original entry and redeliver it.
    await engine.rescheduleJob(entry!, 0)
    const redelivered = await engine.nextJob(AbortSignal.timeout(500))
    expect(redelivered?.runId).toBe(runA.id)
    expect(redelivered?.queuedSequence).toBe(entry!.queuedSequence)

    expect(
      await engine.markJobStarted(runA.id, jobA.id, undefined, undefined, redelivered!.queuedSequence ?? -1),
    ).toBe(true)
    await engine.markJobCompleted(runA.id, jobA.id)
    await engine.finalizeRun(runA.id, 'success')

    const completedA = await engine.getRun(runA.id)
    expect(completedA?.status).toBe('success')

    // Subsequent skip run B must be admitted cleanly once A finishes.
    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v9-p12-b',
        concurrencyGroup: 'v9-p12-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')

    docs.updateOne = originalUpdateOne
    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v9 §4 cache-only engines share atomic refreshIfEquals and deleteIfEquals through ProjectScopedCache)
  it('preserves atomic refreshIfEquals and deleteIfEquals across two WorkflowEngines sharing one InMemoryCache', async () => {
    const sharedCache = new InMemoryCache()
    const engineA = new WorkflowEngine({
      cache: sharedCache,
      storage: new InMemoryStorage(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
    })
    const engineB = new WorkflowEngine({
      cache: sharedCache,
      storage: new InMemoryStorage(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
    })

    const concurrencyA = (engineA as unknown as { concurrency: ConcurrencyManager }).concurrency
    const concurrencyB = (engineB as unknown as { concurrency: ConcurrencyManager }).concurrency
    const refreshSpy = vi.spyOn(sharedCache, 'refreshIfEquals')
    const deleteSpy = vi.spyOn(sharedCache, 'deleteIfEquals')

    expect(await concurrencyA.acquire('shared-grp', 'run-A', { ttlMs: 5_000 })).toBe(true)

    // Release A, acquire B, then attempt stale refreshExisting from A.
    await concurrencyA.release('shared-grp', 'run-A')
    expect(deleteSpy).toHaveBeenCalledTimes(1)
    expect(await concurrencyB.acquire('shared-grp', 'run-B', { ttlMs: 5_000 })).toBe(true)

    expect(await concurrencyA.refreshExisting('shared-grp', 'run-A', { ttlMs: 5_000 })).toBe(false)
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(await concurrencyB.getActiveRun('shared-grp')).toBe('run-B')

    // Stale release from A must NOT delete B's lease.
    await concurrencyA.release('shared-grp', 'run-A')
    expect(deleteSpy).toHaveBeenCalledTimes(2)
    expect(await concurrencyB.getActiveRun('shared-grp')).toBe('run-B')
    expect(await concurrencyA.getActiveRun('shared-grp')).toBe('run-B')

    refreshSpy.mockRestore()
    deleteSpy.mockRestore()
    await engineA.dispose()
    await engineB.dispose()
  })

  // probe: V2-01-C (Astra v10 P0 periodic recovery read failure must retain active ownership)
  it('retains active ownership and suppresses competing skip run when periodic recovery post-acquire getRun throws', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)
    const leaseGroup = `${PROJECT_ID}:v10-p0-periodic-grp`

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p0-periodic-a',
        concurrencyGroup: 'v10-p0-periodic-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    const jobA = runA.jobs[0]!
    const stepA = jobA.steps[0]!
    expect(await engine.markJobStarted(runA.id, jobA.id)).toBe(true)
    expect(await engine.markStepStarted(runA.id, jobA.id, stepA.id)).toBe(true)

    await engine.renewDaemonLease()

    // Expire A's lease while step A remains running.
    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup, owner: runA.id },
      { $set: { expiresAtMs: Date.now() - 10 } },
    )

    // Queue another run so periodic reconciliation enters active/parked recovery.
    const queued = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p0-periodic-q',
        concurrencyGroup: 'v10-p0-periodic-grp',
        concurrencyPolicy: 'queue',
      }),
    )
    expect(queued.status).toBe('queued')

    // Let recovery acquire A's expired lease, then inject one transient getRun failure.
    const store = engine.getStateStore()
    const origGetRun = store.getRun.bind(store)
    let failNextGetRun = false
    let injected = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      const ok = await origAcquire(group, runId, opts)
      if (!injected && group === 'v10-p0-periodic-grp' && runId === runA.id && ok) {
        failNextGetRun = true
      }
      return ok
    })
    store.getRun = async (id) => {
      if (failNextGetRun && id === runA.id) {
        failNextGetRun = false
        injected = true
        throw new Error('transient workflow_run_records_v1 read failure')
      }
      return origGetRun(id)
    }

    await expect(engine.reconcileAbandonedRuns()).rejects.toThrow('transient workflow_run_records_v1 read failure')
    store.getRun = origGetRun
    acquireSpy.mockRestore()

    expect(injected).toBe(true)
    expect(await engineConcurrency.getActiveRun('v10-p0-periodic-grp')).toBe(runA.id)

    // Subsequent skip run B must be suppressed so ZERO overlapping running steps occur.
    const attemptB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p0-periodic-b',
        concurrencyGroup: 'v10-p0-periodic-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(attemptB.status).toBe('suppressed')
    expect((await engine.getRun(runA.id))?.jobs[0]?.steps[0]?.status).toBe('running')

    await engine.cancelRun(runA.id)
    await engine.cancelRun(queued.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v10 P0 startup recovery read failure must retain active ownership)
  it('retains active ownership and suppresses competing skip run when startup cleanupStaleRuns post-acquire getRun throws', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)
    const leaseGroup = `${PROJECT_ID}:v10-p0-startup-grp`

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p0-startup-a',
        concurrencyGroup: 'v10-p0-startup-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    const jobA = runA.jobs[0]!
    const stepA = jobA.steps[0]!
    expect(await engine.markJobStarted(runA.id, jobA.id)).toBe(true)
    expect(await engine.markStepStarted(runA.id, jobA.id, stepA.id)).toBe(true)

    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup, owner: runA.id },
      { $set: { expiresAtMs: Date.now() - 10 } },
    )

    const store = engine.getStateStore()
    const origGetRun = store.getRun.bind(store)
    let failNextGetRun = false
    let injected = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      const ok = await origAcquire(group, runId, opts)
      if (!injected && group === 'v10-p0-startup-grp' && runId === runA.id && ok) {
        failNextGetRun = true
      }
      return ok
    })
    store.getRun = async (id) => {
      if (failNextGetRun && id === runA.id) {
        failNextGetRun = false
        injected = true
        throw new Error('transient startup workflow_run_records_v1 read failure')
      }
      return origGetRun(id)
    }

    await expect(engine.cleanupStaleRuns()).rejects.toThrow('transient startup workflow_run_records_v1 read failure')
    store.getRun = origGetRun
    acquireSpy.mockRestore()

    expect(injected).toBe(true)
    expect(await engineConcurrency.getActiveRun('v10-p0-startup-grp')).toBe(runA.id)

    const attemptB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p0-startup-b',
        concurrencyGroup: 'v10-p0-startup-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(attemptB.status).toBe('suppressed')
    expect((await engine.getRun(runA.id))?.jobs[0]?.steps[0]?.status).toBe('running')

    await engine.cancelRun(runA.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v10 P1-1 lost acquire ACK on cancelled run must release lease)
  it('releases recovery lease when acquire commits then throws lost-ACK after run cancellation', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p11-a',
        concurrencyGroup: 'v10-p11-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)

    // Remove lease so startup recovery attempts to reacquire A.
    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:v10-p11-grp` })
    expect(await engineConcurrency.getActiveRun('v10-p11-grp')).toBeNull()

    let injected = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (!injected && group === 'v10-p11-grp' && runId === runA.id) {
        injected = true
        // Cancel right before lease insert commits, then throw a lost acknowledgement.
        await engine.cancelRun(runA.id)
        const ok = await origAcquire(group, runId, opts)
        expect(ok).toBe(true)
        throw new Error('lost recovery acquire acknowledgement')
      }
      return origAcquire(group, runId, opts)
    })

    await expect(engine.cleanupStaleRuns()).rejects.toThrow('lost recovery acquire acknowledgement')
    acquireSpy.mockRestore()

    expect(injected).toBe(true)
    expect((await engine.getRun(runA.id))?.status).toBe('cancelled')
    expect(await engineConcurrency.getActiveRun('v10-p11-grp')).toBeNull()

    // Subsequent skip run B must be admitted, NOT suppressed.
    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p11-b',
        concurrencyGroup: 'v10-p11-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun('v10-p11-grp')).toBe(admittedB.run!.id)

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v10 P1-1 inconclusive post-throw check must retain potential lease)
  it('retains potential recovery lease when acquire throws lost-ACK and post-throw getRun also fails', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'p11-inc-a',
        concurrencyGroup: 'v10-p11-inconclusive-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)
    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:v10-p11-inconclusive-grp` })

    const store = engine.getStateStore()
    const origGetRun = store.getRun.bind(store)
    let failNextGetRun = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (group === 'v10-p11-inconclusive-grp' && runId === runA.id) {
        const ok = await origAcquire(group, runId, opts)
        expect(ok).toBe(true)
        failNextGetRun = true
        throw new Error('lost acquire ack')
      }
      return origAcquire(group, runId, opts)
    })
    store.getRun = async (id) => {
      if (failNextGetRun && id === runA.id) {
        failNextGetRun = false
        throw new Error('getRun outage during ambiguous acquire check')
      }
      return origGetRun(id)
    }

    await expect(engine.cleanupStaleRuns()).rejects.toThrow('lost acquire ack')
    store.getRun = origGetRun
    acquireSpy.mockRestore()

    expect(await engineConcurrency.getActiveRun('v10-p11-inconclusive-grp')).toBe(runA.id)

    await engine.cancelRun(runA.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v10 P1-2 resumed child continuation must roll back cleanly preserving step 1 success)
  it('rolls back resumed child-continuation job start after barrier refresh commits then throws', async () => {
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

    const twoStepSpec: WorkflowSpec = {
      name: 'parent-with-child',
      version: '1.0.0',
      on: { manual: true },
      jobs: {
        main: {
          runsOn: 'local',
          steps: [
            { name: 'spawn-child', uses: 'builtin:noop' },
            { name: 'follow-up', uses: 'builtin:noop' },
          ],
        },
      },
    }

    const admittedParent = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p12-parent',
        concurrencyGroup: 'v10-p12-grp',
        concurrencyPolicy: 'skip',
        spec: twoStepSpec,
      }),
    )
    expect(admittedParent.status).toBe('admitted')
    const parent = admittedParent.run!
    const parentJob = parent.jobs[0]!
    const step1 = parentJob.steps[0]!
    const step2 = parentJob.steps[1]!

    // Consume initial entry and start parent job + step 1.
    const initialEntry = await engine.nextJob(AbortSignal.timeout(500))
    expect(initialEntry?.runId).toBe(parent.id)
    expect(await engine.markJobStarted(parent.id, parentJob.id)).toBe(true)
    expect(await engine.markStepStarted(parent.id, parentJob.id, step1.id)).toBe(true)

    // Create child run and park parent step 1 waiting for child.
    const child = await engine.createRun({
      spec: makeSpec('child-wf'),
      trigger: { type: 'manual', parentRunId: parent.id },
      metadata: { parentRunId: parent.id },
    })
    expect(await engine.markStepWaitingChild(parent.id, parentJob.id, step1.id, child.id)).toBe(true)

    // Complete child and reconcile so step 1 is 'success' and parent job is requeued.
    await engine.finalizeRun(child.id, 'success')
    expect(await engine.reconcileChildInvocations()).toBeGreaterThanOrEqual(1)

    const beforeResume = await engine.getRun(parent.id)
    expect(beforeResume?.jobs[0]?.status).toBe('queued')
    expect(beforeResume?.jobs[0]?.steps[0]?.status).toBe('success')
    expect(beforeResume?.jobs[0]?.steps[1]?.status).toBe('queued')

    // Drain child entry if queued and fetch resumed parent entry.
    let resumedEntry = await engine.nextJob(AbortSignal.timeout(500))
    while (resumedEntry && resumedEntry.runId !== parent.id) {
      resumedEntry = await engine.nextJob(AbortSignal.timeout(500))
    }
    expect(resumedEntry?.runId).toBe(parent.id)

    // Commit the concurrency refresh, then throw a lost-ACK error.
    const originalUpdateOne = docs.updateOne.bind(docs)
    let injectedThrow = false
    docs.updateOne = async (collection, filter, update, options) => {
      const updated = await originalUpdateOne(collection, filter, update, options)
      if (!injectedThrow && collection === 'workflow_concurrency_leases') {
        injectedThrow = true
        throw new Error('lost barrier refresh acknowledgement')
      }
      return updated
    }

    await expect(
      engine.markJobStarted(parent.id, parentJob.id, undefined, undefined, resumedEntry!.queuedSequence ?? -1),
    ).rejects.toThrow('lost barrier refresh acknowledgement')
    docs.updateOne = originalUpdateOne
    expect(injectedThrow).toBe(true)

    // Resumed job must roll back cleanly to queued while preserving step 1 success!
    const afterFailure = await engine.getRun(parent.id)
    expect(afterFailure?.jobs[0]?.status).toBe('queued')
    expect(afterFailure?.jobs[0]?.executionOwnerId).toBeUndefined()
    expect(afterFailure?.jobs[0]?.startedAt).toBeUndefined()
    expect(afterFailure?.jobs[0]?.eventSequence).toBe(resumedEntry!.queuedSequence)
    expect(afterFailure?.jobs[0]?.steps[0]?.status).toBe('success')
    expect(afterFailure?.jobs[0]?.steps[1]?.status).toBe('queued')

    // Redelivery must start and complete cleanly.
    await engine.rescheduleJob(resumedEntry!, 0)
    const redelivered = await engine.nextJob(AbortSignal.timeout(500))
    expect(redelivered?.runId).toBe(parent.id)
    expect(redelivered?.queuedSequence).toBe(resumedEntry!.queuedSequence)

    expect(
      await engine.markJobStarted(parent.id, parentJob.id, undefined, undefined, redelivered!.queuedSequence ?? -1),
    ).toBe(true)
    expect(await engine.markStepStarted(parent.id, parentJob.id, step2.id)).toBe(true)
    await engine.markStepCompleted(parent.id, parentJob.id, step2.id)
    await engine.markJobCompleted(parent.id, parentJob.id)
    await engine.finalizeRun(parent.id, 'success')

    expect((await engine.getRun(parent.id))?.status).toBe('success')

    // Subsequent skip run B must be admitted cleanly.
    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v10-p12-b',
        concurrencyGroup: 'v10-p12-grp',
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-C (Astra v10 §4 stale cache replace across two WorkflowEngines sharing one InMemoryCache)
  it('prevents stale replace(A -> C) from overwriting B across two WorkflowEngines sharing one InMemoryCache', async () => {
    const sharedCache = new InMemoryCache()
    const engineA = new WorkflowEngine({
      cache: sharedCache,
      storage: new InMemoryStorage(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
    })
    const engineB = new WorkflowEngine({
      cache: sharedCache,
      storage: new InMemoryStorage(),
      events: new InMemoryEventBus(),
      logger,
      secretProvider: createDefaultSecretProvider(),
      projectId: PROJECT_ID,
    })

    const concurrencyA = (engineA as unknown as { concurrency: ConcurrencyManager }).concurrency
    const concurrencyB = (engineB as unknown as { concurrency: ConcurrencyManager }).concurrency

    expect(await concurrencyA.acquire('shared-replace-grp', 'run-A', { ttlMs: 5_000 })).toBe(true)

    let markPaused!: () => void
    const paused = new Promise<void>((resolve) => {
      markPaused = resolve
    })
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      resume = resolve
    })
    const origReplaceIfEquals = sharedCache.replaceIfEquals.bind(sharedCache)
    let intercepted = false
    const replaceSpy = vi
      .spyOn(sharedCache, 'replaceIfEquals')
      .mockImplementation(async (key, expected, next, ttl) => {
        if (!intercepted && expected === 'run-A' && next === 'run-C') {
          intercepted = true
          markPaused()
          await gate
        }
        return origReplaceIfEquals(key, expected, next, ttl)
      })

    const replacePromise = concurrencyA.replace('shared-replace-grp', 'run-A', 'run-C', { ttlMs: 5_000 })
    await paused

    await concurrencyA.release('shared-replace-grp', 'run-A')
    expect(await concurrencyB.acquire('shared-replace-grp', 'run-B', { ttlMs: 5_000 })).toBe(true)

    resume()
    expect(await replacePromise).toEqual({ replaced: false, previousRunId: 'run-B' })
    expect(intercepted).toBe(true)
    expect(await concurrencyA.getActiveRun('shared-replace-grp')).toBe('run-B')
    expect(await concurrencyB.getActiveRun('shared-replace-grp')).toBe('run-B')

    replaceSpy.mockRestore()
    await engineA.dispose()
    await engineB.dispose()
  })

  // probe: V2-01-B (Astra v11 P1-2 inconclusive post-acquire read on cancelled run must release on healthy tick)
  it('retains cancelled recovery lease during getRun failure then releases on healthy reconciliation so skip run B is admitted', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)
    const groupName = 'v11-p12-post-acquire-grp'

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v11-p12-post-acquire-a',
        concurrencyGroup: groupName,
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)

    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:${groupName}` })
    expect(await engineConcurrency.getActiveRun(groupName)).toBeNull()

    const store = engine.getStateStore()
    const origGetRun = store.getRun.bind(store)
    let failRemaining = 0
    let injected = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (!injected && group === groupName && runId === runA.id) {
        injected = true
        await engine.cancelRun(runA.id)
        const ok = await origAcquire(group, runId, opts)
        expect(ok).toBe(true)
        // Fail both the immediate post-acquire read and one follow-up revalidation read.
        failRemaining = 2
        return ok
      }
      return origAcquire(group, runId, opts)
    })
    store.getRun = async (id) => {
      if (failRemaining > 0 && id === runA.id) {
        failRemaining -= 1
        throw new Error('transient getRun outage after recovery acquire')
      }
      return origGetRun(id)
    }

    await expect(engine.cleanupStaleRuns()).rejects.toThrow('transient getRun outage after recovery acquire')
    acquireSpy.mockRestore()
    expect(injected).toBe(true)
    expect((await origGetRun(runA.id))?.status).toBe('cancelled')

    // Lease MUST remain held while getRun is still failing.
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(runA.id)
    await engine.reconcileAbandonedRuns()
    expect(failRemaining).toBe(0)
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(runA.id)

    // Once storage recovers, reconciliation revalidates and releases cancelled ownership.
    store.getRun = origGetRun
    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun(groupName)).toBeNull()

    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v11-p12-post-acquire-b',
        concurrencyGroup: groupName,
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(admittedB.run!.id)

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v11 P1-2 lost-ACK + inconclusive post-throw read must release on healthy tick)
  it('retains cancelled recovery lease during lost-ACK + getRun failure then releases on healthy reconciliation', async () => {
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
    const origAcquire = engineConcurrency.acquire.bind(engineConcurrency)
    const groupName = 'v11-p12-lost-ack-grp'

    const admittedA = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v11-p12-lost-ack-a',
        concurrencyGroup: groupName,
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedA.status).toBe('admitted')
    const runA = admittedA.run!
    expect(await engine.markJobStarted(runA.id, runA.jobs[0]!.id)).toBe(true)

    await docs.deleteMany<ConcurrencyLeaseDoc>('workflow_concurrency_leases', { group: `${PROJECT_ID}:${groupName}` })

    const store = engine.getStateStore()
    const origGetRun = store.getRun.bind(store)
    let failNextGetRun = false
    let injected = false
    const acquireSpy = vi.spyOn(engineConcurrency, 'acquire').mockImplementation(async (group, runId, opts) => {
      if (!injected && group === groupName && runId === runA.id) {
        injected = true
        await engine.cancelRun(runA.id)
        const ok = await origAcquire(group, runId, opts)
        expect(ok).toBe(true)
        failNextGetRun = true
        throw new Error('lost recovery acquire acknowledgement')
      }
      return origAcquire(group, runId, opts)
    })
    store.getRun = async (id) => {
      if (failNextGetRun && id === runA.id) {
        failNextGetRun = false
        throw new Error('getRun outage during ambiguous acquire check')
      }
      return origGetRun(id)
    }

    await expect(engine.cleanupStaleRuns()).rejects.toThrow('lost recovery acquire acknowledgement')
    store.getRun = origGetRun
    acquireSpy.mockRestore()

    expect(injected).toBe(true)
    expect((await engine.getRun(runA.id))?.status).toBe('cancelled')
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(runA.id)

    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun(groupName)).toBeNull()

    const admittedB = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v11-p12-lost-ack-b',
        concurrencyGroup: groupName,
        concurrencyPolicy: 'skip',
      }),
    )
    expect(admittedB.status).toBe('admitted')
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(admittedB.run!.id)

    await engine.cancelRun(admittedB.run!.id)
    await engine.dispose()
  })

  // probe: V2-01-B (Astra v11 P1-3 resumed running parent must recover missing eligible queued job with 1-entry dedup)
  it('reacquires lease and reschedules missing queued job for a resumed running parent with exactly 1 scheduler entry', async () => {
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
    const groupName = 'v11-p13-resumed-parent-grp'
    const leaseGroup = `${PROJECT_ID}:${groupName}`

    const twoStepSpec: WorkflowSpec = {
      name: 'parent-resumed-dispatch',
      version: '1.0.0',
      on: { manual: true },
      jobs: {
        main: {
          runsOn: 'local',
          steps: [
            { name: 'spawn-child', uses: 'builtin:noop' },
            { name: 'follow-up', uses: 'builtin:noop' },
          ],
        },
      },
    }

    const admittedParent = await engine.submitAutomation(
      makeInput({
        idempotencyKey: 'v11-p13-parent',
        concurrencyGroup: groupName,
        concurrencyPolicy: 'skip',
        spec: twoStepSpec,
      }),
    )
    expect(admittedParent.status).toBe('admitted')
    const parent = admittedParent.run!
    const parentJob = parent.jobs[0]!
    const step1 = parentJob.steps[0]!
    const step2 = parentJob.steps[1]!

    // Start parent job + step 1, park waiting on child, then complete child.
    const initialEntry = await engine.nextJob(AbortSignal.timeout(500))
    expect(initialEntry?.runId).toBe(parent.id)
    expect(await engine.markJobStarted(parent.id, parentJob.id)).toBe(true)
    expect(await engine.markStepStarted(parent.id, parentJob.id, step1.id)).toBe(true)

    const child = await engine.createRun({
      spec: makeSpec('child-wf-p13'),
      trigger: { type: 'manual', parentRunId: parent.id },
      metadata: { parentRunId: parent.id },
    })
    expect(await engine.markStepWaitingChild(parent.id, parentJob.id, step1.id, child.id)).toBe(true)
    await engine.finalizeRun(child.id, 'success')
    expect(await engine.reconcileChildInvocations()).toBeGreaterThanOrEqual(1)

    // Dequeue the resumed parent entry, then expire the parent's lease before markJobStarted().
    let resumedEntry = await engine.nextJob(AbortSignal.timeout(500))
    while (resumedEntry && resumedEntry.runId !== parent.id) {
      resumedEntry = await engine.nextJob(AbortSignal.timeout(500))
    }
    expect(resumedEntry?.runId).toBe(parent.id)

    await docs.updateOne<ConcurrencyLeaseDoc>(
      'workflow_concurrency_leases',
      { group: leaseGroup, owner: parent.id },
      { $set: { expiresAtMs: Date.now() - 10 } },
    )
    expect(
      await engine.markJobStarted(parent.id, parentJob.id, undefined, undefined, resumedEntry!.queuedSequence ?? -1),
    ).toBe(false)

    // Periodic reconciliation must reacquire the lease AND reschedule the missing queued job once.
    await engine.reconcileAbandonedRuns()
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(parent.id)

    // Repeated reconciliation must NOT enqueue duplicate scheduler entries.
    await engine.reconcileAbandonedRuns()
    await engine.reconcileAbandonedRuns()

    const schedulingCache = (engine as unknown as { schedulingCache: InMemoryCache }).schedulingCache
    const entries = await schedulingCache.zrangebyscore('kb:jobqueue:normal', 0, Number.MAX_SAFE_INTEGER)
    const parentEntries = entries
      .map((raw) => JSON.parse(raw) as { runId?: string; jobId?: string; queuedSequence?: number })
      .filter((entry) => entry.runId === parent.id && entry.jobId === parentJob.id)
    expect(parentEntries).toHaveLength(1)

    // Also verify recovery when the lease IS still held (activeRunId !== null)
    // and the scheduler entry disappears before markJobStarted().
    const droppedEntry = await engine.nextJob(AbortSignal.timeout(500))
    expect(droppedEntry?.runId).toBe(parent.id)
    expect(await engineConcurrency.getActiveRun(groupName)).toBe(parent.id)
    await engine.reconcileAbandonedRuns()

    // Recovered entry must start and complete step 2 cleanly.
    const recoveredEntry = await engine.nextJob(AbortSignal.timeout(500))
    expect(recoveredEntry?.runId).toBe(parent.id)
    expect(recoveredEntry?.jobId).toBe(parentJob.id)
    expect(
      await engine.markJobStarted(parent.id, parentJob.id, undefined, undefined, recoveredEntry!.queuedSequence ?? -1),
    ).toBe(true)
    expect(await engine.markStepStarted(parent.id, parentJob.id, step2.id)).toBe(true)
    await engine.markStepCompleted(parent.id, parentJob.id, step2.id)
    await engine.markJobCompleted(parent.id, parentJob.id)
    await engine.finalizeRun(parent.id, 'success')
    expect((await engine.getRun(parent.id))?.status).toBe('success')

    await engine.dispose()
  })
})
