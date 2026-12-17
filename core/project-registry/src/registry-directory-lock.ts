import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, readdir, readlink, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { promisify } from 'node:util'
import { ProjectRegistryError } from './errors.js'

interface DirectoryLockOptions {
  timeoutMs?: number
  retryMs?: number
}

const OWNER_MARKER = /^owner-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

const executeFile = promisify(execFile)
const BOOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
let namespacePromise: Promise<string> | undefined

async function identifyNamespace(): Promise<string> {
  if (process.platform === 'darwin') {
    // Native macOS processes share the kernel PID namespace. A boot-session
    // UUID prevents treating another kernel's PID as a local PID.
    const { stdout } = await executeFile('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'])
    const boot = stdout.trim()
    if (!BOOT_ID.test(boot)) { throw new Error('Cannot identify the macOS boot session') }
    return `darwin:${boot.toLowerCase()}`
  }
  if (process.platform === 'linux') {
    const [namespace, bootFile] = await Promise.all([
      readlink('/proc/self/ns/pid'),
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'),
    ])
    const boot = bootFile.trim()
    if (!/^pid:\[\d+\]$/.test(namespace) || !BOOT_ID.test(boot)) {
      throw new Error('Cannot identify the Linux boot session and PID namespace')
    }
    return `linux:${boot.toLowerCase()}:${namespace}`
  }
  throw new Error('Registry directory locks require local macOS or Linux')
}

function processNamespace(): Promise<string> {
  // A process cannot change its own PID namespace. Fail closed if identification
  // fails, even when the lock path happens to be free.
  namespacePromise ??= identifyNamespace()
  return namespacePromise
}

function lockTimeout(timeoutMs: number): ProjectRegistryError {
  return new ProjectRegistryError(
    { code: 'KB_PROJECT_REGISTRY_LOCKED', details: { timeoutMs: String(timeoutMs) } },
    `Timed out after ${timeoutMs}ms waiting for the registry lock.`,
  )
}

function isDeadProcess(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) { return false }
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return errorCode(error) === 'ESRCH'
  }
}

/**
 * Remove only the uniquely named marker read from a dead owner. A concurrent
 * replacement has a different marker, so neither unlink nor nonrecursive rmdir
 * can remove a live owner's populated directory.
 */
async function reapDeadOwner(lockPath: string, namespace: string): Promise<'foreign' | void> {
  try {
    const stat = await lstat(lockPath)
    if (!stat.isDirectory()) { return } // Legacy files and symlinks fail closed.
    const entries = await readdir(lockPath)
    if (entries.length === 0) {
      await rmdir(lockPath).catch(() => undefined)
      return
    }
    const marker = entries[0]!
    const match = OWNER_MARKER.exec(marker)
    if (entries.length !== 1 || !match) { return }
    const raw: unknown = JSON.parse(await readFile(join(lockPath, marker), 'utf8'))
    if (typeof raw !== 'object' || raw === null || !('pid' in raw) ||
      !('token' in raw) || raw.token !== match[1] || !('namespace' in raw)) { return }
    if (raw.namespace !== namespace) { return 'foreign' }
    if (typeof raw.pid !== 'number' || !isDeadProcess(raw.pid)) { return }
    await unlink(join(lockPath, marker))
    await rmdir(lockPath).catch(() => undefined)
  } catch {
    // A concurrent release/reaper may have removed the marker. Unrecognized
    // state is never removed recursively or treated as an expired lease.
  }
}

/**
 * Local macOS/Linux directory-lock primitive for a future registry migration.
 * All participants must share a PID namespace and a local filesystem.
 * Markers bind to the kernel boot session and, on Linux, the PID namespace.
 * A foreign or unidentifiable environment cannot reap an owner. Shared
 * directories across hosts or PID namespaces are unsupported.
 *
 * A v1 stale breaker can rename a live v2 directory. Prove all legacy writers
 * have stopped before migration. A separate lock path avoids that rename,
 * but does not permit concurrent v1/v2 writes to the same registry. The lock
 * path and its prepared sibling must reside on the same filesystem.
 */
export async function withRegistryDirectoryLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options: DirectoryLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const retryMs = Math.max(1, options.retryMs ?? 15)
  const deadline = performance.now() + timeoutMs
  const namespace = await processNamespace()
  const token = randomUUID()
  const marker = `owner-${token}.json`
  const prepared = await mkdtemp(`${lockPath}.prepare-`)
  let acquired = false
  try {
    await writeFile(join(prepared, marker), JSON.stringify({ pid: process.pid, token, namespace }), { flag: 'wx', mode: 0o600 })
    for (;;) {
      if (performance.now() >= deadline) { throw lockTimeout(timeoutMs) }
      try {
        // A populated destination cannot be replaced by a directory rename
        // on the supported local POSIX filesystems.
        await rename(prepared, lockPath)
        acquired = true
        if (performance.now() >= deadline) { throw lockTimeout(timeoutMs) }
        break
      } catch (error) {
        if (acquired) { throw error }
        const code = errorCode(error)
        if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR', 'ENOENT'].includes(code ?? '')) { throw error }
      }
      if (await reapDeadOwner(lockPath, namespace) === 'foreign') {
        throw new ProjectRegistryError({
          code: 'KB_PROJECT_REGISTRY_LOCKED', details: { timeoutMs: String(timeoutMs) },
        }, `Registry lock belongs to another boot or PID namespace. Verified offline recovery is required: ${lockPath}.`)
      }
      const remaining = deadline - performance.now()
      if (remaining <= 0) { throw lockTimeout(timeoutMs) }
      await new Promise((resolve) => { setTimeout(resolve, Math.min(remaining, retryMs + Math.floor(Math.random() * retryMs))) })
    }
    return await fn()
  } finally {
    if (acquired) {
      // A missing marker indicates an ownership violation. Surface it instead
      // of reporting a successful release.
      await unlink(join(lockPath, marker))
      try {
        await rmdir(lockPath)
      } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(errorCode(error) ?? '')) { throw error }
      }
    } else {
      await unlink(join(prepared, marker)).catch(() => undefined)
      await rmdir(prepared).catch(() => undefined)
    }
  }
}
