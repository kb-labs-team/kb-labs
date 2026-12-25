/**
 * Deterministic workspace snapshot persistence and materialization (`P0-4`, `P1-3`).
 *
 * Security invariants:
 * - Excludes `.git`, `.kb`, and `node_modules` from revision hashes and snapshots.
 * - Rejects symlinks during collection and materialization so snapshots cannot
 *   escape the workspace or snapshot store roots.
 * - Validates snapshot keys, projectId/revision bindings, manifest integrity
 *   hashes, and every restored relative path against path traversal, absolute
 *   paths, backslashes, and null bytes before caching or writing.
 * - Writes snapshot manifests atomically with mode `0o600`.
 * - Replaces workspace contents outside ignored directories cleanly so stale
 *   files from earlier revisions cannot survive failover.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, posix, resolve, sep } from 'node:path';
import { assertSecureGatewayUrl } from './enroll.js';

const IGNORED_ENTRIES = new Set(['.git', '.kb', 'node_modules']);

export interface SnapshotFileEntry {
  readonly path: string;
  readonly contentBase64: string;
  readonly mode?: number;
}

export interface SnapshotManifest {
  readonly version: 1;
  readonly projectId: string;
  readonly revision: string;
  readonly createdAt: string;
  readonly files: SnapshotFileEntry[];
}

export interface SnapshotRemoteStore {
  upload(
    projectId: string,
    revision: string,
    manifest: SnapshotManifest,
    options?: { cleanSource?: boolean },
  ): Promise<string>;
  download(projectId: string, revision: string, snapshotKey: string): Promise<SnapshotManifest | null>;
}

export interface GatewaySnapshotRemoteStoreOptions {
  readonly gatewayUrl: string;
  readonly hostId: string;
  readonly getMachineToken: () => string;
  readonly fetchImpl?: typeof fetch;
}

export interface PersistSnapshotOptions {
  readonly remoteStore?: SnapshotRemoteStore;
  readonly cleanSource?: boolean;
}

export interface MaterializeSnapshotOptions {
  readonly expectedProjectId?: string;
  readonly expectedRevision?: string;
  readonly remoteStore?: SnapshotRemoteStore;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertSafeRelativePath(rawPath: string, label: string): string {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    throw new Error(`Invalid ${label}: must be a non-empty relative path`);
  }
  if (rawPath.includes('\0')) {
    throw new Error(`Invalid ${label}: null byte is forbidden`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`Invalid ${label}: backslashes are forbidden`);
  }
  if (isAbsolute(rawPath) || rawPath.startsWith('/')) {
    throw new Error(`Invalid ${label}: absolute paths are forbidden (${rawPath})`);
  }

  const parts = rawPath.split('/');
  if (parts.some((part) => part === '..')) {
    throw new Error(`Invalid ${label}: path traversal is forbidden (${rawPath})`);
  }

  const normalized = posix.normalize(rawPath);
  if (
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`Invalid ${label}: escapes root directory (${rawPath})`);
  }
  return normalized;
}

function assertSafeSnapshotEntryPath(rawPath: string): string {
  const normalized = assertSafeRelativePath(rawPath, 'snapshot entry path');
  const firstSegment = normalized.split('/')[0];
  if (firstSegment && IGNORED_ENTRIES.has(firstSegment)) {
    throw new Error(`Invalid snapshot entry path: "${firstSegment}" is excluded`);
  }
  return normalized;
}

function sanitizeKeySegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: must be non-empty`);
  }
  const safe = trimmed.replace(/[^A-Za-z0-9._-]/g, '_');
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`Invalid ${label}: "${value}"`);
  }
  return safe;
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  return candidatePath === rootDir || candidatePath.startsWith(rootDir + sep);
}

async function assertNoSymlinkEscape(rootReal: string, targetPath: string, label: string): Promise<void> {
  if (!isInsideRoot(rootReal, targetPath)) {
    throw new Error(`Invalid ${label}: path escapes root directory`);
  }
  const relativeParts = targetPath.slice(rootReal.length).split(sep).filter(Boolean);
  let current = rootReal;
  for (const part of relativeParts) {
    current = join(current, part);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink()) {
        throw new Error(`Invalid ${label}: symlink escape is forbidden (${part})`);
      }
      const realCurrent = await realpath(current);
      if (!isInsideRoot(rootReal, realCurrent)) {
        throw new Error(`Invalid ${label}: resolved path escapes root directory`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw err;
    }
  }
}

async function collectWorkspaceFiles(
  workspaceDir: string,
): Promise<Array<{ relPath: string; fullPath: string; mode: number }>> {
  let rootReal: string;
  try {
    rootReal = await realpath(workspaceDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return [];
    }
    throw err;
  }

  const collected: Array<{ relPath: string; fullPath: string; mode: number }> = [];

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (IGNORED_ENTRIES.has(entry.name)) {
        continue;
      }
      const fullPath = join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        continue;
      }
      if (info.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (info.isFile()) {
        collected.push({ relPath, fullPath, mode: info.mode & 0o777 });
      }
    }
  }

  await walk(rootReal, '');
  collected.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return collected;
}

async function writeFileAtomic(filePath: string, content: string | Buffer, mode: number): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(tmpPath, content, { mode });
    await chmod(tmpPath, mode);
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function computeRevisionFromFileBuffers(
  entries: Array<{ relPath: string; content: Buffer }>,
): string {
  const sorted = [...entries].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const hash = createHash('sha256');
  for (const entry of sorted) {
    hash.update(`${entry.relPath}\0${entry.content.length}\0`);
    hash.update(entry.content);
    hash.update('\0');
  }
  return `rev_${hash.digest('hex')}`;
}

function validateAndDecodeSnapshotManifest(
  rawManifest: unknown,
  keyProjectId: string,
  keyRevision: string,
  normalizedKey: string,
  expectedRevision?: string,
): {
  manifest: SnapshotManifest;
  entries: Array<{ relPath: string; content: Buffer; mode: number }>;
} {
  if (!isRecord(rawManifest) || !Array.isArray(rawManifest.files)) {
    throw new Error(`Invalid snapshot manifest at "${normalizedKey}"`);
  }
  if (rawManifest.version !== 1) {
    throw new Error(`Invalid snapshot manifest version at "${normalizedKey}": expected 1`);
  }
  if (rawManifest.projectId !== keyProjectId) {
    throw new Error(
      `Snapshot manifest projectId mismatch at "${normalizedKey}": got "${String(rawManifest.projectId)}", expected "${keyProjectId}"`,
    );
  }
  if (rawManifest.revision !== keyRevision) {
    throw new Error(
      `Snapshot manifest revision mismatch at "${normalizedKey}": got "${String(rawManifest.revision)}", expected "${keyRevision}"`,
    );
  }
  if (expectedRevision !== undefined) {
    const safeExpectedRevision = sanitizeKeySegment(expectedRevision, 'expectedRevision');
    if (rawManifest.revision !== safeExpectedRevision) {
      throw new Error(
        `Snapshot revision mismatch at "${normalizedKey}": got "${rawManifest.revision}", expected "${safeExpectedRevision}"`,
      );
    }
  }

  const seenPaths = new Set<string>();
  const decodedEntries: Array<{ relPath: string; content: Buffer; mode: number }> = [];
  const normalizedFiles: SnapshotFileEntry[] = [];

  for (const rawEntry of rawManifest.files) {
    if (!isRecord(rawEntry)) {
      throw new Error('Invalid snapshot entry: expected object');
    }
    const relPath = assertSafeSnapshotEntryPath(String(rawEntry.path ?? ''));
    if (seenPaths.has(relPath)) {
      throw new Error(`Invalid snapshot entry "${relPath}": duplicate path`);
    }
    seenPaths.add(relPath);
    if (typeof rawEntry.contentBase64 !== 'string') {
      throw new Error(`Invalid snapshot entry "${relPath}": missing contentBase64`);
    }
    const mode =
      typeof rawEntry.mode === 'number' && Number.isInteger(rawEntry.mode)
        ? rawEntry.mode & 0o777
        : 0o644;
    decodedEntries.push({
      relPath,
      content: Buffer.from(rawEntry.contentBase64, 'base64'),
      mode,
    });
    normalizedFiles.push({
      path: relPath,
      contentBase64: rawEntry.contentBase64,
      mode,
    });
  }

  const computedRevision = computeRevisionFromFileBuffers(decodedEntries);
  if (computedRevision !== rawManifest.revision) {
    throw new Error(
      `Snapshot integrity mismatch at "${normalizedKey}": computed "${computedRevision}", manifest declares "${rawManifest.revision}"`,
    );
  }

  return {
    manifest: {
      version: 1,
      projectId: keyProjectId,
      revision: keyRevision,
      createdAt:
        typeof rawManifest.createdAt === 'string' && rawManifest.createdAt.length > 0
          ? rawManifest.createdAt
          : new Date().toISOString(),
      files: normalizedFiles,
    },
    entries: decodedEntries,
  };
}

/**
 * Create a Gateway-backed remote snapshot store using HTTPS (or loopback HTTP in dev).
 */
