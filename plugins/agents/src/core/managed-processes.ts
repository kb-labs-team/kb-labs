/**
 * Managed background process store with sleep-prevention leases.
 *
 * Persists process records to an optional `IDocumentDatabase` collection
 * (`agent_managed_processes`) for cross-node visibility, falling back to
 * atomic JSON files under `.kb/agents/managed-processes/` when no database
 * is configured.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { BaseDocument, IDocumentDatabase, PluginContextV3 } from '@kb-labs/sdk';

export const MANAGED_PROCESSES_COLLECTION = 'agent_managed_processes';
const DEFAULT_LEASE_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_PROJECT_KEY = '_default';

export type ManagedProcessStatus = 'running' | 'exited' | 'failed' | 'expired';

export interface ManagedProcessRecord {
  processId: string;
  sessionId: string;
  command: string;
  status: ManagedProcessStatus;
  startedAt: string;
  leaseExpiresAt: string;
  exitCode?: number;
  projectId?: string;
}

export interface ManagedProcessSummary {
  total: number;
  running: number;
  exited: number;
  failed: number;
  expired: number;
  hasActiveSleepLease: boolean;
  nextLeaseExpiresAt: string | null;
  processes: ManagedProcessRecord[];
}

export interface StartManagedProcessInput {
  processId?: string;
  sessionId: string;
  command: string;
  leaseDurationMs?: number;
  startedAt?: string | Date;
  leaseExpiresAt?: string | Date;
}

export interface ManagedProcessStoreOptions {
  documentDatabase?: IDocumentDatabase;
  tenantId?: string;
  projectId?: string;
  defaultLeaseDurationMs?: number;
}

/**
 * Create a ManagedProcessStore scoped to the active request context's tenant, project, and DB.
 */
export function createProjectManagedProcessStore(
  ctx: PluginContextV3,
  cwdOverride?: string,
): ManagedProcessStore {
  return new ManagedProcessStore(cwdOverride ?? ctx.cwd, {
    documentDatabase: ctx.platform?.documentDatabase,
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
  });
}

/**
 * Run an operation under a managed process sleep-prevention lease, releasing
 * the lease with the observed exit code when the execution finishes or throws.
 */
export async function trackManagedProcessExecution<T>(
  store: ManagedProcessStore,
  input: StartManagedProcessInput,
  execute: () => Promise<{ exitCode?: number; value: T }>,
): Promise<T> {
  const record = await store.startProcess(input);
  let exitCode: number | undefined = 1;
  try {
    const result = await execute();
    exitCode = result.exitCode;
    return result.value;
  } catch (error) {
    if (error && typeof error === 'object') {
      const candidate = error as { exitCode?: unknown; status?: unknown };
      if (typeof candidate.exitCode === 'number') {
        exitCode = candidate.exitCode;
      } else if (typeof candidate.status === 'number') {
        exitCode = candidate.status;
      } else {
        exitCode = 1;
      }
    } else {
      exitCode = 1;
    }
    throw error;
  } finally {
    await store.markExited(record.processId, exitCode);
  }
}

interface ManagedProcessDocument extends BaseDocument, ManagedProcessRecord {
  tenantKey: string;
  projectId: string;
}

const ensuredDbs = new WeakSet<IDocumentDatabase>();

function toIsoTimestamp(value: string | Date | number): string {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) {
      throw new Error(`Invalid timestamp: ${value}`);
    }
    return new Date(parsed).toISOString();
  }
  const ms = value instanceof Date ? value.getTime() : value;
  if (!Number.isFinite(ms)) {
    throw new Error('Invalid timestamp');
  }
  return new Date(ms).toISOString();
}

function toEpochMs(value?: number | Date | string): number {
  if (value === undefined) {
    return Date.now();
  }
  if (typeof value === 'number') {
    return value;
  }
  if (value instanceof Date) {
    return value.getTime();
  }
  return Date.parse(value);
}

function normalizeRecord(doc: ManagedProcessRecord, nowMs: number): ManagedProcessRecord {
  const record: ManagedProcessRecord = {
    processId: doc.processId,
    sessionId: doc.sessionId,
    command: doc.command,
    status: doc.status,
    startedAt: doc.startedAt,
    leaseExpiresAt: doc.leaseExpiresAt,
    ...(doc.exitCode !== undefined ? { exitCode: doc.exitCode } : {}),
  };

  if (record.status === 'running' && Date.parse(record.leaseExpiresAt) <= nowMs) {
    record.status = 'expired';
  }

  return record;
}

