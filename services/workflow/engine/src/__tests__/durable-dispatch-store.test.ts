import { fork, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'

const worker = fileURLToPath(new URL('./fixtures/durable-dispatch-worker.mjs', import.meta.url))
let root: string | undefined
const children: ChildProcess[] = []

async function database() {
  root = await mkdtemp(join(tmpdir(), 'kb-durable-dispatch-'))
  return join(root, 'dispatch.sqlite')
}

function start(path: string, mode = 'claim') {
  const child = fork(worker, [path, 'project-a', 'dispatch-a', mode], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  children.push(child)
  let stderr = ''
  child.stderr?.on('data', (data: Buffer) => { stderr += data.toString() })
  let reportedError: string | undefined
  let readyResolve!: () => void
  const ready = new Promise<void>((resolve) => { readyResolve = resolve })
  const result = new Promise<string | null>((resolve, reject) => {
    child.on('message', (message) => {
      const body = message as { ready?: boolean; claimed: string | null; error?: string }
      reportedError = body.error
      if (body.ready) { readyResolve() }
      else { resolve(body.claimed) }
    })
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`Worker exited ${code}: ${stderr}`)))
  })
  void result.catch(() => {})
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0 || signal === 'SIGKILL') { resolve() }
      else { reject(new Error(`Worker exited ${code}: ${stderr}`)) }
    })
  })
  void exited.catch(() => {})
  return { child, result, exited, ready, get reportedError() { return reportedError } }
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

it('allows exactly one independent process to claim a due dispatch', async () => {
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  try {
    store.enqueue({ dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 1 })
    const contenders = Array.from({ length: 8 }, () => start(path))
    const claims = await Promise.all(contenders.map((child) => child.result))
    await Promise.all(contenders.map((child) => child.exited))
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1)
    expect(store.get('dispatch-a')?.state).toBe('claimed')
  } finally { store.close() }
}, 20000)

it('keeps an ambiguous claim after a claimant crashes and never automatically reclaims it', async () => {
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  try {
    store.enqueue({ dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 1 })
    const claimant = start(path, 'hold')
    const claimId = await claimant.result
    expect(claimId).toBeTruthy()
    claimant.child.kill('SIGKILL')
    await claimant.exited
    expect(store.claim('dispatch-a', 'registration-a', Date.now())).toBeNull()
    expect(store.get('dispatch-a')).toMatchObject({ state: 'claimed', claimId })
    expect(store.hold('dispatch-a', 'wrong-claim')).toBe(false)
    expect(store.hold('dispatch-a', claimId!)).toBe(true)
    expect(store.get('dispatch-a')?.state).toBe('held')
  } finally { store.close() }
}, 20000)

it('enforces namespace, registration, due time and unique dispatch identity', async () => {
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const a = new DurableDispatchStore(path, 'project-a')
  const b = new DurableDispatchStore(path, 'project-b')
  try {
    const input = { dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 100 }
    a.enqueue(input)
    expect(() => a.enqueue(input)).toThrow()
    expect(b.get(input.dispatchId)).toBeNull()
    expect(b.claim(input.dispatchId, input.registrationId, 100)).toBeNull()
    expect(a.claim(input.dispatchId, 'other-registration', 100)).toBeNull()
    expect(a.claim(input.dispatchId, input.registrationId, 99)).toBeNull()
    expect(a.claim(input.dispatchId, input.registrationId, 100)?.claimId).toBeTruthy()
    expect(a.claim(input.dispatchId, input.registrationId, 100)).toBeNull()
  } finally { a.close(); b.close() }
})

it('makes retry atomic with the previous claim and rejects stale claim tokens', async () => {
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  try {
    const input = { dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 1 }
    store.enqueue(input)
    const claim = store.claim(input.dispatchId, input.registrationId, 1)!
    expect(store.retry(input.dispatchId, 'wrong-token', 'dispatch-b', 2)).toBe(false)
    expect(() => store.retry(input.dispatchId, claim.claimId!, input.dispatchId, 2)).toThrow()
    expect(store.get(input.dispatchId)?.state).toBe('claimed')
    expect(store.retry(input.dispatchId, claim.claimId!, 'dispatch-b', 2)).toBe(true)
    expect(store.get(input.dispatchId)?.state).toBe('retried')
    expect(store.get('dispatch-b')).toMatchObject({ ...input, dispatchId: 'dispatch-b', dueAt: 2, state: 'queued' })
    expect(store.retry(input.dispatchId, claim.claimId!, 'dispatch-c', 3)).toBe(false)
    expect(store.cancel('dispatch-b', input.registrationId)).toBe(true)
    expect(store.claim('dispatch-b', input.registrationId, 2)).toBeNull()
  } finally { store.close() }
})

it('requires the current claim token to finish a dispatch', async () => {
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  try {
    store.enqueue({ dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 1 })
    const claim = store.claim('dispatch-a', 'registration-a', 1)!
    expect(store.complete('dispatch-a', 'wrong-token')).toBe(false)
    expect(store.cancel('dispatch-a', 'registration-a')).toBe(false)
    expect(store.complete('dispatch-a', claim.claimId!)).toBe(true)
    expect(store.complete('dispatch-a', claim.claimId!)).toBe(false)
    expect(store.get('dispatch-a')?.state).toBe('completed')
  } finally { store.close() }
})

it('never returns a claim token when the durable commit is blocked by a reader', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  store.enqueue({ dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 1 })
  store.close()
  const reader = new DatabaseSync(path)
  const writer = start(path, 'busy-claim')
  await writer.ready
  try {
    reader.exec('BEGIN')
    reader.prepare('SELECT * FROM dispatches').all()
    writer.child.send('claim')
    expect(await writer.result).toBeNull()
    expect(writer.reportedError).toContain('database is locked')
    await writer.exited
  } finally {
    reader.exec('ROLLBACK')
    reader.close()
  }
  const reopened = new DurableDispatchStore(path, 'project-a')
  try { expect(reopened.get('dispatch-a')?.state).toBe('queued') }
  finally { reopened.close() }
}, 20000)

it('prevents two active dispatches for one job and checks registration on cancellation', async () => {
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  try {
    const input = { dispatchId: 'dispatch-a', registrationId: 'registration-a', runId: 'run-a', jobId: 'job-a', dueAt: 1 }
    store.enqueue(input)
    expect(() => store.enqueue({ ...input, dispatchId: 'dispatch-b' })).toThrow()
    expect(() => store.enqueue({ ...input, dispatchId: 'dispatch-c', registrationId: 'registration-b' })).toThrow()
    expect(store.cancel('dispatch-a', 'wrong-registration')).toBe(false)
    expect(store.get('dispatch-a')?.state).toBe('queued')
    expect(store.cancel('dispatch-a', input.registrationId)).toBe(true)
  } finally { store.close() }
})

it('rejects a database with a forged version-one schema', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const db = new DatabaseSync(path)
  db.exec('CREATE TABLE dispatches (projectId TEXT); PRAGMA user_version = 1;')
  db.close()
  expect(() => new DurableDispatchStore(path, 'project-a')).toThrow('schema')
})

it('rejects an unexpected trigger whose name resembles SQLite internal objects', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { DurableDispatchStore } = await import('../durable-dispatch-store.js')
  const path = await database()
  const store = new DurableDispatchStore(path, 'project-a')
  store.close()
  const db = new DatabaseSync(path)
  db.exec('CREATE TRIGGER sqliteAudit AFTER INSERT ON dispatches BEGIN SELECT 1; END;')
  db.close()
  expect(() => new DurableDispatchStore(path, 'project-a')).toThrow('schema')
})
