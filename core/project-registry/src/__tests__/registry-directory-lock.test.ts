import { fork, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const worker = fileURLToPath(new URL('./fixtures/registry-directory-lock-worker.mjs', import.meta.url))
let root: string | undefined
const children: ChildProcess[] = []

async function fixture() {
  root = await mkdtemp(join(tmpdir(), 'kb-registry-directory-lock-'))
  await writeFile(join(root, 'counter'), '0')
  return root
}

function start(path: string, mode = 'increment') {
  const child = fork(worker, [path, mode], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  children.push(child)
  let stderr = ''
  child.stderr?.on('data', (data: Buffer) => { stderr += data.toString() })
  const held = new Promise<void>((resolve, reject) => {
    child.on('message', (message) => {
      if (message === 'held') { resolve() }
    })
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`Worker exited ${code}: ${stderr}`)))
  })
  const messages = new Map<string, () => void>()
  const waitFor = (name: string) => new Promise<void>((resolve) => { messages.set(name, resolve) })
  child.on('message', (message) => {
    if (typeof message === 'string') { messages.get(message)?.() }
  })
  // Only the holder needs the held notification.
  void held.catch(() => {})
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => {
      if (code !== 0 && mode !== 'hold') { reject(new Error(`Worker exited ${code}: ${stderr}`)) }
      else { resolve(code) }
    })
  })
  void exited.catch(() => {})
  return { child, held, exited, waitFor }
}

afterEach(async () => {
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) { return }
    const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()) })
    child.kill('SIGKILL')
    await closed
  }))
  if (root) { await rm(root, { recursive: true, force: true }); root = undefined }
})

it('serializes independent processes including concurrent recovery of a dead owner', async () => {
  const path = await fixture()
  const holder = start(path, 'hold')
  await holder.held
  holder.child.kill('SIGKILL')
  await holder.exited
  const contenders = Array.from({ length: 10 }, () => start(path))
  await Promise.all(contenders.map((child) => child.exited))
  expect(await readFile(join(path, 'counter'), 'utf8')).toBe('10')
  expect(await readdir(path)).toEqual(['counter'])
}, 20000)

it('fails closed on a legacy lock file without changing it', async () => {
  const { withRegistryDirectoryLock } = await import('../registry-directory-lock.js')
  const path = await fixture()
  const lock = join(path, 'projects.json.lock')
  await writeFile(lock, 'legacy lock')
  let entered = false
  await expect(withRegistryDirectoryLock(lock, async () => { entered = true }, { timeoutMs: 50, retryMs: 2 }))
    .rejects.toThrow()
  expect(entered).toBe(false)
  expect(await readFile(lock, 'utf8')).toBe('legacy lock')
})

it('does not expire or replace a live owner', async () => {
  const { withRegistryDirectoryLock } = await import('../registry-directory-lock.js')
  const path = await fixture()
  const holder = start(path, 'hold')
  await holder.held
  const lock = join(path, 'projects.json.lock')
  const markers = await readdir(lock)
  expect(markers).toHaveLength(1)
  await expect(withRegistryDirectoryLock(lock, async () => {
    throw new Error('Entered while the owner was alive')
  }, { timeoutMs: 50, retryMs: 2 })).rejects.toThrow('Timed out')
  expect(await readdir(lock)).toEqual(markers)
  holder.child.kill('SIGKILL')
  await holder.exited
  await expect(withRegistryDirectoryLock(lock, async () => 'recovered')).resolves.toBe('recovered')
}, 20000)

it('does not reap a stopped live owner even when its marker is older than the legacy TTL', async () => {
  const { withRegistryDirectoryLock } = await import('../registry-directory-lock.js')
  const path = await fixture()
  const holder = start(path, 'hold')
  await holder.held
  holder.child.kill('SIGSTOP')
  const lock = join(path, 'projects.json.lock')
  const markers = await readdir(lock)
  expect(markers).toHaveLength(1)
  const old = new Date(Date.now() - 60_000)
  await utimes(join(lock, markers[0]!), old, old)
  let entered = false
  await expect(withRegistryDirectoryLock(lock, async () => { entered = true }, {
    timeoutMs: 100, retryMs: 2,
  })).rejects.toThrow('Timed out')
  expect(entered).toBe(false)
  expect(await readdir(lock)).toEqual(markers)
  holder.child.kill('SIGCONT')
  holder.child.kill('SIGKILL')
  await holder.exited
}, 20000)

it('a delayed reaper cannot remove the marker of a newly admitted owner', async () => {
  const path = await fixture()
  const original = start(path, 'hold')
  await original.held
  original.child.kill('SIGKILL')
  await original.exited

  const delayed = start(path, 'delayed-reaper')
  await delayed.waitFor('before-reap')
  const replacement = start(path, 'hold')
  await replacement.held
  const lock = join(path, 'projects.json.lock')
  const replacementMarkers = await readdir(lock)
  expect(replacementMarkers).toHaveLength(1)

  const reaped = delayed.waitFor('after-reap')
  delayed.child.send('continue-reap')
  await reaped
  expect(await readdir(lock)).toEqual(replacementMarkers)
  expect(await readFile(join(path, 'counter'), 'utf8')).toBe('0')

  replacement.child.kill('SIGKILL')
  await replacement.exited
  await delayed.exited
  expect(await readFile(join(path, 'counter'), 'utf8')).toBe('1')
}, 20000)

it('does not enter after the deadline even if the owner releases during a retry delay', async () => {
  const { withRegistryDirectoryLock } = await import('../registry-directory-lock.js')
  const path = await fixture()
  const lock = join(path, 'projects.json.lock')
  let release!: () => void
  let entered!: () => void
  const ownerEntered = new Promise<void>((resolve) => { entered = resolve })
  const owner = withRegistryDirectoryLock(lock, async () => {
    entered()
    await new Promise<void>((resolve) => { release = resolve })
  })
  await ownerEntered
  let lateEntry = false
  const waiter = withRegistryDirectoryLock(lock, async () => { lateEntry = true }, {
    timeoutMs: 20, retryMs: 100,
  })
  const rejection = expect(waiter).rejects.toMatchObject({ code: 'KB_PROJECT_REGISTRY_LOCKED' })
  await new Promise((resolve) => { setTimeout(resolve, 50) })
  release()
  await owner
  await rejection
  expect(lateEntry).toBe(false)
})

it('fails closed when a dead owner belongs to another PID namespace', async () => {
  const { withRegistryDirectoryLock } = await import('../registry-directory-lock.js')
  const path = await fixture()
  const holder = start(path, 'hold')
  await holder.held
  holder.child.kill('SIGKILL')
  await holder.exited
  const lock = join(path, 'projects.json.lock')
  const markers = await readdir(lock)
  const marker = join(lock, markers[0]!)
  const payload = JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>
  payload.namespace = 'linux:pid:[different-namespace]'
  await writeFile(marker, JSON.stringify(payload))
  await expect(withRegistryDirectoryLock(lock, async () => 'unsafe', { timeoutMs: 50, retryMs: 2 }))
    .rejects.toMatchObject({ code: 'KB_PROJECT_REGISTRY_LOCKED', message: expect.stringContaining('offline recovery') })
  expect(await readdir(lock)).toEqual(markers)
}, 20000)