export function createGatewaySnapshotRemoteStore(
  options: GatewaySnapshotRemoteStoreOptions,
): SnapshotRemoteStore {
  const baseUrl = assertSecureGatewayUrl(options.gatewayUrl);
  const hostId = options.hostId.trim();
  if (!hostId) {
    throw new Error('Snapshot remote store requires a non-empty hostId');
  }
  const fetchFn = options.fetchImpl ?? fetch;

  const snapshotUrl = (projectId: string, revision: string): string =>
    `${baseUrl}/hosts/${encodeURIComponent(hostId)}/snapshots/${encodeURIComponent(projectId)}/${encodeURIComponent(revision)}`;

  return {
    async upload(
      projectId: string,
      revision: string,
      manifest: SnapshotManifest,
      uploadOptions?: { cleanSource?: boolean },
    ): Promise<string> {
      const safeProjectId = sanitizeKeySegment(projectId, 'projectId');
      const safeRevision = sanitizeKeySegment(revision, 'revision');
      const token = options.getMachineToken();
      const res = await fetchFn(snapshotUrl(safeProjectId, safeRevision), {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(
          uploadOptions?.cleanSource === true ? { manifest, cleanSource: true } : { manifest },
        ),
      });
      if (!res.ok) {
        throw new Error(`Snapshot upload failed: HTTP ${res.status}`);
      }
      return `projects/${safeProjectId}/${safeRevision}.json`;
    },

    async download(
      projectId: string,
      revision: string,
      _snapshotKey: string,
    ): Promise<SnapshotManifest | null> {
      const safeProjectId = sanitizeKeySegment(projectId, 'projectId');
      const safeRevision = sanitizeKeySegment(revision, 'revision');
      const token = options.getMachineToken();
      const res = await fetchFn(snapshotUrl(safeProjectId, safeRevision), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        throw new Error(`Snapshot download failed: HTTP ${res.status}`);
      }
      const body: unknown = await res.json();
      const dataLayer =
        isRecord(body) && 'data' in body && isRecord(body.data) ? body.data : body;
      const rawManifest =
        isRecord(dataLayer) && 'manifest' in dataLayer && isRecord(dataLayer.manifest)
          ? dataLayer.manifest
          : dataLayer;
      return rawManifest as unknown as SnapshotManifest;
    },
  };
}

