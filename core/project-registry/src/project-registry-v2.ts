import { randomUUID } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, promises as fs, readFileSync, readlinkSync, realpathSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { ProjectExecutionResidency, ProjectRecord } from '@kb-labs/core-contracts'
import { ProjectRegistryError } from './errors.js'
import { canonicalizeProjectPath, deriveProjectId } from './project-id.js'
import { parseRegistryFile } from './registry.js'
import { withRegistryDirectoryLock } from './registry-directory-lock.js'
import { isProjectExecutionResidency, PROJECT_EXECUTION_RESIDENCIES } from './residency-policy.js'

export interface ProjectRegistrationBinding {
  projectId: string
  registrationId: string
  admissionEpoch: number
}

export interface ProjectRecordV2 extends ProjectRecord {
  registrationId: string
  admissionEpoch: number
}

interface RegistryV2File {
  schemaVersion: 2
  projects: ProjectRecordV2[]
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function unknownProject(id: string): ProjectRegistryError {
  return new ProjectRegistryError({ code: 'KB_PROJECT_UNKNOWN', details: { path: id } }, `Project registration is unavailable: ${id}.`)
}

function invalidFile(file: string): ProjectRegistryError {
  return new ProjectRegistryError({ code: 'KB_PROJECT_REGISTRY_CORRUPT', details: { file, reason: 'invalid v2 registration data' } },
    `Invalid v2 project registry: ${file}.`)
}

async function syncDirectory(path: string): Promise<void> {
  const dir = await fs.open(path, 'r')
  try { await dir.sync() } finally { await dir.close() }
}

async function writeRegistry(path: string, value: RegistryV2File, verifyRoot: () => void): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    verifyRoot()
    const file = await fs.open(temp, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(value, null, 2) + '\n')
      await file.sync()
    } finally { await file.close() }
    verifyRoot()
    await fs.rename(temp, path)
    verifyRoot()
    await syncDirectory(dirname(path))
  } finally {
    try { verifyRoot(); await fs.unlink(temp) } catch { /* Do not unlink through a substituted root. */ }
  }
}

function parseV2(raw: string, path: string): RegistryV2File {
  let value: unknown
  try { value = JSON.parse(raw) } catch { throw invalidFile(path) }
  if (value && typeof value === 'object' && 'schemaVersion' in value &&
      typeof value.schemaVersion === 'number' && value.schemaVersion !== 2) {
    throw new ProjectRegistryError({
      code: 'KB_PROJECT_REGISTRY_SCHEMA_UNSUPPORTED',
      details: { file: path, found: String(value.schemaVersion), supported: '2' },
    }, `Project registry ${path} requires an explicit offline migration to v2.`)
  }
  if (!value || typeof value !== 'object' || !('schemaVersion' in value) ||
      value.schemaVersion !== 2 || !('projects' in value) || !Array.isArray(value.projects)) {
    throw invalidFile(path)
  }
  const rawProjects = value.projects
  // Reuse the v1 validator for public identity, path, names and duplicates.
  const base = parseRegistryFile(JSON.stringify({ schemaVersion: 1, projects: value.projects }), path)
  const registrations = new Set<string>()
  const projects = base.projects.map((project, index) => {
    const item: unknown = rawProjects[index]
    if (!item || typeof item !== 'object' || !('registrationId' in item) ||
        typeof item.registrationId !== 'string' || !UUID.test(item.registrationId) ||
        registrations.has(item.registrationId) || !('admissionEpoch' in item) ||
        typeof item.admissionEpoch !== 'number' || !Number.isSafeInteger(item.admissionEpoch) ||
        item.admissionEpoch < 0) { throw invalidFile(path) }
    registrations.add(item.registrationId)
    return { ...project, registrationId: item.registrationId, admissionEpoch: item.admissionEpoch }
  })
  return { schemaVersion: 2, projects }
}

export class ProjectRegistryProvisioningError extends Error {
  readonly root: string
  constructor(root: string, cause: unknown) {
    super(`Registry provisioning did not complete durably. Inspect the private root ${root} before recovery.`, { cause })
    this.root = root
    this.name = 'ProjectRegistryProvisioningError'
  }
}

