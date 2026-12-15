import { fork, type ChildProcess } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'

let root: string | undefined
const children: ChildProcess[] = []

async function fixture() {
  root = await realpath(await mkdtemp(join(tmpdir(), 'kb-registry-v2-')))
  return root
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(children.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) { return }
    const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()) })
    child.kill('SIGKILL')
    await closed
  }))
  if (root) { await rm(root, { recursive: true, force: true }); root = undefined }
})

function legacyWriter(target: string, project: string) {
  const worker = fileURLToPath(new URL('./fixtures/legacy-registry-writer.mjs', import.meta.url))
  const child = fork(worker, [target, project], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  children.push(child)
  let stderr = ''
  child.stderr?.on('data', (data: Buffer) => { stderr += data.toString() })
  child.on('message', (message) => { if (typeof message === 'object' && message && 'error' in message) { stderr += String(message.error) } })
  const held = new Promise<void>((resolve, reject) => {
    child.on('message', (message) => { if (message === 'legacy-read') { resolve() } })
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`Legacy writer exited ${code}: ${stderr}`)))
  })
  void held.catch(() => {})
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Legacy writer exited ${code}: ${stderr}`)))
  })
  void exited.catch(() => {})
  return { child, held, exited }
}

it('serializes admission with lifecycle and invalidates deferred bindings on disable', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const first = await registry.add(project)
  const binding = { projectId: first.id, registrationId: first.registrationId, admissionEpoch: first.admissionEpoch }
  await expect(registry.withActiveRegistration(binding, () => 'admitted')).resolves.toBe('admitted')
  await registry.disable(first.id)
  await expect(registry.withActiveRegistration(binding, () => 'bad')).rejects.toThrow()
  await registry.enable(first.id)
  await expect(registry.withActiveRegistration(binding, () => 'bad')).rejects.toThrow()
  const enabled = await registry.getById(first.id)
  expect(enabled.registrationId).toBe(first.registrationId)
  const current = { ...binding, admissionEpoch: enabled.admissionEpoch }
  await expect(registry.withActiveRegistration(current, () => 'ok')).resolves.toBe('ok')
  await expect(registry.withActiveRegistration(current, () => Promise.resolve('ok'))).resolves.toBe('ok')
  await registry.remove(first.id)
  const second = await registry.add(project)
  expect(second.id).toBe(first.id)
  expect(second.registrationId).not.toBe(first.registrationId)
  await expect(registry.withActiveRegistration(current, () => 'bad')).rejects.toThrow()
  expect((await readdir(parent)).filter((name) => name.includes('staging'))).toEqual([])
}, 20000)

it('provisions a distinct root while a legacy writer is active', async () => {
  const { provisionProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  const target = join(parent, 'legacy')
  await mkdir(project)
  const writer = legacyWriter(target, project)
  await writer.held
  const fresh = await provisionProjectRegistryV2(parent)
  expect(fresh).not.toBe(target)
  writer.child.send('continue')
  await writer.exited
  const legacy = JSON.parse(await readFile(join(target, 'projects.json'), 'utf8')) as { schemaVersion: number; projects: unknown[] }
  expect(legacy.schemaVersion).toBe(1)
  expect(legacy.projects).toHaveLength(1)
  expect(JSON.parse(await readFile(join(fresh, 'projects.json'), 'utf8'))).toMatchObject({ schemaVersion: 2, projects: [] })
})

it('holds the same interprocess lock for admission and disable', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  const signals = join(parent, 'signals')
  await mkdir(project)
  await mkdir(signals)
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const first = await registry.add(project)
  const binding = { projectId: first.id, registrationId: first.registrationId, admissionEpoch: first.admissionEpoch }
  const worker = fileURLToPath(new URL('./fixtures/registry-v2-admission-worker.mjs', import.meta.url))
  const child = fork(worker, [target, JSON.stringify(binding), signals], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
  children.push(child)
  let stderr = ''
  child.stderr?.on('data', (data: Buffer) => { stderr += data.toString() })
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Admission worker exited ${code}: ${stderr}`)))
  })
  void exited.catch(() => {})
  const { access, writeFile } = await import('node:fs/promises')
  const deadline = Date.now() + 4000
  while (!(await access(join(signals, 'entered')).then(() => true, () => false))) {
    if (Date.now() > deadline || child.exitCode !== null) { throw new Error(`Admission did not start: ${stderr}`) }
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  let disabled = false
  const disabling = registry.disable(first.id).then(() => { disabled = true })
  await new Promise((resolve) => { setTimeout(resolve, 50) })
  expect(disabled).toBe(false)
  await writeFile(join(signals, 'release'), '')
  await exited
  await disabling
  await access(join(signals, 'committed'))
  await expect(registry.withActiveRegistration(binding, () => 'bad')).rejects.toThrow()
}, 20000)

