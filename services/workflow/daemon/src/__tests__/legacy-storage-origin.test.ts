import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deriveProjectId } from '@kb-labs/core-project-registry'
import type { PlatformRuntime } from '@kb-labs/core-runtime'
import {
  inspectLegacyProjectStorageOrigin,
  trustedLegacyProjectStorageRoot,
} from '../legacy-storage-origin.js'

type RuntimeEvidence = Pick<
  PlatformRuntime,
  'platformConfig' | 'startupReport' | 'roots'
>

let root: string
let kbHome: string
let priorKbHome: string | undefined

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'kb-legacy-origin-')))
  kbHome = join(root, 'kb-home')
  await mkdir(kbHome)
  priorKbHome = process.env.KB_HOME
  process.env.KB_HOME = kbHome
})

afterEach(async () => {
  if (priorKbHome === undefined) {delete process.env.KB_HOME}
  else {process.env.KB_HOME = priorKbHome}
  await rm(root, { recursive: true, force: true })
})

function runtimeEvidence(
  projectRoot: string,
  options: {
    status?: 'ready' | 'degraded'
    adapters?: PlatformRuntime['platformConfig']['adapters']
    adapterOptions?: PlatformRuntime['platformConfig']['adapterOptions']
    storageImplementation?: string
  } = {},
): RuntimeEvidence {
  return {
    roots: { platformRoot: root, projectRoot, sameLocation: true },
    platformConfig: {
      adapters: options.adapters,
      adapterOptions: options.adapterOptions,
    },
    startupReport: {
      applicationId: 'workflow',
      kind: 'service',
      status: options.status ?? 'ready',
      durationMs: 1,
      configFound: true,
      sources: {
        roots: {
          platform: 'explicit',
          project: 'registry',
          projectStartDir: projectRoot,
        },
      },
      adapters: [{
        slot: 'storage',
        mode: 'real',
        implementation: options.storageImplementation ?? '@kb-labs/adapters-fs',
        recordedAt: new Date(0).toISOString(),
      }],
    },
  }
}

describe('trusted legacy project storage origin', () => {
  it('accepts the canonical project and default real filesystem storage path', async () => {
    await mkdir(join(root, 'project'))
    const projectRoot = await realpath(join(root, 'project'))
    const projectId = deriveProjectId(projectRoot)
    const defaultStorageRoot = join(kbHome, 'state', projectId, 'storage')

    await expect(
      trustedLegacyProjectStorageRoot(runtimeEvidence(projectRoot), projectId),
    ).resolves.toBe(defaultStorageRoot)
    await expect(
      trustedLegacyProjectStorageRoot(
        runtimeEvidence(projectRoot, {
          adapterOptions: { storage: { baseDir: defaultStorageRoot } },
        }),
        projectId,
      ),
    ).resolves.toBe(defaultStorageRoot)
  })

  it('rejects a project ID that does not match the canonical root', async () => {
    await mkdir(join(root, 'project'))
    await mkdir(join(root, 'other-project'))
    const projectRoot = await realpath(join(root, 'project'))
    const otherProjectRoot = await realpath(join(root, 'other-project'))

    await expect(
      trustedLegacyProjectStorageRoot(
        runtimeEvidence(projectRoot),
        deriveProjectId(otherProjectRoot),
      ),
    ).resolves.toBeNull()
  })

  it('rejects non-filesystem configured or observed storage adapters', async () => {
    await mkdir(join(root, 'project'))
    const projectRoot = await realpath(join(root, 'project'))
    const projectId = deriveProjectId(projectRoot)

    await expect(
      trustedLegacyProjectStorageRoot(
        runtimeEvidence(projectRoot, {
          adapters: { storage: '@kb-labs/adapters-s3' },
        }),
        projectId,
      ),
    ).resolves.toBeNull()
    await expect(
      trustedLegacyProjectStorageRoot(
        runtimeEvidence(projectRoot, {
          storageImplementation: '@kb-labs/adapters-s3',
        }),
        projectId,
      ),
    ).resolves.toBeNull()
  })

  it('rejects a custom filesystem base directory', async () => {
    await mkdir(join(root, 'project'))
    const projectRoot = await realpath(join(root, 'project'))
    const projectId = deriveProjectId(projectRoot)

    await expect(
      trustedLegacyProjectStorageRoot(
        runtimeEvidence(projectRoot, {
          adapterOptions: { storage: { baseDir: join(root, 'shared') } },
        }),
        projectId,
      ),
    ).resolves.toBeNull()
  })

  it('rejects a non-canonical project root and a runtime that is not ready', async () => {
    await mkdir(join(root, 'project'))
    const projectRoot = await realpath(join(root, 'project'))
    const projectId = deriveProjectId(projectRoot)
    const nonCanonicalRoot = `${projectRoot}${sep}..${sep}project`

    await expect(
      trustedLegacyProjectStorageRoot(runtimeEvidence(nonCanonicalRoot), projectId),
    ).resolves.toBeNull()
    await expect(
      inspectLegacyProjectStorageOrigin(runtimeEvidence(nonCanonicalRoot), projectId),
    ).resolves.toEqual({
      storageRoot: null,
      refusalReason: 'project-root-not-canonical',
    })
    await expect(
      trustedLegacyProjectStorageRoot(
        runtimeEvidence(projectRoot, { status: 'degraded' }),
        projectId,
      ),
    ).resolves.toBeNull()
  })
})