function validateSafeId(value: string, label: string): void {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 200
    || value === '.'
    || value === '..'
    || /[/\\\0]/.test(value)
    || !/^[a-zA-Z0-9._-]+$/.test(value)
  ) {
    throw new Error(`Invalid ${label}`);
  }
}

export class ManagedProcessStore {
  private readonly workingDir: string;
  private readonly tenantKey: string;
  private readonly projectKey: string;
  private readonly projectId?: string;
  private readonly defaultLeaseDurationMs: number;
  private documentDatabase?: IDocumentDatabase;

  constructor(workingDir: string, options?: ManagedProcessStoreOptions) {
    this.workingDir = workingDir;
    this.tenantKey = options?.tenantId ?? 'local';
    this.projectId = options?.projectId;
    this.projectKey = options?.projectId ?? DEFAULT_PROJECT_KEY;
    this.defaultLeaseDurationMs = options?.defaultLeaseDurationMs ?? DEFAULT_LEASE_DURATION_MS;
    this.documentDatabase = options?.documentDatabase;
  }

  setDocumentDatabase(db: IDocumentDatabase | undefined): void {
    this.documentDatabase = db;
  }

  async startProcess(input: StartManagedProcessInput): Promise<ManagedProcessRecord> {
    const processId = input.processId ?? `proc-${Date.now()}-${randomBytes(6).toString('hex')}`;
    validateSafeId(processId, 'process ID');

    const startedAtIso = input.startedAt ? toIsoTimestamp(input.startedAt) : new Date().toISOString();
    const leaseDurationMs = input.leaseDurationMs ?? this.defaultLeaseDurationMs;
    const leaseExpiresAtIso = input.leaseExpiresAt
      ? toIsoTimestamp(input.leaseExpiresAt)
      : new Date(Date.parse(startedAtIso) + leaseDurationMs).toISOString();

    const record: ManagedProcessRecord = {
      processId,
      sessionId: input.sessionId,
      command: input.command,
      status: 'running',
      startedAt: startedAtIso,
      leaseExpiresAt: leaseExpiresAtIso,
      ...(this.projectId ? { projectId: this.projectId } : {}),
    };

    const db = await this.getEnsuredDb();
    if (db) {
      await db.updateOne<ManagedProcessDocument>(
        MANAGED_PROCESSES_COLLECTION,
        { tenantKey: this.tenantKey, projectId: this.projectKey, processId },
        {
          $set: {
            ...record,
            tenantKey: this.tenantKey,
            projectId: this.projectKey,
          },
        },
        { upsert: true },
      );
      return record;
    }

    await this.writeLocalRecord(record);
    return record;
  }