it('rejects legacy writes after publication without changing the v2 registry', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const { createProjectRegistry } = await import('../registry.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const first = await registry.add(project)
  const before = await readFile(join(target, 'projects.json'), 'utf8')
  await expect(createProjectRegistry({ root: target }).add(project))
    .rejects.toMatchObject({ code: 'KB_PROJECT_REGISTRY_SCHEMA_UNSUPPORTED' })
  expect(await readFile(join(target, 'projects.json'), 'utf8')).toBe(before)
  await expect(registry.getById(first.id)).resolves.toMatchObject({ registrationId: first.registrationId })
}, 20000)

it('refuses to open or modify an existing v1 root without an offline cutover', async () => {
  const { openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const { createProjectRegistry } = await import('../registry.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  const target = join(parent, 'legacy')
  await mkdir(project)
  await createProjectRegistry({ root: target }).add(project)
  const before = await readFile(join(target, 'projects.json'), 'utf8')
  expect(() => openProjectRegistryV2(target)).toThrow()
  expect(await readFile(join(target, 'projects.json'), 'utf8')).toBe(before)
  expect(await readdir(target)).toEqual(['projects.json'])
})

it('invalidates bindings captured while disabled when the project is enabled', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const registry = openProjectRegistryV2(await provisionProjectRegistryV2(parent))
  const first = await registry.add(project)
  const disabled = await registry.disable(first.id)
  const binding = { projectId: first.id, registrationId: first.registrationId, admissionEpoch: disabled.admissionEpoch }
  await registry.enable(first.id)
  await expect(registry.withActiveRegistration(binding, () => 'bad')).rejects.toThrow()
})

it('snapshots the binding before waiting for the lock', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const { withRegistryDirectoryLock } = await import('../registry-directory-lock.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const first = await registry.add(project)
  let release!: () => void
  let enter!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  const held = withRegistryDirectoryLock(join(target, 'projects.json.v2.lock'), async () => {
    enter()
    await new Promise<void>((resolve) => { release = resolve })
  })
  await entered
  const binding = { projectId: first.id, registrationId: 'stale', admissionEpoch: first.admissionEpoch }
  const admission = registry.withActiveRegistration(binding, () => 'bad')
  const rejected = expect(admission).rejects.toThrow()
  binding.registrationId = first.registrationId
  release()
  await held
  await rejected
})

it('keeps the lock until an asynchronous admission callback settles', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const registry = openProjectRegistryV2(await provisionProjectRegistryV2(parent))
  const first = await registry.add(project)
  const binding = { projectId: first.id, registrationId: first.registrationId, admissionEpoch: first.admissionEpoch }
  let release!: () => void
  let enter!: () => void
  const entered = new Promise<void>((resolve) => { enter = resolve })
  let sideEffect = false
  const admission = registry.withActiveRegistration(binding, async () => {
    enter()
    await new Promise<void>((resolve) => { release = resolve })
    sideEffect = true
    throw new Error('commit failed')
  })
  const rejected = expect(admission).rejects.toThrow('commit failed')
  await entered
  let disabled = false
  const disabling = registry.disable(first.id).then(() => { disabled = true })
  await new Promise((resolve) => { setTimeout(resolve, 50) })
  expect(disabled).toBe(false)
  expect(sideEffect).toBe(false)
  release()
  await rejected
  await disabling
  expect(sideEffect).toBe(true)
})

