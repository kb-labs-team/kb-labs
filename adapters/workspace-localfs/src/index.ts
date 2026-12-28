import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { resolveRuntimeStatePath } from '@kb-labs/sdk/adapters';
import { randomUUID } from 'node:crypto';
import type {
  IWorkspaceProvider,
  MaterializeWorkspaceRequest,
  WorkspaceDescriptor,
  AttachWorkspaceRequest,
  WorkspaceAttachment,
  WorkspaceStatusResult,
  WorkspaceProviderCapabilities,
  WorkspaceStatus,
} from '@kb-labs/sdk/adapters';

export { manifest } from './manifest.js';

interface WorkspaceContext {
  cwd?: string;
}

export interface LocalFsWorkspaceAdapterConfig {
  rootDir?: string;
  registryDir?: string;
  workspace?: WorkspaceContext;
}

export type WorkspaceOwnership = 'borrowed' | 'managed';

interface WorkspaceRecord {
  workspaceId: string;
  rootPath?: string;
  ownership: WorkspaceOwnership;
  status: WorkspaceStatus;
  updatedAt: string;
}

const SAFE_WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertValidWorkspaceId(workspaceId: string): void {
  if (
    typeof workspaceId !== 'string'
    || workspaceId.length === 0
    || workspaceId === '.'
    || workspaceId === '..'
    || workspaceId.includes('..')
    || workspaceId.includes('/')
    || workspaceId.includes('\\')
    || workspaceId.includes('\0')
    || !SAFE_WORKSPACE_ID_RE.test(workspaceId)
  ) {
    throw new Error(`Invalid workspace ID: ${String(workspaceId)}`);
  }
}

function isStrictlyWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isWithinOrEqual(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isFileSourceRef(sourceRef?: string): string | undefined {
  if (!sourceRef) {
    return undefined;
  }
  if (sourceRef.startsWith('file://')) {
    return sourceRef.slice('file://'.length);
  }
  if (sourceRef.startsWith('/') || sourceRef.startsWith('./') || sourceRef.startsWith('../')) {
    return sourceRef;
  }
  return undefined;
}

async function canonicalizeExistingAncestor(candidate: string): Promise<string> {
  let current = path.resolve(candidate);
  const tail: string[] = [];
  while (true) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? path.resolve(real, ...tail.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return path.resolve(candidate);
      }
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export class LocalFsWorkspaceAdapter implements IWorkspaceProvider {
  private readonly workspaceRoot: string;
  private readonly registryDir: string;
  private readonly workspaceCwd: string;
  private readonly records = new Map<string, WorkspaceRecord>();

  constructor(private readonly config: LocalFsWorkspaceAdapterConfig = {}) {
    this.workspaceCwd = path.resolve(config.workspace?.cwd ?? process.cwd());
    // No explicit dir: per-project runtime state lives outside the repository (ADR-0044).
    this.workspaceRoot = config.rootDir === undefined
      ? resolveRuntimeStatePath(this.workspaceCwd, ['runtime', 'workspaces'])
      : path.resolve(this.workspaceCwd, config.rootDir);
    this.registryDir = config.registryDir === undefined
      ? resolveRuntimeStatePath(this.workspaceCwd, ['runtime', 'workspace-registry'])
      : path.resolve(this.workspaceCwd, config.registryDir);
  }

  async materialize(request: MaterializeWorkspaceRequest): Promise<WorkspaceDescriptor> {
    const workspaceId = request.workspaceId ?? `ws_${randomUUID()}`;
    assertValidWorkspaceId(workspaceId);
    const now = new Date().toISOString();

    const rawBorrowed = request.basePath ?? isFileSourceRef(request.sourceRef);
    let rootPath: string;
    let ownership: WorkspaceOwnership;

    if (rawBorrowed !== undefined) {
      if (typeof rawBorrowed !== 'string' || rawBorrowed.length === 0 || rawBorrowed.includes('\0')) {
        throw new Error(`Invalid workspace path: ${String(rawBorrowed)}`);
      }
      const resolved = path.resolve(this.workspaceCwd, rawBorrowed);
      if (!isWithinOrEqual(this.workspaceCwd, resolved)) {
        throw new Error(`Workspace path traversal rejected: ${rawBorrowed}`);
      }
      const canonicalCwd = await canonicalizeExistingAncestor(this.workspaceCwd);
      const canonicalCandidate = await canonicalizeExistingAncestor(resolved);
      if (!isWithinOrEqual(canonicalCwd, canonicalCandidate)) {
        throw new Error(`Workspace path escapes workspace root: ${rawBorrowed}`);
      }

      let existingRoot: string | undefined;
      try {
        const stats = await lstat(resolved);
        const realTarget = await realpath(resolved);
        if (!isWithinOrEqual(canonicalCwd, realTarget)) {
          throw new Error(`Workspace path escapes workspace root: ${rawBorrowed}`);
        }
        if (!stats.isDirectory()) {
          const resolvedStats = await lstat(realTarget);
          if (!resolvedStats.isDirectory()) {
            throw new Error(`Borrowed workspace path is not a directory: ${rawBorrowed}`);
          }
        }
        existingRoot = realTarget;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }

      if (existingRoot !== undefined) {
        rootPath = existingRoot;
      } else {
        await mkdir(resolved, { recursive: true });
        const realCreated = await realpath(resolved);
        if (!isWithinOrEqual(canonicalCwd, realCreated)) {
          throw new Error(`Workspace path escapes workspace root: ${rawBorrowed}`);
        }
        rootPath = realCreated;
      }
      ownership = 'borrowed';
    } else {
      const candidate = path.resolve(this.workspaceRoot, workspaceId);
      if (!isStrictlyWithin(this.workspaceRoot, candidate)) {
        throw new Error(`Managed workspace path escapes workspaceRoot: ${workspaceId}`);
      }
      await mkdir(candidate, { recursive: true });
      const canonicalWorkspaceRoot = await realpath(this.workspaceRoot);
      const canonicalCandidate = await realpath(candidate);
      if (!isStrictlyWithin(canonicalWorkspaceRoot, canonicalCandidate)) {
        throw new Error(`Managed workspace path escapes workspaceRoot: ${workspaceId}`);
      }
      rootPath = canonicalCandidate;
      ownership = 'managed';
    }

    const descriptor: WorkspaceDescriptor = {
      workspaceId,
      provider: 'workspace-localfs',
      status: 'ready',
      rootPath,
      createdAt: now,
      updatedAt: now,
      metadata: {
        sourceRef: request.sourceRef,
        ownership,
      },
    };

    await this.persistRecord({
      workspaceId,
      rootPath,
      ownership,
      status: descriptor.status,
      updatedAt: now,
    });

    return descriptor;
  }

  async attach(request: AttachWorkspaceRequest): Promise<WorkspaceAttachment> {
    assertValidWorkspaceId(request.workspaceId);
    const now = new Date().toISOString();
    const record = await this.getRecordOrThrow(request.workspaceId);

    record.status = 'attached';
    record.updatedAt = now;
    await this.persistRecord(record);

    return {
      workspaceId: request.workspaceId,
      environmentId: request.environmentId,
      mountPath: request.mountPath ?? '/workspace',
      attachedAt: now,
      metadata: {
        rootPath: record.rootPath,
        ownership: record.ownership,
        readOnly: request.readOnly ?? false,
      },
    };
  }

  async release(workspaceId: string): Promise<void> {
    assertValidWorkspaceId(workspaceId);
    const now = new Date().toISOString();
    const record = await this.getRecordOrThrow(workspaceId);
    record.status = 'released';
    record.updatedAt = now;
    await this.persistRecord(record);
  }

  async destroy(workspaceId: string): Promise<void> {
    assertValidWorkspaceId(workspaceId);
    const record = await this.getRecordOrThrow(workspaceId);
    if (record.ownership !== 'managed') {
      throw new Error(`Cannot delete borrowed workspace: ${workspaceId}`);
    }
    if (record.rootPath) {
      const canonicalWorkspaceRoot = await canonicalizeExistingAncestor(this.workspaceRoot);
      const canonicalTarget = await canonicalizeExistingAncestor(record.rootPath);
      if (!isStrictlyWithin(canonicalWorkspaceRoot, canonicalTarget)) {
        throw new Error(`Refusing to delete workspace outside workspaceRoot: ${workspaceId}`);
      }
      await rm(canonicalTarget, { recursive: true, force: true });
    }
    this.records.delete(workspaceId);
    const recordPath = this.resolveRecordPath(workspaceId);
    await unlink(recordPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    });
  }

  async getStatus(workspaceId: string): Promise<WorkspaceStatusResult> {
    assertValidWorkspaceId(workspaceId);
    const record = await this.getRecordOrThrow(workspaceId);
    return {
      workspaceId,
      status: record.status,
      updatedAt: record.updatedAt,
    };
  }

  getCapabilities(): WorkspaceProviderCapabilities {
    return {
      supportsAttach: true,
      supportsRelease: true,
      supportsReadOnlyMounts: true,
      custom: {
        provider: 'localfs',
      },
    };
  }

  private resolveRecordPath(workspaceId: string): string {
    assertValidWorkspaceId(workspaceId);
    const filePath = path.resolve(this.registryDir, `${workspaceId}.json`);
    if (!isStrictlyWithin(this.registryDir, filePath)) {
      throw new Error(`Registry path traversal rejected: ${workspaceId}`);
    }
    return filePath;
  }

  private async validateRecord(parsed: Partial<WorkspaceRecord>, expectedWorkspaceId: string): Promise<WorkspaceRecord> {
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`Invalid workspace record for ${expectedWorkspaceId}`);
    }
    assertValidWorkspaceId(String(parsed.workspaceId ?? ''));
    if (parsed.workspaceId !== expectedWorkspaceId) {
      throw new Error(`Workspace record ID mismatch for ${expectedWorkspaceId}`);
    }
    const ownership: WorkspaceOwnership =
      parsed.ownership === 'borrowed' || parsed.ownership === 'managed'
        ? parsed.ownership
        : parsed.rootPath && isStrictlyWithin(this.workspaceRoot, path.resolve(parsed.rootPath))
          ? 'managed'
          : 'borrowed';

    if (parsed.rootPath !== undefined) {
      const resolvedRoot = path.resolve(parsed.rootPath);
      if (ownership === 'managed') {
        const canonicalWorkspaceRoot = await canonicalizeExistingAncestor(this.workspaceRoot);
        const canonicalRoot = await canonicalizeExistingAncestor(resolvedRoot);
        if (!isStrictlyWithin(canonicalWorkspaceRoot, canonicalRoot)) {
          throw new Error(`Managed workspace record escapes workspaceRoot: ${expectedWorkspaceId}`);
        }
      } else {
        const canonicalCwd = await canonicalizeExistingAncestor(this.workspaceCwd);
        const canonicalRoot = await canonicalizeExistingAncestor(resolvedRoot);
        if (!isWithinOrEqual(canonicalCwd, canonicalRoot)) {
          throw new Error(`Borrowed workspace record escapes workspace root: ${expectedWorkspaceId}`);
        }
      }
    }

    return {
      workspaceId: parsed.workspaceId,
      rootPath: parsed.rootPath,
      ownership,
      status: parsed.status ?? 'ready',
      updatedAt: parsed.updatedAt ?? new Date().toISOString(),
    };
  }

  private async persistRecord(record: WorkspaceRecord): Promise<void> {
    assertValidWorkspaceId(record.workspaceId);
    const filePath = this.resolveRecordPath(record.workspaceId);
    await mkdir(this.registryDir, { recursive: true });
    const tempPath = path.join(this.registryDir, `.${record.workspaceId}.${randomUUID()}.tmp`);
    const payload = JSON.stringify(record, null, 2);

    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    let hasTemp = false;
    try {
      fileHandle = await open(tempPath, 'wx', 0o600);
      hasTemp = true;
      await fileHandle.writeFile(payload, 'utf8');
      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = undefined;

      await rename(tempPath, filePath);
      hasTemp = false;
      this.records.set(record.workspaceId, record);
    } finally {
      try {
        await fileHandle?.close();
      } catch {
        // Preserve primary error.
      } finally {
        if (hasTemp) {
          await unlink(tempPath).catch(() => undefined);
        }
      }
    }
  }

  private async getRecordOrThrow(workspaceId: string): Promise<WorkspaceRecord> {
    assertValidWorkspaceId(workspaceId);
    const inMemory = this.records.get(workspaceId);
    if (inMemory) {
      return inMemory;
    }

    const filePath = this.resolveRecordPath(workspaceId);
    try {
      const raw = await readFile(filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<WorkspaceRecord>;
      const validated = await this.validateRecord(parsed, workspaceId);
      this.records.set(workspaceId, validated);
      return validated;
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new Error(`Workspace not found: ${workspaceId}`);
      }
      throw error;
    }
  }
}

export function createAdapter(config?: LocalFsWorkspaceAdapterConfig): LocalFsWorkspaceAdapter {
  return new LocalFsWorkspaceAdapter(config);
}

export default createAdapter;