/**
 * Compute a deterministic SHA-256 revision hash over all non-`.git`,
 * non-`.kb`, non-`node_modules` regular files inside `workspaceDir`.
 */
export async function computeWorkspaceRevision(workspaceDir: string): Promise<string> {
  const files = await collectWorkspaceFiles(workspaceDir);
  const buffers: Array<{ relPath: string; content: Buffer }> = [];

  for (const file of files) {
    buffers.push({
      relPath: file.relPath,
      content: await readFile(file.fullPath),
    });
  }

  return computeRevisionFromFileBuffers(buffers);
}

/**
 * Persist a workspace snapshot manifest atomically with mode `0o600` under
 * `snapshotStoreDir`, optionally uploading it to `remoteStore`, and return its
 * relative `s3SnapshotKey`.
 */
export async function persistWorkspaceSnapshot(
  workspaceDir: string,
  snapshotStoreDir: string,
  projectId: string,
  revision: string,
  options?: PersistSnapshotOptions,
): Promise<string> {
  if (process.env.KB_PROJECT_EXECUTION_RESIDENCY?.trim() === 'local-only') {
    throw new Error(
      'Snapshot persistence is refused when KB_PROJECT_EXECUTION_RESIDENCY is set to "local-only"',
    );
  }
  const safeProjectId = sanitizeKeySegment(projectId, 'projectId');
  const safeRevision = sanitizeKeySegment(revision, 'revision');
  const snapshotKey = `projects/${safeProjectId}/${safeRevision}.json`;

  await mkdir(snapshotStoreDir, { recursive: true, mode: 0o700 });
  const storeReal = await realpath(snapshotStoreDir);
  const targetPath = resolve(storeReal, ...snapshotKey.split('/'));
  await assertNoSymlinkEscape(storeReal, targetPath, 'snapshotKey');

  const files = await collectWorkspaceFiles(workspaceDir);
  const fileBuffers: Array<{ relPath: string; content: Buffer; mode: number }> = [];
  const entries: SnapshotFileEntry[] = [];
  for (const file of files) {
    const content = await readFile(file.fullPath);
    fileBuffers.push({ relPath: file.relPath, content, mode: file.mode });
    entries.push({
      path: file.relPath,
      contentBase64: content.toString('base64'),
      mode: file.mode,
    });
  }

  const computedRevision = computeRevisionFromFileBuffers(fileBuffers);
  if (safeRevision !== computedRevision) {
    throw new Error(
      `Snapshot revision mismatch on persist: declared "${safeRevision}", computed "${computedRevision}"`,
    );
  }

  const manifest: SnapshotManifest = {
    version: 1,
    projectId: safeProjectId,
    revision: safeRevision,
    createdAt: new Date().toISOString(),
    files: entries,
  };

  await writeFileAtomic(targetPath, JSON.stringify(manifest), 0o600);
  if (options?.remoteStore) {
    if (options.cleanSource === true) {
      await options.remoteStore.upload(safeProjectId, safeRevision, manifest, { cleanSource: true });
    } else {
      await options.remoteStore.upload(safeProjectId, safeRevision, manifest);
    }
  }
  return snapshotKey;
}