it('rejects symlinked and hardlinked registry files on every read', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const { link, rename, symlink } = await import('node:fs/promises')
  const parent = await fixture()
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const project = join(parent, 'project')
  await mkdir(project)
  const first = await registry.add(project)
  const file = join(target, 'projects.json')
  const other = join(parent, 'other.json')
  await rename(file, other)
  await symlink(other, file)
  await expect(registry.getById(first.id)).rejects.toThrow()
  await fs.unlink(file)
  await link(other, file)
  await expect(registry.getById(first.id)).rejects.toThrow()
})

it('does not open a relative root or provision beneath an unsafe parent', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const { chmod } = await import('node:fs/promises')
  const parent = await fixture()
  expect(() => openProjectRegistryV2('relative')).toThrow()
  await chmod(parent, 0o777)
  await expect(provisionProjectRegistryV2(parent)).rejects.toThrow()
})

it('reports the recoverable root when parent directory sync fails after provisioning', async () => {
  const { provisionProjectRegistryV2, ProjectRegistryProvisioningError } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const open = fs.open.bind(fs)
  vi.spyOn(fs, 'open').mockImplementation(async (path, ...args) => {
    if (String(path) === parent) { throw new Error('directory sync failed') }
    return open(path, ...args)
  })
  const error = await provisionProjectRegistryV2(parent).catch((cause: unknown) => cause)
  expect(error).toBeInstanceOf(ProjectRegistryProvisioningError)
  const provisionError = error as InstanceType<typeof ProjectRegistryProvisioningError>
  expect(provisionError.root).toBeTruthy()
  expect(JSON.parse(await readFile(join(provisionError.root, 'projects.json'), 'utf8'))).toMatchObject({ schemaVersion: 2 })
})

it('does not replace the same destination when a legacy writer has read ENOENT', async () => {
  const { provisionProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const symlink = fs.symlink.bind(fs)
  let writer: ReturnType<typeof legacyWriter> | undefined
  let destination = ''
  vi.spyOn(fs, 'symlink').mockImplementation(async (from, to, type) => {
    destination = String(to)
    writer = legacyWriter(destination, project)
    await writer.held
    return symlink(from, to, type)
  })
  await expect(provisionProjectRegistryV2(parent)).rejects.toThrow()
  expect(writer).toBeDefined()
  writer!.child.send('continue')
  await writer!.exited
  expect(JSON.parse(await readFile(join(destination, 'projects.json'), 'utf8')))
    .toMatchObject({ schemaVersion: 1, projects: [{ path: project }] })
}, 20000)

it('does not replace the canonical data destination while a legacy writer holds it', async () => {
  const { provisionProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const rename = fs.rename.bind(fs)
  let writer: ReturnType<typeof legacyWriter> | undefined
  let destination = ''
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    destination = String(to)
    writer = legacyWriter(destination, project)
    await writer.held
    return rename(from, to)
  })
  await expect(provisionProjectRegistryV2(parent)).rejects.toThrow()
  expect(writer).toBeDefined()
  writer!.child.send('continue')
  await writer!.exited
  expect(JSON.parse(await readFile(join(destination, 'projects.json'), 'utf8')))
    .toMatchObject({ schemaVersion: 1, projects: [{ path: project }] })
}, 20000)

