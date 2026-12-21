import { createWriteStream, createReadStream } from 'node:fs'
import { lstat, mkdir, readdir, readFile, realpath, rename, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { isAbsolute, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { dirname, resolve, join, relative, basename } from 'pathe'
import type {
  ArtifactClient,
  ArtifactInput,
  ArtifactOutput,
  ArtifactReference,
} from './types'

function ensureWithinRoot(root: string, targetPath: string): string {
  const normalizedRoot = resolve(root)
  const target = resolve(normalizedRoot, targetPath)
  const relativeTarget = relative(normalizedRoot, target)
  if (relativeTarget === '..' || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)) {
    throw new Error(`Artifact path escapes root: ${targetPath}`)
  }
  return target
}

async function ensureSafeArtifactParent(root: string, target: string, trustedRoot = root): Promise<string> {
  const normalizedTrustedRoot = resolve(trustedRoot)
  const trustedInfo = await lstat(normalizedTrustedRoot)
  if (trustedInfo.isSymbolicLink() || !trustedInfo.isDirectory()) {
    throw new Error('Artifact trusted root must be a real directory')
  }
  const canonicalRoot = await realpath(normalizedTrustedRoot)
  const normalizedRoot = resolve(root)
  const rootFromTrusted = relative(normalizedTrustedRoot, normalizedRoot)
  if (rootFromTrusted === '..' || rootFromTrusted.startsWith(`..${sep}`) || isAbsolute(rootFromTrusted)) {
    throw new Error('Artifact root escapes trusted root')
  }
  const parent = dirname(target)
  const relativeParent = relative(normalizedTrustedRoot, parent)
  if (relativeParent === '..' || relativeParent.startsWith(`..${sep}`) || isAbsolute(relativeParent)) {
    throw new Error('Artifact parent escapes root')
  }

  let current = normalizedTrustedRoot
  for (const segment of relativeParent.split(sep).filter(Boolean)) {
    current = join(current, segment)
    try {
      await mkdir(current, { mode: 0o700 })
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST')) {
        throw error
      }
    }
    const info = await lstat(current)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('Artifact path contains a symbolic link or non-directory')
    }
    const canonicalCurrent = await realpath(current)
    const fromRoot = relative(canonicalRoot, canonicalCurrent)
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error('Artifact path resolves outside root')
    }
  }
  return parent
}

async function resolveCanonicalTrustedRoot(trustedRoot: string): Promise<{ normalized: string; canonical: string }> {
  const normalized = resolve(trustedRoot)
  const trustedInfo = await lstat(normalized)
  if (trustedInfo.isSymbolicLink() || !trustedInfo.isDirectory()) {
    throw new Error('Artifact trusted root must be a real directory')
  }
  const canonical = await realpath(normalized)
  return { normalized, canonical }
}

async function resolveSafeExistingArtifact(
  root: string,
  targetPath: string,
  trustedRoot = root,
): Promise<string> {
  const { normalized: normalizedTrustedRoot, canonical: canonicalTrustedRoot } =
    await resolveCanonicalTrustedRoot(trustedRoot)
  const normalizedRoot = resolve(root)
  const rootFromTrusted = relative(normalizedTrustedRoot, normalizedRoot)
  if (rootFromTrusted === '..' || rootFromTrusted.startsWith(`..${sep}`) || isAbsolute(rootFromTrusted)) {
    throw new Error('Artifact root escapes trusted root')
  }
  const target = ensureWithinRoot(normalizedRoot, targetPath)
  const relativeTarget = relative(normalizedTrustedRoot, target)
  if (relativeTarget === '..' || relativeTarget.startsWith(`..${sep}`) || isAbsolute(relativeTarget)) {
    throw new Error('Artifact path escapes root')
  }
  const segments = relativeTarget.split(sep).filter(Boolean)
  if (segments.length === 0) {
    throw new Error('Artifact target must be a regular file')
  }
  let current = normalizedTrustedRoot
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!)
    const info = await lstat(current)
    const isFinal = i === segments.length - 1
    if (info.isSymbolicLink()) {
      throw new Error(isFinal ? 'Artifact target must be a regular file' : 'Artifact path contains a symbolic link or non-directory')
    }
    if (isFinal) {
      if (!info.isFile()) {
        throw new Error('Artifact target must be a regular file')
      }
    } else if (!info.isDirectory()) {
      throw new Error('Artifact path contains a symbolic link or non-directory')
    }
    const canonicalCurrent = await realpath(current)
    const fromRoot = relative(canonicalTrustedRoot, canonicalCurrent)
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error('Artifact path resolves outside root')
    }
  }
  return target
}