  async markExited(processId: string, exitCode?: number): Promise<ManagedProcessRecord | null> {
    validateSafeId(processId, 'process ID');
    const status: ManagedProcessStatus = exitCode === undefined || exitCode === 0 ? 'exited' : 'failed';

    const db = await this.getEnsuredDb();
    if (db) {
      const updated = await db.updateOne<ManagedProcessDocument>(
        MANAGED_PROCESSES_COLLECTION,
        { tenantKey: this.tenantKey, projectId: this.projectKey, processId },
        {
          $set: {
            status,
            ...(exitCode !== undefined ? { exitCode } : {}),
          },
        },
      );
      if (!updated) {
        return null;
      }
      return {
        processId: updated.processId,
        sessionId: updated.sessionId,
        command: updated.command,
        status: updated.status,
        startedAt: updated.startedAt,
        leaseExpiresAt: updated.leaseExpiresAt,
        ...(updated.exitCode !== undefined ? { exitCode: updated.exitCode } : {}),
      };
    }

    const existing = await this.readLocalRecord(processId);
    if (!existing) {
      return null;
    }
    const updated: ManagedProcessRecord = {
      ...existing,
      status,
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
    await this.writeLocalRecord(updated);
    return updated;
  }

  async listProcesses(sessionId?: string, now?: number | Date | string): Promise<ManagedProcessRecord[]> {
    const nowMs = toEpochMs(now);
    const raw = await this.readAllRecords(sessionId);
    return raw
      .map((record) => normalizeRecord(record, nowMs))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  async hasActiveSleepLease(now?: number | Date | string): Promise<boolean> {
    const nowMs = toEpochMs(now);
    const processes = await this.listProcesses(undefined, nowMs);
    return processes.some(
      (record) => record.status === 'running' && Date.parse(record.leaseExpiresAt) > nowMs,
    );
  }

  async getProcessSummary(sessionId?: string, now?: number | Date | string): Promise<ManagedProcessSummary> {
    const nowMs = toEpochMs(now);
    const processes = await this.listProcesses(sessionId, nowMs);

    let running = 0;
    let exited = 0;
    let failed = 0;
    let expired = 0;
    let nextLeaseMs: number | null = null;

    for (const proc of processes) {
      switch (proc.status) {
        case 'running': {
          running += 1;
          const leaseMs = Date.parse(proc.leaseExpiresAt);
          if (leaseMs > nowMs && (nextLeaseMs === null || leaseMs < nextLeaseMs)) {
            nextLeaseMs = leaseMs;
          }
          break;
        }
        case 'exited':
          exited += 1;
          break;
        case 'failed':
          failed += 1;
          break;
        case 'expired':
          expired += 1;
          break;
      }
    }

    return {
      total: processes.length,
      running,
      exited,
      failed,
      expired,
      hasActiveSleepLease: running > 0 && nextLeaseMs !== null,
      nextLeaseExpiresAt: nextLeaseMs !== null ? new Date(nextLeaseMs).toISOString() : null,
      processes,
    };
  }

  private async getEnsuredDb(): Promise<IDocumentDatabase | undefined> {
    const db = this.documentDatabase;
    if (!db) {
      return undefined;
    }
    if (!ensuredDbs.has(db)) {
      await db.ensureCollection(MANAGED_PROCESSES_COLLECTION, {
        indexes: [
          { path: 'tenantKey' },
          { path: 'projectId' },
          { path: 'processId' },
          { path: 'sessionId' },
        ],
      });
      ensuredDbs.add(db);
    }
    return db;
  }

  private getStorageDir(): string {
    return path.resolve(this.workingDir, '.kb', 'agents', 'managed-processes');
  }

  private getRecordPath(processId: string): string {
    validateSafeId(processId, 'process ID');
    const dir = this.getStorageDir();
    const resolved = path.resolve(dir, `${processId}.json`);
    const rel = path.relative(dir, resolved);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new Error('Invalid process ID');
    }
    return resolved;
  }

  private async writeLocalRecord(record: ManagedProcessRecord): Promise<void> {
    const dir = this.getStorageDir();
    await fs.mkdir(dir, { recursive: true });
    const target = this.getRecordPath(record.processId);
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, JSON.stringify(record, null, 2), { mode: 0o600 });
      await fs.rename(temporary, target);
    } catch (error) {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private async readLocalRecord(processId: string): Promise<ManagedProcessRecord | null> {
    try {
      const content = await fs.readFile(this.getRecordPath(processId), 'utf-8');
      return JSON.parse(content) as ManagedProcessRecord;
    } catch {
      return null;
    }
  }

  private async readAllRecords(sessionId?: string): Promise<ManagedProcessRecord[]> {
    const db = await this.getEnsuredDb();
    if (db) {
      const filter = sessionId
        ? { tenantKey: this.tenantKey, projectId: this.projectKey, sessionId }
        : { tenantKey: this.tenantKey, projectId: this.projectKey };
      const docs = await db.find<ManagedProcessDocument>(MANAGED_PROCESSES_COLLECTION, filter);
      return docs
        .filter((doc) => (doc.projectId ?? DEFAULT_PROJECT_KEY) === this.projectKey)
        .map((doc) => ({
          processId: doc.processId,
          sessionId: doc.sessionId,
          command: doc.command,
          status: doc.status,
          startedAt: doc.startedAt,
          leaseExpiresAt: doc.leaseExpiresAt,
          ...(doc.exitCode !== undefined ? { exitCode: doc.exitCode } : {}),
          ...(doc.projectId && doc.projectId !== DEFAULT_PROJECT_KEY ? { projectId: doc.projectId } : {}),
        }));
    }

    try {
      const dir = this.getStorageDir();
      const entries = await fs.readdir(dir);
      const jsonFiles = entries.filter((name) => name.endsWith('.json'));
      const records: ManagedProcessRecord[] = [];
      for (const file of jsonFiles) {
        try {
          const content = await fs.readFile(path.join(dir, file), 'utf-8');
          const parsed = JSON.parse(content) as ManagedProcessRecord;
          if (this.projectKey !== DEFAULT_PROJECT_KEY && parsed.projectId !== undefined && parsed.projectId !== this.projectKey) {
            continue;
          }
          if (!sessionId || parsed.sessionId === sessionId) {
            records.push(parsed);
          }
        } catch {
          // Skip corrupt local record
        }
      }
      return records;
    } catch {
      return [];
    }
  }
}