it('refuses to publish staging when a legacy writer has targeted it', async () => {
  const { provisionProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const project = join(parent, 'project')
  await mkdir(project)
  const open = fs.open.bind(fs)
  let writer: ReturnType<typeof legacyWriter> | undefined
  let staging = ''
  vi.spyOn(fs, 'open').mockImplementation(async (path, ...args) => {
    if (!writer && String(path).includes('.staging-') && String(path).endsWith('/projects.json')) {
      staging = String(path).slice(0, -'/projects.json'.length)
      writer = legacyWriter(staging, project)
      await writer.held
    }
    return open(path, ...args)
  })
  await expect(provisionProjectRegistryV2(parent)).rejects.toThrow()
  expect(writer).toBeDefined()
  writer!.child.send('continue')
  await writer!.exited
  expect(JSON.parse(await readFile(join(staging, 'projects.json'), 'utf8')))
    .toMatchObject({ schemaVersion: 1, projects: [{ path: project }] })
}, 20000)

it('rechecks the root before writing after an asynchronous operation', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const project = join(parent, 'project')
  await mkdir(project)
  const first = await registry.add(project)
  const binding = { projectId: first.id, registrationId: first.registrationId, admissionEpoch: first.admissionEpoch }
  const stat = fs.stat.bind(fs)
  const rename = fs.rename.bind(fs)
  const mkdirOriginal = fs.mkdir.bind(fs)
  let swapped = false
  vi.spyOn(fs, 'stat').mockImplementation(async (path, ...args) => {
    const result = await stat(path, ...args)
    if (String(path) === project && !swapped) {
      swapped = true
      await rename(target, target + '-old')
      await mkdirOriginal(target, { mode: 0o700 })
      await fs.copyFile(join(target + '-old', 'projects.json'), join(target, 'projects.json'))
    }
    return result
  })
  let committed = false
  await expect(registry.withActiveRegistration(binding, () => { committed = true })).rejects.toThrow()
  expect(swapped).toBe(true)
  expect(committed).toBe(false)
}, 20000)

it('does not publish a mutation into a substituted root', async () => {
  const { provisionProjectRegistryV2, openProjectRegistryV2 } = await import('../project-registry-v2.js')
  const parent = await fixture()
  const target = await provisionProjectRegistryV2(parent)
  const registry = openProjectRegistryV2(target)
  const project = join(parent, 'project')
  await mkdir(project)
  const first = await registry.add(project)
  const before = await readFile(join(target, 'projects.json'), 'utf8')
  const open = fs.open.bind(fs)
  const rename = fs.rename.bind(fs)
  const mkdirOriginal = fs.mkdir.bind(fs)
  let swapped = false
  vi.spyOn(fs, 'open').mockImplementation(async (path, ...args) => {
    const handle = await open(path, ...args)
    if (!swapped && String(path).endsWith('.tmp')) {
      swapped = true
      await rename(target, target + '-old')
      await mkdirOriginal(target, { mode: 0o700 })
      await fs.copyFile(join(target + '-old', 'projects.json'), join(target, 'projects.json'))
    }
    return handle
  })
  await expect(registry.disable(first.id)).rejects.toThrow()
  expect(swapped).toBe(true)
  expect(await readFile(join(target, 'projects.json'), 'utf8')).toBe(before)
}, 20000)

it('rejects a FIFO registry without blocking the opening process', async () => {
  const { provisionProjectRegistryV2 } = await import('../project-registry-v2.js')
  const { execFileSync } = await import('node:child_process')
  const { rename } = await import('node:fs/promises')
  const parent = await fixture()
  const target = await provisionProjectRegistryV2(parent)
  const file = join(target, 'projects.json')
  await rename(file, file + '.old')
  execFileSync('/usr/bin/mkfifo', [file])
  const moduleUrl = new URL('../project-registry-v2.ts', import.meta.url).href
  const script = `
    import { registerHooks } from 'node:module';
    registerHooks({ resolve(s, c, next) {
      if (s.startsWith('./') && s.endsWith('.js') && c.parentURL?.includes('/core/project-registry/src/'))
        return next(s.replace(/\\.js$/, '.ts'), c);
      return next(s, c);
    } });
    const { openProjectRegistryV2 } = await import(${JSON.stringify(moduleUrl)});
    try { openProjectRegistryV2(process.argv[1]); process.exitCode = 1 }
    catch { process.stdout.write('rejected') }
  `
  expect(execFileSync(process.execPath, ['--input-type=module', '-e', script, target], {
    timeout: 3000, encoding: 'utf8',
  })).toBe('rejected')
}, 10000)
