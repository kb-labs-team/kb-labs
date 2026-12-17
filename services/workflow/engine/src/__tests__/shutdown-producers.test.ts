import { expect, it, vi } from 'vitest'
import { InMemoryCache, InMemoryEventBus, InMemoryStorage } from '@kb-labs/core-platform/inmemory'
import { mockLogger } from '@kb-labs/shared-testing'
import { WorkflowEngine } from '../engine.js'
import { EnvSecretProvider } from '../secrets.js'

const spec = { name: 'shutdown-producer', version: '1.0.0', on: { manual: true }, jobs: {
  main: { runsOn: 'local' as const, steps: [{ name: 'Echo', uses: 'builtin:shell' as const, with: { run: 'echo fixture' } }] },
} }

function makeEngine(cache = new InMemoryCache()) {
  return new WorkflowEngine({
    projectId: 'prj_0000000000000001', workspaceRoot: '/tmp/workflow-shutdown-fixture',
    cache, storage: new InMemoryStorage(), events: new InMemoryEventBus(),
    logger: mockLogger(), secretProvider: new EnvSecretProvider(),
  })
}

it('drains a registered retry before disposing the engine', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const cache = new InMemoryCache()
  const engine = makeEngine(cache)
  try {
    const run = await engine.createRun({ spec, trigger: { type: 'manual' } })
    const job = run.jobs[0]!
    await engine.markJobStarted(run.id, job.id)
    await engine.markJobFailed(run.id, job.id, new Error('retry fixture'), undefined, {
      max: 3, initialIntervalMs: 1000, on: ['infrastructure', 'unknown', 'command'],
    })
    const enqueue = vi.spyOn(cache, 'zadd')
    let disposed = false
    const disposing = engine.dispose().then(() => { disposed = true })
    await Promise.resolve()
    expect(disposed).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    await disposing
    expect(enqueue.mock.calls.filter(([key]) => key.endsWith('kb:jobqueue:normal'))).toHaveLength(1)
  } finally {
    await engine.dispose()
    vi.useRealTimers()
  }
})