function trustedDirectory(path: string, privateDirectory: boolean) {
  if (!isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) {
    throw new Error('Registry directory must be an absolute canonical path')
  }
  const stat = lstatSync(path)
  if (!stat.isDirectory() || typeof process.getuid !== 'function' || stat.uid !== process.getuid() ||
      (stat.mode & (privateDirectory ? 0o077 : 0o022)) !== 0) {
    throw new Error('Registry directory must be owned by the current user with restricted permissions')
  }
  return stat
}

/**
 * Provision within a private, exclusively created container. Populate a
 * private staging directory before publishing the canonical data directory.
 * The returned root is the canonical data directory, never the symlink.
 * Staging must remain private to this operation until publication.
 */
export async function provisionProjectRegistryV2(parent: string): Promise<string> {
  trustedDirectory(parent, false)
  const container = await fs.mkdtemp(join(parent, 'kb-registry-v2-'))
  const data = join(container, 'data')
  const staging = join(container, `.staging-${randomUUID()}`)
  const publication = join(container, 'registry')
  let published = false
  try {
    trustedDirectory(container, true)
    await fs.mkdir(staging, { mode: 0o700 })
    const file = await fs.open(join(staging, 'projects.json'), 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify({ schemaVersion: 2, projects: [] }, null, 2) + '\n')
      await file.sync()
    } finally { await file.close() }
    await syncDirectory(staging)
    const entries = await fs.readdir(staging)
    if (entries.length !== 1 || entries[0] !== 'projects.json') {
      throw new Error('Registry staging directory was accessed by another writer')
    }
    // A legacy writer holds a lock file in its destination before reading
    // ENOENT. Its nonempty directory cannot be replaced by this rename.
    await fs.rename(staging, data)
    await syncDirectory(container)
    await fs.symlink('data', publication, 'dir')
    published = true
    await syncDirectory(container)
    await syncDirectory(parent)
    return data
  } catch (error) {
    // Preserve the container, including any conflicting legacy destination.
    // The publication may exist even when a subsequent sync failed.
    throw new ProjectRegistryProvisioningError(published ? data : container, error)
  }
}

/**
 * Explicit v2-only registry. Existing v1 roots are never migrated or opened.
 * Every mutation and admission callback shares the same lock. The callback
 * must await all work that belongs to admission before it settles. The
 * canonical private parent and its ancestors must remain trusted and
 * unchanged by external processes. Path revalidation cannot replace that
 * filesystem trust boundary.
 */