/**
 * Materialize a stored workspace snapshot manifest into `workspaceDir`,
 * falling back to `remoteStore` on local cache miss, validating integrity
 * hashes and project/revision bindings before modifying `workspaceDir`, and
 * pruning stale files outside ignored directories for exact revision replacement.
 */
export async function materializeWorkspaceSnapshot(
  workspaceDir: string,
  snapshotStoreDir: string,
  snapshotKey: string,
  options?: MaterializeSnapshotOptions,
): Promise<void> {
  const normalizedKey = assertSafeRelativePath(snapshotKey, 'snapshotKey');
  const keyMatch = /^projects\/([^/]+)\/([^/]+)\.json$/.exec(normalizedKey);
  if (!keyMatch) {
    throw new Error(
      `Invalid snapshotKey format: expected "projects/<projectId>/<revision>.json" (${normalizedKey})`,
    );
  }
  const keyProjectId = sanitizeKeySegment(keyMatch[1]!, 'snapshotKey projectId');
  const keyRevision = sanitizeKeySegment(keyMatch[2]!, 'snapshotKey revision');
  if (options?.expectedProjectId !== undefined) {
    const expectedSafeProjectId = sanitizeKeySegment(options.expectedProjectId, 'expectedProjectId');
    if (keyProjectId !== expectedSafeProjectId) {
      throw new Error(
        `Snapshot projectId mismatch: key belongs to "${keyProjectId}", expected "${expectedSafeProjectId}"`,
      );
    }
  }
  if (options?.expectedRevision !== undefined) {
    const expectedSafeRevision = sanitizeKeySegment(options.expectedRevision, 'expectedRevision');
    if (keyRevision !== expectedSafeRevision) {
      throw new Error(
        `Snapshot revision mismatch: key is "${keyRevision}", expected "${expectedSafeRevision}"`,
      );
    }
  }

  await mkdir(snapshotStoreDir, { recursive: true, mode: 0o700 });
  const storeReal = await realpath(snapshotStoreDir);
  const snapshotPath = resolve(storeReal, ...normalizedKey.split('/'));
  await assertNoSymlinkEscape(storeReal, snapshotPath, 'snapshotKey');

  let rawManifest: unknown;
  let downloadedFromRemote = false;
  try {
    const snapshotStat = await lstat(snapshotPath);
    if (!snapshotStat.isFile()) {
      throw new Error(`Invalid snapshotKey: "${normalizedKey}" is not a regular file`);
    }
    rawManifest = JSON.parse(await readFile(snapshotPath, 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' && options?.remoteStore) {
      const downloaded = await options.remoteStore.download(keyProjectId, keyRevision, normalizedKey);
      if (!downloaded) {
        throw new Error(`Snapshot not found locally or remotely: "${normalizedKey}"`);
      }
      rawManifest = downloaded;
      downloadedFromRemote = true;
    } else {
      throw err;
    }
  }

  const { manifest, entries } = validateAndDecodeSnapshotManifest(
    rawManifest,
    keyProjectId,
    keyRevision,
    normalizedKey,
    options?.expectedRevision,
  );

  if (downloadedFromRemote) {
    await writeFileAtomic(snapshotPath, JSON.stringify(manifest), 0o600);
  }

  await mkdir(workspaceDir, { recursive: true });
  const workspaceReal = await realpath(workspaceDir);

  const validatedEntries: Array<{ relPath: string; targetPath: string; content: Buffer; mode: number }> = [];
  for (const entry of entries) {
    const targetPath = resolve(workspaceReal, ...entry.relPath.split('/'));
    await assertNoSymlinkEscape(workspaceReal, targetPath, 'snapshot entry path');
    validatedEntries.push({
      ...entry,
      targetPath,
    });
  }

  // Exact workspace replacement: prune stale entries outside IGNORED_ENTRIES.
  const expectedFiles = new Set(validatedEntries.map((entry) => entry.relPath));
  const expectedDirs = new Set<string>();
  for (const relPath of expectedFiles) {
    const parts = relPath.split('/');
    for (let i = 1; i < parts.length; i++) {
      expectedDirs.add(parts.slice(0, i).join('/'));
    }
  }

  async function pruneWorkspace(currentDir: string, relPrefix: string): Promise<void> {
    const dirEntries = await readdir(currentDir, { withFileTypes: true });
    for (const dirEntry of dirEntries) {
      if (IGNORED_ENTRIES.has(dirEntry.name)) {
        continue;
      }
      const fullPath = join(currentDir, dirEntry.name);
      const relPath = relPrefix ? `${relPrefix}/${dirEntry.name}` : dirEntry.name;
      const info = await lstat(fullPath);

      if (info.isSymbolicLink()) {
        await unlink(fullPath);
        continue;
      }
      if (info.isDirectory()) {
        if (!expectedDirs.has(relPath)) {
          await rm(fullPath, { recursive: true, force: true });
        } else {
          await pruneWorkspace(fullPath, relPath);
        }
      } else if (!expectedFiles.has(relPath)) {
        await unlink(fullPath);
      }
    }
  }

  await pruneWorkspace(workspaceReal, '');

  for (const entry of validatedEntries) {
    await assertNoSymlinkEscape(workspaceReal, entry.targetPath, 'snapshot entry path');
    await writeFileAtomic(entry.targetPath, entry.content, entry.mode);
  }

  const materializedRevision = await computeWorkspaceRevision(workspaceReal);
  if (materializedRevision !== manifest.revision) {
    throw new Error(
      `Materialized workspace revision mismatch: got "${materializedRevision}", expected "${manifest.revision}"`,
    );
  }
}
