import { randomUUID } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { link, lstat, mkdir, open, readFile, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { InMemoryStateBroker, type HealthStatus } from '@kb-labs/core-state-broker';

export type JournalCorruptionKind = 'TORN_TAIL' | 'CORRUPT_RECORD';

export class UnsupportedJournalFormatError extends Error {
  readonly code = 'UNSUPPORTED_FORMAT' as const;
  readonly observedVersion: unknown;
  readonly journalPath: string;

  constructor(observedVersion: unknown, journalPath: string) {
    super(
      `StateBroker journal at ${journalPath} contains unsupported record version ${JSON.stringify(observedVersion)} (supported: 1). Refusing to open or truncate journal to prevent rollback data loss.`,
    );
    this.name = 'UnsupportedJournalFormatError';
    this.observedVersion = observedVersion;
    this.journalPath = journalPath;
  }
}

type JournalRecord =
  | { version: 1; operation: 'set'; key: string; value: unknown; expiresAt: number }
  | { version: 1; operation: 'delete'; key: string }
  | { version: 1; operation: 'clear'; pattern?: string };

const DEFAULT_TTL_MS = 300_000;
const NON_EXPIRING_EXPIRES_AT = Number.MAX_SAFE_INTEGER;
const DEFAULT_SORTED_SET_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_COMPACT_AFTER_RECORDS = 1_000;
const DEFAULT_COMPACT_AFTER_BYTES = 32 * 1024 * 1024;
const COMPACTION_FAILURE_COOLDOWN_MS = 30_000;
const processKernelWriterLocks = new Set<string>();

export interface AppendOnlyJournalOptions {
  sortedSetTtlMs?: number;
  /** Minimum appended records since last compaction before compacting. */
  compactAfterRecords?: number;
  /** Minimum appended UTF-8 bytes since last compaction before compacting. */
  compactAfterBytes?: number;
}

/** StateBroker backend that syncs every resolved mutation to a local journal. */
export class AppendOnlyJournalStateBroker extends InMemoryStateBroker {
  private readonly journalPath: string;
  private readonly lockPath: string;
  private readonly kernelLockPath: string;
  private readonly ownerToken: string;
  private readonly sortedSetTtlMs: number;
  private readonly compactAfterRecords: number;
  private readonly compactAfterBytes: number;
  private readonly keyExpiries = new Map<string, number>();
  private writeQueue: Promise<void> = Promise.resolve();
  private appendedRecords = 0;
  private appendedBytes = 0;
  private snapshotRecordCount = 0;
  private snapshotBytes = 0;
  private compactionCount = 0;
  private lastCompactionDurationMs: number | null = null;
  private nextCompactionRetryAt = 0;
  private corrupted = false;
  private corruptionKind: JournalCorruptionKind | null = null;
  private lockOwned = false;
  private kernelLockOwned = false;
  private kernelLockIdentity: string | null = null;
  private journalWriteFailure: unknown;

  private constructor(dataRoot: string, cleanupIntervalMs: number, options?: AppendOnlyJournalOptions) {
    super(cleanupIntervalMs);
    this.journalPath = path.join(dataRoot, 'state-broker', 'journal.jsonl');
    this.lockPath = `${this.journalPath}.lock`;
    this.kernelLockPath = `${this.journalPath}.flock`;
    this.ownerToken = randomUUID();
    const configuredSortedSetTtl = options?.sortedSetTtlMs;
    this.sortedSetTtlMs =
      typeof configuredSortedSetTtl === 'number' && Number.isFinite(configuredSortedSetTtl) && configuredSortedSetTtl > 0
        ? configuredSortedSetTtl
        : DEFAULT_SORTED_SET_TTL_MS;
    const configuredRecords = options?.compactAfterRecords;
    this.compactAfterRecords =
      typeof configuredRecords === 'number' && Number.isFinite(configuredRecords) && configuredRecords > 0
        ? Math.floor(configuredRecords)
        : DEFAULT_COMPACT_AFTER_RECORDS;
    const configuredBytes = options?.compactAfterBytes;
    this.compactAfterBytes =
      typeof configuredBytes === 'number' && Number.isFinite(configuredBytes) && configuredBytes > 0
        ? Math.floor(configuredBytes)
        : DEFAULT_COMPACT_AFTER_BYTES;
  }

  static async open(
    dataRoot: string,
    cleanupIntervalMs = 30_000,
    options?: AppendOnlyJournalOptions,
  ): Promise<AppendOnlyJournalStateBroker> {
    const broker = new AppendOnlyJournalStateBroker(dataRoot, cleanupIntervalMs, options);
    try {
      const stateDirectory = path.dirname(broker.journalPath);
      await mkdir(stateDirectory, { recursive: true });
      await syncDirectoryChain(stateDirectory);
      await broker.acquireWriterLockForCurrentProcess();
      await broker.replay();
    } catch (error) {
      await broker.stop();
      throw error;
    }
    return broker;
  }

  get journalWasCorrupt(): boolean {
    return this.corrupted;
  }

  get journalCorruptionKind(): JournalCorruptionKind | null {
    return this.corruptionKind;
  }

  get compactions(): number {
    return this.compactionCount;
  }

  getJournalStats(): {
    compactions: number;
    lastCompactionDurationMs: number | null;
    appendedRecords: number;
    appendedBytes: number;
    snapshotRecordCount: number;
    snapshotBytes: number;
    keyPrefixes: Record<string, number>;
  } {
    const counts = new Map<string, number>();
    for (const entry of this.snapshotEntries()) {
      const parts = entry.key.split(':');
      const prefix = parts.slice(0, Math.min(3, parts.length)).join(':');
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
    const keyPrefixes: Record<string, number> = {};
    const topPrefixes = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 20);
    for (const [prefix, count] of topPrefixes) {
      keyPrefixes[prefix] = count;
    }
    return {
      compactions: this.compactionCount,
      lastCompactionDurationMs: this.lastCompactionDurationMs,
      appendedRecords: this.appendedRecords,
      appendedBytes: this.appendedBytes,
      snapshotRecordCount: this.snapshotRecordCount,
      snapshotBytes: this.snapshotBytes,
      keyPrefixes,
    };
  }

  override async getHealth(): Promise<HealthStatus> {
    const health = await super.getHealth();
    if (this.journalWriteFailure !== undefined) {
      return { ...health, status: 'error' };
    }
    return health;
  }

  override async set<T>(key: string, value: T, ttl: number | null = DEFAULT_TTL_MS): Promise<void> {
    const expiresAt = computeExpiresAt(ttl);
    const record: JournalRecord = { version: 1, operation: 'set', key, value, expiresAt };
    await this.enqueue(async () => {
      await this.append(record);
      this.keyExpiries.set(key, expiresAt);
      await super.set(key, value, ttl === null ? null : Math.max(0, expiresAt - Date.now()));
      await this.compactIfNeeded();
    });
  }

  override async delete(key: string): Promise<void> {
    await this.enqueue(async () => {
      await this.append({ version: 1, operation: 'delete', key });
      this.keyExpiries.delete(key);
      await super.delete(key);
      await this.compactIfNeeded();
    });
  }

  override async clear(pattern?: string): Promise<void> {
    await this.enqueue(async () => {
      await this.append(pattern === undefined
        ? { version: 1, operation: 'clear' }
        : { version: 1, operation: 'clear', pattern });
      this.clearTrackedExpiries(pattern);
      await super.clear(pattern);
      await this.compactIfNeeded();
    });
  }

  override async setIfNotExists<T>(key: string, value: T, ttl: number | null = DEFAULT_TTL_MS): Promise<boolean> {
    return this.enqueue(async () => {
      if (this.hasLiveEntry(key)) {return false;}
      const expiresAt = computeExpiresAt(ttl);
      await this.append({ version: 1, operation: 'set', key, value, expiresAt });
      this.keyExpiries.set(key, expiresAt);
      await super.set(key, value, ttl === null ? null : Math.max(0, expiresAt - Date.now()));
      await this.compactIfNeeded();
      return true;
    });
  }

  override async zadd(key: string, score: number, member: string): Promise<void> {
    await this.mutateSortedSet(key, (entries) => {
      const next = entries.filter((entry) => entry.member !== member);
      next.push({ score, member });
      next.sort((left, right) => left.score - right.score || left.member.localeCompare(right.member));
      return { next, changed: true, removed: 0 };
    });
  }

  override async zrem(key: string, member: string): Promise<void> {
    await this.mutateSortedSet(key, (entries) => {
      const next = entries.filter((entry) => entry.member !== member);
      const removed = entries.length - next.length;
      return { next, changed: removed > 0, removed };
    });
  }

  override async zremrangebyscore(key: string, min: number, max: number): Promise<number> {
    return this.mutateSortedSet(key, (entries) => {
      const next = entries.filter((entry) => entry.score < min || entry.score > max);
      const removed = entries.length - next.length;
      return { next, changed: removed > 0, removed };
    });
  }

  override async stop(): Promise<void> {
    try {
      await this.writeQueue;
    } finally {
      try {
        await super.stop();
      } finally {
        await this.releaseWriterLock();
      }
    }
  }

  private async acquireWriterLock(): Promise<void> {
    const owner = JSON.stringify({ pid: process.pid, token: this.ownerToken });
    const ownerPath = `${this.lockPath}.${process.pid}.${this.ownerToken}.owner`;
    const ownerHandle = await open(ownerPath, 'wx', 0o600);
    try {
      await ownerHandle.writeFile(owner, 'utf8');
      await ownerHandle.sync();
    } finally {
      await ownerHandle.close();
    }
    try {
      for (;;) {
        try {
          await link(ownerPath, this.lockPath);
          this.lockOwned = true;
          return;
        } catch (error) {
          if (!isAlreadyExists(error)) {throw error;}
        }

        const existing = await this.readWriterLock();
        if (existing === null) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 20);
          });
          continue;
        }
        if (existing.pid === process.pid) {
          throw new Error(`StateBroker journal already has a writer in process ${process.pid}.`);
        }
        if (!isProcessAlive(existing.pid)) {
          await this.reclaimStaleWriterLock(existing);
          continue;
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 50);
        });
      }
    } finally {
      await rm(ownerPath, { force: true });
    }
  }

  private async refuseLegacyLocks(): Promise<void> {
    for (const legacyPath of [this.lockPath, `${this.lockPath}.reclaim`]) {
      try {
        await lstat(legacyPath);
      } catch (error) {
        if (isMissingPath(error)) {continue;}
        throw error;
      }
      throw new Error(`StateBroker journal has a legacy PID lock marker at ${legacyPath}. Stop every legacy writer and resolve the marker offline before starting the flock-based daemon.`);
    }
  }

  private async acquireWriterLockForCurrentProcess(): Promise<void> {
    if (process.platform !== 'linux') {
      await this.acquireWriterLock();
      return;
    }

    const kernelLockIdentity = await getOwnedKernelWriterLockIdentity(this.kernelLockPath);
    if (kernelLockIdentity !== null) {
      await this.adoptKernelWriterLock(kernelLockIdentity);
      return;
    }
    if (await pathExists(this.kernelLockPath)) {
      throw new Error(`StateBroker kernel lock at ${this.kernelLockPath} exists but is not held by this process. Start the daemon through the journal-lock entrypoint (util-linux flock).`);
    }

    // Only the standalone persistent image mode requires the kernel lock.
    // Host-managed containers may resolve their data root from platform layout
    // instead, and retain the established PID-token lock unless their entrypoint
    // can lock that resolved root.
    const configuredRoot = process.env.KB_STATE_DAEMON_DATA_ROOT?.trim();
    const brokerRoot = path.resolve(path.dirname(path.dirname(this.journalPath)));
    const standaloneRoot = configuredRoot ? path.resolve(configuredRoot) : undefined;
    if (process.pid === 1 && standaloneRoot === brokerRoot) {
      throw new Error('StateBroker persistent storage in a Linux container must be started through the journal-lock entrypoint (util-linux flock).');
    }

    await this.acquireWriterLock();
    if (await pathExists(this.kernelLockPath)) {
      throw new Error(`StateBroker kernel lock at ${this.kernelLockPath} appeared while the legacy PID lock was being acquired. Retry through the journal-lock entrypoint.`);
    }
  }

  private async adoptKernelWriterLock(identity: string): Promise<void> {
    if (processKernelWriterLocks.has(identity)) {
      throw new Error(`StateBroker journal already has a writer open in process ${process.pid}.`);
    }
    processKernelWriterLocks.add(identity);
    this.kernelLockIdentity = identity;
    this.kernelLockOwned = true;
    await this.refuseLegacyLocks();
  }

  private async reclaimStaleWriterLock(observed: { pid: number; token: string }): Promise<void> {
    const reclaimPath = `${this.lockPath}.reclaim`;
    for (;;) {
      try {
        await mkdir(reclaimPath);
        break;
      } catch (error) {
        if (!isAlreadyExists(error)) {throw error;}
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 20);
        });
      }
    }

    try {
      const current = await this.readWriterLock();
      if (current?.pid === observed.pid && current.token === observed.token && !isProcessAlive(current.pid)) {
        await rm(this.lockPath, { force: true });
      }
    } finally {
      await rmdir(reclaimPath);
    }
  }

  private async readWriterLock(): Promise<{ pid: number; token: string } | null> {
    let content: string;
    try {
      content = await readFile(this.lockPath, 'utf8');
    } catch (error) {
      if (isMissingPath(error)) {return null;}
      throw error;
    }
    const value: unknown = JSON.parse(content);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`StateBroker journal writer lock at ${this.lockPath} is malformed.`);
    }
    const record = value as Record<string, unknown>;
    if (!Number.isSafeInteger(record.pid) || (record.pid as number) <= 0 || typeof record.token !== 'string') {
      throw new Error(`StateBroker journal writer lock at ${this.lockPath} is malformed.`);
    }
    return { pid: record.pid as number, token: record.token };
  }

  private async releaseWriterLock(): Promise<void> {
    if (this.kernelLockOwned) {
      if (this.kernelLockIdentity !== null) {processKernelWriterLocks.delete(this.kernelLockIdentity);}
      this.kernelLockIdentity = null;
      this.kernelLockOwned = false;
      return;
    }
    if (!this.lockOwned) {return;}
    const existing = await this.readWriterLock();
    if (existing?.pid === process.pid && existing.token === this.ownerToken) {
      await rm(this.lockPath, { force: true });
    }
    this.lockOwned = false;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.writeQueue.then(operation);
    // Keep ordering after logical operation failures. append() separately latches
    // I/O failures so later writes reject instead of extending an uncertain journal.
    this.writeQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  private async mutateSortedSet(
    key: string,
    update: (entries: Array<{ score: number; member: string }>) => {
      next: Array<{ score: number; member: string }>;
      changed: boolean;
      removed: number;
    },
  ): Promise<number> {
    return this.enqueue(async () => {
      const entries = (await super.get<Array<{ score: number; member: string }>>(key)) ?? [];
      const { next, changed, removed } = update(entries);
      if (!changed) {
        return removed;
      }
      const now = Date.now();
      const existingExpiresAt = this.keyExpiries.get(key);
      const minExpiresAt = now + this.sortedSetTtlMs;
      const expiresAt =
        existingExpiresAt !== undefined && existingExpiresAt > now
          ? Math.max(existingExpiresAt, minExpiresAt)
          : minExpiresAt;
      await this.append({ version: 1, operation: 'set', key, value: next, expiresAt });
      this.keyExpiries.set(key, expiresAt);
      // This mutation already runs inside writeQueue; bypass the public set override.
      await super.set(key, next, expiresAt >= NON_EXPIRING_EXPIRES_AT ? null : Math.max(0, expiresAt - Date.now()));
      await this.compactIfNeeded();
      return removed;
    });
  }

  private clearTrackedExpiries(pattern?: string): void {
    if (!pattern) {
      this.keyExpiries.clear();
      return;
    }
    const prefix = pattern.replace('*', '');
    for (const key of this.keyExpiries.keys()) {
      if (key.startsWith(prefix)) {
        this.keyExpiries.delete(key);
      }
    }
  }

  private async append(record: JournalRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (this.journalWriteFailure !== undefined) {
      throw this.journalWriteFailure;
    }
    let created = false;
    let handle;
    try {
      try {
        handle = await open(this.journalPath, 'wx');
        created = true;
      } catch (error) {
        if (!isAlreadyExists(error)) {throw error;}
        handle = await open(this.journalPath, 'a');
      }
      try {
        await handle.writeFile(line, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (created) {await syncDirectoryChain(path.dirname(this.journalPath));}
      this.appendedRecords++;
      this.appendedBytes += lineBytes;
    } catch (error) {
      this.journalWriteFailure = error;
      throw error;
    }
  }

  private async replay(): Promise<void> {
    let contents: Buffer;
    try {
      contents = await readFile(this.journalPath);
    } catch (error) {
      if (isMissingPath(error)) {return;}
      throw error;
    }

    let verifiedBytes = 0;
    let replayedRecords = 0;
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let lineStart = 0;
    while (lineStart < contents.length) {
      const lineEnd = contents.indexOf(0x0a, lineStart);
      if (lineEnd === -1) {
        this.corrupted = true;
        this.corruptionKind = 'TORN_TAIL';
        break;
      }
      let parsed: unknown;
      try {
        const line = decoder.decode(contents.subarray(lineStart, lineEnd));
        parsed = JSON.parse(line);
      } catch {
        this.corrupted = true;
        this.corruptionKind = 'CORRUPT_RECORD';
        break;
      }
      if (
        typeof parsed === 'object'
        && parsed !== null
        && !Array.isArray(parsed)
        && 'version' in parsed
        && (parsed as Record<string, unknown>).version !== 1
      ) {
        throw new UnsupportedJournalFormatError((parsed as Record<string, unknown>).version, this.journalPath);
      }
      if (!isJournalRecord(parsed)) {
        this.corrupted = true;
        this.corruptionKind = 'CORRUPT_RECORD';
        break;
      }
      await this.apply(parsed);
      verifiedBytes = lineEnd + 1;
      replayedRecords++;
      lineStart = lineEnd + 1;
    }

    if (this.corrupted) {
      const handle = await open(this.journalPath, 'r+');
      try {
        await handle.truncate(verifiedBytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }

    // Seed frozen compaction baseline from the live state once after replay.
    const liveEntries = this.snapshotEntries();
    let liveBytes = 0;
    for (const entry of liveEntries) {
      const serialized = `${JSON.stringify({
        version: 1,
        operation: 'set',
        key: entry.key,
        value: entry.value,
        expiresAt: entry.expiresAt ?? NON_EXPIRING_EXPIRES_AT,
      })}\n`;
      liveBytes += Buffer.byteLength(serialized, 'utf8');
    }
    this.snapshotRecordCount = liveEntries.length;
    this.snapshotBytes = liveBytes;
    this.appendedRecords = Math.max(0, replayedRecords - liveEntries.length);
    this.appendedBytes = Math.max(0, verifiedBytes - liveBytes);
  }

  private async apply(record: JournalRecord): Promise<void> {
    switch (record.operation) {
      case 'set': {
        if (record.expiresAt >= NON_EXPIRING_EXPIRES_AT) {
          this.keyExpiries.set(record.key, NON_EXPIRING_EXPIRES_AT);
          await super.set(record.key, record.value, null);
        } else {
          const ttl = record.expiresAt - Date.now();
          if (ttl > 0) {
            this.keyExpiries.set(record.key, record.expiresAt);
            await super.set(record.key, record.value, ttl);
          } else {
            // A newer expired write supersedes any earlier live value for this key.
            this.keyExpiries.delete(record.key);
            await super.delete(record.key);
          }
        }
        return;
      }
      case 'delete':
        this.keyExpiries.delete(record.key);
        await super.delete(record.key);
        return;
      case 'clear':
        this.clearTrackedExpiries(record.pattern);
        await super.clear(record.pattern);
        return;
    }
  }

  private async compactIfNeeded(): Promise<void> {
    const recordBudget = Math.max(this.compactAfterRecords, this.snapshotRecordCount);
    const byteBudget = Math.max(this.compactAfterBytes, this.snapshotBytes);
    if (this.appendedRecords < recordBudget && this.appendedBytes < byteBudget) {return;}
    if (Date.now() < this.nextCompactionRetryAt) {return;}

    const entries = this.snapshotEntries();
    this.keyExpiries.clear();
    for (const entry of entries) {
      this.keyExpiries.set(entry.key, entry.expiresAt ?? NON_EXPIRING_EXPIRES_AT);
    }
    const temporaryPath = `${this.journalPath}.${process.pid}.${Date.now()}.tmp`;
    const compactionStartedAt = Date.now();
    let renamed = false;
    let writtenBytes = 0;
    try {
      const handle = await open(temporaryPath, 'w');
      try {
        for (const entry of entries) {
          const line = `${JSON.stringify({
            version: 1,
            operation: 'set',
            key: entry.key,
            value: entry.value,
            expiresAt: entry.expiresAt ?? NON_EXPIRING_EXPIRES_AT,
          })}\n`;
          await handle.writeFile(line, 'utf8');
          writtenBytes += Buffer.byteLength(line, 'utf8');
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temporaryPath, this.journalPath);
      renamed = true;
      const directory = await open(path.dirname(this.journalPath), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      this.snapshotRecordCount = entries.length;
      this.snapshotBytes = writtenBytes;
      this.appendedRecords = 0;
      this.appendedBytes = 0;
      this.compactionCount++;
      this.lastCompactionDurationMs = Date.now() - compactionStartedAt;
      this.nextCompactionRetryAt = 0;
    } catch (error) {
      if (renamed) {
        // Journal file was already replaced; directory durability is uncertain, latch failure.
        this.journalWriteFailure = error;
        throw error;
      }
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      this.nextCompactionRetryAt = Date.now() + COMPACTION_FAILURE_COOLDOWN_MS;
    }
  }
}

/** Confirm the util-linux flock sidecar belongs to this process and inode. */
async function getOwnedKernelWriterLockIdentity(lockPath: string): Promise<string | null> {
  if (process.platform !== 'linux') {return null;}

  let lockStat: BigIntStats;
  try {
    lockStat = await lstat(lockPath, { bigint: true });
  } catch (error) {
    if (isMissingPath(error)) {return null;}
    throw error;
  }
  if (!lockStat.isFile()) {
    throw new Error(`StateBroker kernel lock path is not a regular file: ${lockPath}`);
  }

  let locks: string;
  try {
    locks = await readFile('/proc/locks', 'utf8');
  } catch (error) {
    throw new Error(`StateBroker cannot verify the Linux kernel lock through /proc/locks: ${String(error)}`);
  }

  const identity = `${linuxDeviceId(lockStat.dev)}:${lockStat.ino.toString(10)}`;
  const owner = locks.split('\n').some((line) => {
    const fields = line.trim().split(/\s+/);
    return fields[1] === 'FLOCK'
      && fields[2] === 'ADVISORY'
      && fields[3] === 'WRITE'
      && fields[4] === String(process.pid)
      && fields[5] === identity;
  });
  return owner ? identity : null;
}

function linuxDeviceId(encoded: bigint): string {
  const major = Number(((encoded >> 8n) & 0xfffn) | ((encoded >> 32n) & 0xfffff000n));
  const minor = Number((encoded & 0xffn) | ((encoded >> 12n) & 0xffffff00n));
  return `${major.toString(16).padStart(2, '0')}:${minor.toString(16).padStart(2, '0')}`;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (isMissingPath(error)) {return false;}
    throw error;
  }
}

function computeExpiresAt(ttl: number | null): number {
  if (ttl === null) {
    return NON_EXPIRING_EXPIRES_AT;
  }
  return Math.min(NON_EXPIRING_EXPIRES_AT - 1, Math.floor(Date.now() + ttl));
}

function isJournalRecord(value: unknown): value is JournalRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {return false;}
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || typeof record.operation !== 'string') {return false;}
  if (record.operation === 'set') {
    return typeof record.key === 'string' && typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt) && 'value' in record;
  }
  if (record.operation === 'delete') {return typeof record.key === 'string';}
  if (record.operation === 'clear') {return record.pattern === undefined || typeof record.pattern === 'string';}
  return false;
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {return false;}
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') {return true;}
    throw error;
  }
}

async function syncDirectoryChain(directory: string): Promise<void> {
  let current = path.resolve(directory);
  for (;;) {
    const handle = await open(current, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    const parent = path.dirname(current);
    if (parent === current) {return;}
    current = parent;
  }
}