export function openProjectRegistryV2(root: string) {
  trustedDirectory(dirname(root), false)
  const originalRoot = trustedDirectory(root, true)
  const verifyPublication = () => {
    if (basename(root) !== 'data' || readlinkSync(join(dirname(root), 'registry')) !== 'data') {
      throw new Error('Registry root has not been published')
    }
  }
  verifyPublication()
  const file = join(root, 'projects.json')
  // The legacy v1 breaker can rename its own lock path after a stale read.
  // Never let it see or rename the v2 directory lock.
  const lock = `${file}.v2.lock`
  const verifyRoot = () => {
    trustedDirectory(dirname(root), false)
    verifyPublication()
    const current = trustedDirectory(root, true)
    if (current.dev !== originalRoot.dev || current.ino !== originalRoot.ino) {
      throw new Error('Registry root changed after opening')
    }
  }
  const read = async () => {
    verifyRoot()
    // O_NOFOLLOW and fstat prevent aliases of the registry file from becoming
    // independent lock domains. Check the opened inode, not only the path.
    const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(descriptor)
      if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
        throw new Error('Registry file must be a private, unlinked-to regular file')
      }
      const raw = readFileSync(descriptor, 'utf8')
      verifyRoot()
      if (fstatSync(descriptor).nlink !== 1) { throw new Error('Registry file has multiple links') }
      return parseV2(raw, file)
    } finally { closeSync(descriptor) }
  }
  // Refuse v1 before creating any lock or temporary file in that root.
  verifyRoot()
  const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(descriptor)
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error('Registry file must be a private, unlinked-to regular file')
    }
    parseV2(readFileSync(descriptor, 'utf8'), file)
  } finally { closeSync(descriptor) }
  const mutate = <T>(change: (data: RegistryV2File) => T): Promise<T> => {
    verifyRoot()
    return withRegistryDirectoryLock(lock, async () => {
      const data = await read()
      const result = change(data)
      await writeRegistry(file, data, verifyRoot)
      return result
    })
  }
  const find = (data: RegistryV2File, id: string): ProjectRecordV2 => {
    const project = data.projects.find((item) => item.id === id)
    if (!project) { throw unknownProject(id) }
    return project
  }
  return {
    async getById(id: string): Promise<ProjectRecordV2> {
      return find(await read(), id)
    },
    async add(input: string): Promise<ProjectRecordV2> {
      const path = await canonicalizeProjectPath(input)
      const id = deriveProjectId(path)
      return mutate((data) => {
        const existing = data.projects.find((project) => project.id === id)
        if (existing) {
          if (existing.path !== path) {
            throw new ProjectRegistryError({ code: 'KB_PROJECT_ALREADY_REGISTERED', details: { path } },
              `Project ID ${id} is already registered for another path.`)
          }
          return existing
        }
        const base = basename(path).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 60) || 'project'
        let name = base
        for (let n = 2; data.projects.some((project) => project.name === name); n++) { name = `${base}-${n}` }
        if (!NAME.test(name)) { throw new Error('Invalid project name') }
        const project: ProjectRecordV2 = {
          id, path, name, status: 'active', addedAt: new Date().toISOString(), lastUsedAt: null,
          registrationId: randomUUID(), admissionEpoch: 0,
        }
        data.projects.push(project)
        return project
      })
    },
    async remove(id: string): Promise<ProjectRecordV2> {
      return mutate((data) => {
        const project = find(data, id)
        data.projects = data.projects.filter((item) => item.id !== id)
        return project
      })
    },
    async disable(id: string): Promise<ProjectRecordV2> {
      return mutate((data) => {
        const project = find(data, id)
        if (project.status !== 'disabled') {
          if (project.admissionEpoch === Number.MAX_SAFE_INTEGER) { throw new Error('Admission epoch exhausted') }
          project.status = 'disabled'
          project.admissionEpoch++
        }
        return project
      })
    },
    async enable(id: string): Promise<ProjectRecordV2> {
      return mutate((data) => {
        const project = find(data, id)
        if (project.status !== 'active') {
          if (project.admissionEpoch === Number.MAX_SAFE_INTEGER) { throw new Error('Admission epoch exhausted') }
          project.status = 'active'
          project.admissionEpoch++
        }
        return project
      })
    },
    async setExecutionResidency(id: string, residency: ProjectExecutionResidency | null): Promise<ProjectRecordV2> {
      if (residency !== null && !isProjectExecutionResidency(residency)) {
        throw new ProjectRegistryError(
          { code: 'KB_RUNTIME_INPUT_INVALID', details: { field: 'executionResidency' } },
          `Invalid executionResidency: expected one of ${PROJECT_EXECUTION_RESIDENCIES.join(', ')}.`,
        )
      }
      return mutate((data) => {
        const project = find(data, id)
        if (residency === null) {
          delete project.executionResidency
        } else {
          project.executionResidency = residency
        }
        return { ...project }
      })
    },
    async withActiveRegistration<T>(
      binding: ProjectRegistrationBinding,
      commit: (identity: Readonly<ProjectRegistrationBinding>) => T | Promise<T>,
    ): Promise<T> {
      // Snapshot before the first await. The caller cannot redirect a pending
      // request by mutating its binding while it waits for the lock.
      const identity = Object.freeze({
        projectId: binding.projectId,
        registrationId: binding.registrationId,
        admissionEpoch: binding.admissionEpoch,
      })
      verifyRoot()
      return withRegistryDirectoryLock(lock, async () => {
        const project = find(await read(), identity.projectId)
        if (project.status !== 'active' || project.registrationId !== identity.registrationId ||
            project.admissionEpoch !== identity.admissionEpoch) { throw unknownProject(identity.projectId) }
        let canonical: string
        try { canonical = await canonicalizeProjectPath(project.path) } catch { throw unknownProject(identity.projectId) }
        if (canonical !== project.path) { throw unknownProject(identity.projectId) }
        verifyRoot()
        // Keep the lock until the entire callback settles, including errors.
        const result = await commit(identity)
        verifyRoot()
        return result
      })
    },
  }
}