async function walk(
  root: string,
  prefix?: string,
  trustedRoot = root,
): Promise<ArtifactReference[]> {
  const { normalized: normalizedTrustedRoot, canonical: canonicalTrustedRoot } =
    await resolveCanonicalTrustedRoot(trustedRoot)
  const normalizedRoot = resolve(root)
  const rootFromTrusted = relative(normalizedTrustedRoot, normalizedRoot)
  if (rootFromTrusted === '..' || rootFromTrusted.startsWith(`..${sep}`) || isAbsolute(rootFromTrusted)) {
    throw new Error('Artifact root escapes trusted root')
  }
  const base = prefix ? ensureWithinRoot(normalizedRoot, prefix) : normalizedRoot
  const relativeBase = relative(normalizedTrustedRoot, base)
  if (relativeBase === '..' || relativeBase.startsWith(`..${sep}`) || isAbsolute(relativeBase)) {
    throw new Error('Artifact path escapes root')
  }
  let current = normalizedTrustedRoot
  for (const segment of relativeBase.split(sep).filter(Boolean)) {
    current = join(current, segment)
    const info = await lstat(current)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error('Artifact path contains a symbolic link or non-directory')
    }
    const canonicalCurrent = await realpath(current)
    const fromRoot = relative(canonicalTrustedRoot, canonicalCurrent)
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      throw new Error('Artifact path resolves outside root')
    }
  }

  const entries = await readdir(base, { withFileTypes: true })

  // Process all entries in parallel
  const entryPromises = entries.map(async (entry) => {
    if (entry.isSymbolicLink()) {
      return []
    }
    const absolute = join(base, entry.name)
    const rel = relative(normalizedRoot, absolute)
    const entryInfo = await lstat(absolute)
    if (entryInfo.isSymbolicLink()) {
      return []
    }
    const canonicalEntry = await realpath(absolute)
    const fromRoot = relative(canonicalTrustedRoot, canonicalEntry)
    if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
      return []
    }

    if (entryInfo.isDirectory()) {
      return walk(normalizedRoot, rel, normalizedTrustedRoot)
    } else if (entryInfo.isFile()) {
      return [{
        path: rel,
        size: entryInfo.size,
        modifiedAt: entryInfo.mtime,
      }]
    }
    return []
  })

  const nestedResults = await Promise.all(entryPromises)
  return nestedResults.flat()
}

export interface FileSystemArtifactClientOptions {
  root: string
  trustedRoot?: string
  defaultContentType?: string
}

export class FileSystemArtifactClient implements ArtifactClient {
  constructor(private readonly options: FileSystemArtifactClientOptions) {}

  basePath(): string {
    return this.options.root
  }

  async produce(path: string, input: ArtifactInput): Promise<void> {
    await this.produceAtomic(path, input)
  }

  async produceAtomic(path: string, input: ArtifactInput): Promise<void> {
    const target = ensureWithinRoot(this.options.root, path)
    const parent = dirname(target)
    await ensureSafeArtifactParent(this.options.root, target, this.options.trustedRoot)
    try {
      const existing = await lstat(target)
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error('Artifact target must be a regular file')
      }
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
        throw error
      }
    }
    const temporary = join(parent, `.${basename(target)}.${randomUUID()}.tmp`)
    try {
      const destination = createWriteStream(temporary, { flags: 'wx', mode: 0o600 })
      if (typeof input === 'string' || input instanceof Buffer || input instanceof Uint8Array) {
        await pipeline(Readable.from([input]), destination)
      } else if (input && typeof input.pipe === 'function') {
        await pipeline(input, destination)
      } else {
        throw new Error('Unsupported artifact input type')
      }
      await ensureSafeArtifactParent(this.options.root, target, this.options.trustedRoot)
      try {
        const existing = await lstat(target)
        if (existing.isSymbolicLink() || !existing.isFile()) {
          throw new Error('Artifact target must be a regular file')
        }
      } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
          throw error
        }
      }
      await rename(temporary, target)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }

  async consume(path: string): Promise<ArtifactOutput> {
    const target = await resolveSafeExistingArtifact(this.options.root, path, this.options.trustedRoot)
    return readFile(target)
  }

  async stream(path: string): Promise<NodeJS.ReadableStream> {
    const target = await resolveSafeExistingArtifact(this.options.root, path, this.options.trustedRoot)
    return createReadStream(target)
  }

  async list(prefix?: string): Promise<ArtifactReference[]> {
    return walk(this.options.root, prefix, this.options.trustedRoot)
  }
}

export function createFileSystemArtifactClient(
  root: string,
  options?: { trustedRoot?: string },
): FileSystemArtifactClient {
  return new FileSystemArtifactClient({ root, ...options })
}


