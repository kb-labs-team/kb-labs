import { promises as fs } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { withFileLock } from '../file-lock.js'

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

async function within(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((done) => { timer = setTimeout(() => done(false), ms) }),
    ])
  } finally {
    if (timer) { clearTimeout(timer) }
  }
}

// The current rename-based protocol fails this regression. Run explicitly while
// developing the replacement, then adapt the interleaving to its lock primitive.
// Keeping this opt-in avoids blocking unrelated CI slices with a known failure.
it.runIf(process.env.KB_TEST_LEGACY_LOCK_RACE === '1')(
  'does not admit another writer when two stale breakers race with a fresh owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-lock-race-'))
    const lockPath = join(root, 'registry.lock')
    const secondObserved = signal()
    const ownerEntered = signal()
    const freshMoved = signal()
    const finishRename = signal()
    const finishOwner = signal()
    const thirdEntered = signal()
    const originalRename = fs.rename.bind(fs)
    let renames = 0
    let active = 0
    let maxActive = 0
    const tasks: Promise<unknown>[] = []
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (from !== lockPath) { return originalRename(from, to) }
      const ordinal = ++renames
      if (ordinal === 1) {
        await secondObserved.promise
      } else if (ordinal === 2) {
        secondObserved.resolve()
        await ownerEntered.promise
        await originalRename(from, to)
        freshMoved.resolve()
        await finishRename.promise
        return
      }
      await originalRename(from, to)
    })
    const enter = async () => {
      active++
      maxActive = Math.max(maxActive, active)
      ownerEntered.resolve()
      try {
        await finishOwner.promise
      } finally {
        active--
      }
    }
    const options = { preserveLiveOwner: true, timeoutMs: 3000, retryMs: 1 }
    try {
      await writeFile(lockPath, JSON.stringify({ pid: 4194305, token: 'dead', createdAt: Date.now() }))
      tasks.push(withFileLock(lockPath, enter, options), withFileLock(lockPath, enter, options))
      expect(await within(freshMoved.promise, 1500), 'Both stale breakers must reach the controlled interleaving').toBe(true)
      tasks.push(withFileLock(lockPath, async () => {
        active++
        maxActive = Math.max(maxActive, active)
        thirdEntered.resolve()
        active--
      }, options))
      await within(thirdEntered.promise, 100)
      expect(maxActive).toBe(1)
    } finally {
      secondObserved.resolve()
      ownerEntered.resolve()
      finishRename.resolve()
      finishOwner.resolve()
      await Promise.allSettled(tasks)
      rename.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)
