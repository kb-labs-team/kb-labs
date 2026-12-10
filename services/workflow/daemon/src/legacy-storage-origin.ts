import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  canonicalizeProjectPath,
  deriveProjectId,
  isProjectId,
  projectStateDir,
} from '@kb-labs/core-project-registry'
import { resolveKbHome } from '@kb-labs/core-platform'
import {
  adapterPackageRoot,
  configuredAdapterForSlot,
  type PlatformRuntime,
} from '@kb-labs/core-runtime'

const FILESYSTEM_ADAPTER = '@kb-labs/adapters-fs'

export type LegacyStorageOriginRefusalReason =
  | 'missing-project-id'
  | 'invalid-project-id'
  | 'runtime-not-ready'
  | 'missing-project-root'
  | 'project-root-unresolvable'
  | 'project-root-not-canonical'
  | 'project-id-mismatch'
  | 'kb-home-unavailable'
  | 'configured-adapter-not-filesystem'
  | 'custom-storage-base-directory'
  | 'storage-adapter-not-real-filesystem'

export type LegacyStorageOriginEvidence =
  | { storageRoot: string; refusalReason?: never }
  | { storageRoot: null; refusalReason: LegacyStorageOriginRefusalReason }

/**
 * Returns the legacy storage root only when runtime evidence proves that the
 * daemon uses the built-in filesystem adapter's default project-state path.
 */
export async function trustedLegacyProjectStorageRoot(
  runtime: Pick<PlatformRuntime, 'platformConfig' | 'startupReport' | 'roots'>,
  projectId: string | undefined,
): Promise<string | null> {
  return (await inspectLegacyProjectStorageOrigin(runtime, projectId)).storageRoot
}

/** Explains a rejected legacy source using safe categorical evidence only. */
export async function inspectLegacyProjectStorageOrigin(
  runtime: Pick<PlatformRuntime, 'platformConfig' | 'startupReport' | 'roots'>,
  projectId: string | undefined,
): Promise<LegacyStorageOriginEvidence> {
  if (!projectId) {return { storageRoot: null, refusalReason: 'missing-project-id' }}
  if (!isProjectId(projectId)) {return { storageRoot: null, refusalReason: 'invalid-project-id' }}
  if (runtime.startupReport.status !== 'ready')
    {return { storageRoot: null, refusalReason: 'runtime-not-ready' }}
  const projectRoot = runtime.roots.projectRoot
  if (!projectRoot) {return { storageRoot: null, refusalReason: 'missing-project-root' }}

  let canonicalProjectRoot: string
  try {
    canonicalProjectRoot = await canonicalizeProjectPath(projectRoot)
  } catch {
    return { storageRoot: null, refusalReason: 'project-root-unresolvable' }
  }
  if (canonicalProjectRoot !== projectRoot)
    {return { storageRoot: null, refusalReason: 'project-root-not-canonical' }}
  if (deriveProjectId(canonicalProjectRoot) !== projectId)
    {return { storageRoot: null, refusalReason: 'project-id-mismatch' }}

  let platformStateRoot: string
  try {
    platformStateRoot = await realpath(resolveKbHome())
  } catch {
    return { storageRoot: null, refusalReason: 'kb-home-unavailable' }
  }
  const defaultStorageRoot = join(
    projectStateDir(platformStateRoot, projectId),
    'storage',
  )

  const selected = configuredAdapterForSlot(
    'storage',
    runtime.platformConfig.adapters ?? {},
  )
  const configuredPath =
    typeof selected?.value === 'string'
      ? selected.value
      : Array.isArray(selected?.value) && typeof selected.value[0] === 'string'
        ? selected.value[0]
        : undefined
  if (
    configuredPath &&
    adapterPackageRoot(configuredPath) !== FILESYSTEM_ADAPTER
  )
    {return { storageRoot: null, refusalReason: 'configured-adapter-not-filesystem' }}

  const storageOptions = selected
    ? runtime.platformConfig.adapterOptions?.[selected.key]
    : undefined
  if (
    storageOptions &&
    typeof storageOptions === 'object' &&
    !Array.isArray(storageOptions) &&
    Object.hasOwn(storageOptions, 'baseDir')
  ) {
    const configuredBaseDir = (storageOptions as Record<string, unknown>).baseDir
    if (
      typeof configuredBaseDir !== 'string' ||
      resolve(configuredBaseDir) !== defaultStorageRoot
    )
      {return { storageRoot: null, refusalReason: 'custom-storage-base-directory' }}
  }

  const actualStorage = runtime.startupReport.adapters.find(
    (adapter) => adapter.slot === 'storage',
  )
  if (
    actualStorage?.mode !== 'real' ||
    adapterPackageRoot(actualStorage.implementation) !== FILESYSTEM_ADAPTER
  ) {
    return { storageRoot: null, refusalReason: 'storage-adapter-not-real-filesystem' }
  }

  return { storageRoot: defaultStorageRoot }
}
