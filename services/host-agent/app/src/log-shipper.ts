/**
 * Bounded, residency-aware, idempotent HTTP log shipper for `kb-host-agent`.
 *
 * Security invariants:
 * - Lifecycle events use a closed `eventCode` + scalar `params` schema only.
 * - Execution events require a server-issued attempt proof (`lease` or `ws-dispatch`).
 * - Revocable fail-closed residency gate (`S-425.1`): execution logs are never enqueued
 *   or retried unless `policy === 'remote-allowed'` AND `permitUntil > Date.now()`.
 * - Bounded memory (`maxRecords` & `maxBytes`) with reserved slots for `error`/`fatal`
 *   and lifecycle events; drops are tracked via counters (never recursive drop logs).
 */

import { randomUUID } from 'node:crypto';
import {
  redactLogText,
  sanitizeUntrustedLogMeta,
  stripUnsafeControlChars,
  type ILogger,
} from '@kb-labs/core-platform';
import {
  HOST_LOG_INGEST_MAX_BODY_BYTES,
  HOST_LOG_INGEST_MAX_RECORD_BYTES,
  type ExecutionLogAttemptProof,
  type HostExecutionLogEntry,
  type HostLifecycleEventCode,
  type HostLifecycleLogEntry,
  type HostLifecycleParams,
  type HostLogIngestEntry,
  type HostLogLevel,
  type LogExportPolicy,
} from './log-contracts.js';
import { assertSecureGatewayUrl } from './enroll.js';

export interface ExecutionLogPermit {
  policy: LogExportPolicy;
  permitUntil: number;
}

export interface HostLogShipperOptions {
  readonly gatewayUrl: string;
  readonly hostId: string;
  readonly getMachineToken: () => string;
  readonly getActiveSecrets?: () => readonly string[];
  readonly onAuthRefresh?: () => Promise<boolean>;
  readonly fetchImpl?: typeof fetch;
  readonly maxRecords?: number;
  readonly maxBytes?: number;
  readonly maxBatchEntries?: number;
  readonly maxBatchBytes?: number;
  readonly flushIntervalMs?: number;
  readonly minBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly now?: () => number;
}

interface QueuedEntry {
  readonly entry: HostLogIngestEntry;
  readonly bytes: number;
  readonly attemptKey?: string;
  readonly priority: boolean;
}

const DEFAULT_MAX_RECORDS = 1_000;
const DEFAULT_MAX_BYTES = 1_048_576; // 1 MiB
const DEFAULT_MAX_BATCH_ENTRIES = 50;
const DEFAULT_MAX_BATCH_BYTES = 131_072; // 128 KiB (well below Gateway 256 KiB cap)
const DEFAULT_FLUSH_INTERVAL_MS = 500;
const DEFAULT_MIN_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const RESERVED_PRIORITY_SLOTS = 128;

export function attemptProofKey(attempt: ExecutionLogAttemptProof): string {
  return attempt.mode === 'lease'
    ? `lease:${attempt.executionId}:${attempt.leaseId}:${attempt.epoch}`
    : `ws:${attempt.executionId}:${attempt.dispatchAttemptId}`;
}

function isPriorityLevel(level: HostLogLevel): boolean {
  return level === 'error' || level === 'fatal';
}

function clampUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) {
    return input;
  }
  const suffix = ' [truncated]';
  const target = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'));
  let buf = Buffer.from(input, 'utf8').subarray(0, target);
  // Avoid leaving an incomplete trailing UTF-8 multibyte character.
  while (buf.length > 0 && (buf[buf.length - 1]! & 0xc0) === 0x80) {
    buf = buf.subarray(0, buf.length - 1);
  }
  return `${buf.toString('utf8')}${suffix}`;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) {
    return null;
  }
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(60_000, dateMs - Date.now()));
  }
  return null;
}

export class HostLogShipper {
  private readonly endpointUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRecords: number;
  private readonly maxBytes: number;
  private readonly maxBatchEntries: number;
  private readonly maxBatchBytes: number;
  private readonly flushIntervalMs: number;
  private readonly minBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private readonly getActiveSecrets: () => readonly string[];

  private queue: QueuedEntry[] = [];
  private queuedBytes = 0;
  private permits = new Map<string, ExecutionLogPermit>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeFlush: Promise<void> | null = null;
  private stopped = false;
  private consecutiveFailures = 0;
  private nextRetryAt = 0;
  private authRefreshUsedForBatch = false;

  readonly dropped = {
    overflow: 0,
    residencyDenied: 0,
    permitExpired: 0,
    oversized: 0,
    rejectedByServer: 0,
  };

  constructor(private readonly opts: HostLogShipperOptions) {
    const safeGateway = assertSecureGatewayUrl(opts.gatewayUrl).replace(/\/+$/, '');
    this.endpointUrl = `${safeGateway}/hosts/${encodeURIComponent(opts.hostId)}/logs`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.maxRecords = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxBatchEntries = Math.min(opts.maxBatchEntries ?? DEFAULT_MAX_BATCH_ENTRIES, 100);
    this.maxBatchBytes = Math.min(
      opts.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES,
      HOST_LOG_INGEST_MAX_BODY_BYTES - 1024,
    );
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.minBackoffMs = opts.minBackoffMs ?? DEFAULT_MIN_BACKOFF_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.now = opts.now ?? (() => Date.now());
    this.getActiveSecrets = opts.getActiveSecrets ?? (() => []);
  }

  /** Set or refresh the revocable export permit for a specific execution attempt. */
  setExecutionPermit(attempt: ExecutionLogAttemptProof, permit: ExecutionLogPermit): void {
    this.pruneExpiredPermits();
    const key = attemptProofKey(attempt);
    this.permits.set(key, {
      policy: permit.policy,
      permitUntil: permit.permitUntil,
    });
    if (permit.policy !== 'remote-allowed' || permit.permitUntil <= this.now()) {
      this.purgeAttempt(key, permit.policy === 'remote-allowed' ? 'permitExpired' : 'residencyDenied');
    }
  }

  private pruneExpiredPermits(): void {
    const cutoff = this.now() - 5 * 60_000;
    for (const [key, permit] of this.permits) {
      if (permit.permitUntil < cutoff && !this.queue.some((item) => item.attemptKey === key)) {
        this.permits.delete(key);
      }
    }
  }

  /** Immediately revoke export permission for an attempt and purge queued entries. */
  revokeExecutionPermit(attempt: ExecutionLogAttemptProof): void {
    const key = attemptProofKey(attempt);
    this.permits.set(key, { policy: 'local-only', permitUntil: 0 });
    this.purgeAttempt(key, 'residencyDenied');
  }

  /** Check whether an attempt currently holds a valid non-expired remote export permit. */
  isExportAllowed(attemptKey: string): boolean {
    const permit = this.permits.get(attemptKey);
    if (!permit) {
      return false;
    }
    return permit.policy === 'remote-allowed' && permit.permitUntil > this.now();
  }

  getQueueStats(): { queueSize: number; queueBytes: number; droppedCount: number } {
    return {
      queueSize: this.queue.length,
      queueBytes: this.queuedBytes,
      droppedCount:
        this.dropped.overflow +
        this.dropped.residencyDenied +
        this.dropped.permitExpired +
        this.dropped.oversized +
        this.dropped.rejectedByServer,
    };
  }

  enqueueLifecycle(
    level: HostLogLevel,
    eventCode: HostLifecycleEventCode,
    params?: HostLifecycleParams,
  ): void {
    if (this.stopped) {
      return;
    }
    const entry: HostLifecycleLogEntry = {
      kind: 'lifecycle',
      clientEventId: randomUUID(),
      timestamp: this.now(),
      level,
      eventCode,
      ...(params ? { params } : {}),
    };
    this.pushEntry(entry, undefined, true);
  }

  enqueueExecution(input: {
    attempt: ExecutionLogAttemptProof;
    level: HostLogLevel;
    message: string;
    component?: string;
    operation?: string;
    stream?: 'stdout' | 'stderr';
    reasonCode?: string;
    workspaceMode?: 'sticky' | 'clean-ref' | 'none';
    workspaceRevision?: string;
    executionIsolation?: 'container' | 'subprocess' | 'in-process';
    pluginMeta?: unknown;
  }): boolean {
    if (this.stopped) {
      return false;
    }
    const attemptKey = attemptProofKey(input.attempt);
    const permit = this.permits.get(attemptKey);
    if (!permit || permit.policy !== 'remote-allowed') {
      this.dropped.residencyDenied += 1;
      return false;
    }
    if (permit.permitUntil <= this.now()) {
      this.dropped.permitExpired += 1;
      return false;
    }

    const secrets = this.getActiveSecrets().filter(Boolean);
    const sanitizedMessage = clampUtf8Bytes(
      stripUnsafeControlChars(redactLogText(input.message, secrets)),
      HOST_LOG_INGEST_MAX_RECORD_BYTES - 2048,
    );
    const pluginMeta = sanitizeUntrustedLogMeta(input.pluginMeta, { secrets });

    const entry: HostExecutionLogEntry = {
      kind: 'execution',
      clientEventId: randomUUID(),
      timestamp: this.now(),
      level: input.level,
      message: sanitizedMessage,
      attempt: input.attempt,
      ...(input.component ? { component: input.component.slice(0, 64) } : {}),
      ...(input.operation ? { operation: input.operation.slice(0, 128) } : {}),
      ...(input.stream ? { stream: input.stream } : {}),
      ...(input.reasonCode ? { reasonCode: input.reasonCode.slice(0, 64) } : {}),
      ...(input.workspaceMode ? { workspaceMode: input.workspaceMode } : {}),
      ...(input.workspaceRevision ? { workspaceRevision: input.workspaceRevision.slice(0, 128) } : {}),
      ...(input.executionIsolation ? { executionIsolation: input.executionIsolation } : {}),
      ...(pluginMeta ? { pluginMeta } : {}),
    };

    return this.pushEntry(entry, attemptKey, isPriorityLevel(input.level));
  }

  private pushEntry(entry: HostLogIngestEntry, attemptKey: string | undefined, priority: boolean): boolean {
    const serializedBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1;
    if (serializedBytes > HOST_LOG_INGEST_MAX_RECORD_BYTES || serializedBytes > this.maxBatchBytes) {
      this.dropped.oversized += 1;
      return false;
    }

    const maxNonPriority = Math.max(0, this.maxRecords - RESERVED_PRIORITY_SLOTS);
    while (
      this.queue.length >= this.maxRecords ||
      this.queuedBytes + serializedBytes > this.maxBytes ||
      (!priority && this.queue.length >= maxNonPriority)
    ) {
      const dropIndex = this.queue.findIndex((item) => !item.priority);
      const targetIndex = dropIndex !== -1 ? dropIndex : (priority ? 0 : -1);
      if (targetIndex === -1) {
        this.dropped.overflow += 1;
        return false;
      }
      const [removed] = this.queue.splice(targetIndex, 1);
      if (removed) {
        this.queuedBytes = Math.max(0, this.queuedBytes - removed.bytes);
      }
      this.dropped.overflow += 1;
    }

    this.queue.push({ entry, bytes: serializedBytes, attemptKey, priority });
    this.queuedBytes += serializedBytes;

    if (priority || this.queue.length >= this.maxBatchEntries) {
      this.scheduleFlush(0);
    } else {
      this.scheduleFlush(this.flushIntervalMs);
    }
    return true;
  }

  private purgeAttempt(
    attemptKey: string,
    reason: 'residencyDenied' | 'permitExpired' | 'rejectedByServer',
  ): void {
    const next: QueuedEntry[] = [];
    let bytes = 0;
    for (const item of this.queue) {
      if (item.attemptKey === attemptKey) {
        this.dropped[reason] += 1;
      } else {
        next.push(item);
        bytes += item.bytes;
      }
    }
    this.queue = next;
    this.queuedBytes = bytes;
  }

  private scheduleFlush(delayMs: number): void {
    if (this.stopped || this.activeFlush) {
      return;
    }
    const waitMs = Math.max(delayMs, this.nextRetryAt - this.now());
    if (this.timer && waitMs > 0) {
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flushOnce();
    }, Math.max(0, waitMs));
    this.timer.unref?.();
  }

  /** Trigger a single bounded flush pass (no overlapping HTTP requests). */
  async flushOnce(): Promise<void> {
    if (this.activeFlush) {
      return this.activeFlush;
    }
    if (this.queue.length === 0) {
      return;
    }
    this.activeFlush = this.drainBatch().finally(() => {
      this.activeFlush = null;
      if (!this.stopped && this.queue.length > 0) {
        this.scheduleFlush(this.consecutiveFailures > 0 ? this.computeBackoffMs() : 0);
      }
    });
    return this.activeFlush;
  }

  /** Flush pending entries for a specific execution attempt before `/complete`. */
  async flushAttempt(attempt: ExecutionLogAttemptProof, timeoutMs = 1_500): Promise<void> {
    const key = attemptProofKey(attempt);
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      const hasAttempt = this.queue.some((item) => item.attemptKey === key);
      if (!hasAttempt && !this.activeFlush) {
        return;
      }
      if (!this.activeFlush && this.nextRetryAt > this.now()) {
        return;
      }
      const remaining = Math.max(10, deadline - this.now());
      await Promise.race([
        this.flushOnce(),
        new Promise<void>((resolve) => { setTimeout(resolve, remaining); }),
      ]);
    }
  }

  /** Drain pending logs cleanly during daemon shutdown up to `deadlineMs`. */
  async shutdown(deadlineMs = 3_000): Promise<void> {
    const deadline = this.now() + deadlineMs;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.nextRetryAt = 0;
    while (this.queue.length > 0 && this.now() < deadline) {
      const remaining = Math.max(10, deadline - this.now());
      await Promise.race([
        this.flushOnce(),
        new Promise<void>((resolve) => { setTimeout(resolve, remaining); }),
      ]);
      if (this.consecutiveFailures > 0) {
        break;
      }
    }
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private computeBackoffMs(): number {
    const exp = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** Math.min(this.consecutiveFailures, 8));
    const jitter = Math.round(exp * 0.2 * Math.random());
    return Math.min(this.maxBackoffMs, exp + jitter);
  }

  private takePermittedBatch(maxEntries: number, maxBytes: number): QueuedEntry[] {
    const kept: QueuedEntry[] = [];
    let keptBytes = 0;
    const batch: QueuedEntry[] = [];
    let batchBytes = 16; // {"entries":[]}

    for (const item of this.queue) {
      if (item.attemptKey !== undefined) {
        const permit = this.permits.get(item.attemptKey);
        if (!permit || permit.policy !== 'remote-allowed') {
          this.dropped.residencyDenied += 1;
          continue;
        }
        if (permit.permitUntil <= this.now()) {
          this.dropped.permitExpired += 1;
          continue;
        }
      }
      if (
        batch.length < maxEntries &&
        batchBytes + item.bytes <= maxBytes
      ) {
        batch.push(item);
        batchBytes += item.bytes;
      } else {
        kept.push(item);
        keptBytes += item.bytes;
      }
    }
    this.queue = kept;
    this.queuedBytes = keptBytes;
    return batch;
  }

  private requeueFront(batch: QueuedEntry[]): void {
    const merged = [...batch, ...this.queue];
    let bytes = 0;
    const retained: QueuedEntry[] = [];
    for (const item of merged) {
      if (retained.length >= this.maxRecords || bytes + item.bytes > this.maxBytes) {
        this.dropped.overflow += 1;
        continue;
      }
      retained.push(item);
      bytes += item.bytes;
    }
    this.queue = retained;
    this.queuedBytes = bytes;
  }

  private async drainBatch(limitEntries = this.maxBatchEntries): Promise<void> {
    const batch = this.takePermittedBatch(limitEntries, this.maxBatchBytes);
    if (batch.length === 0) {
      return;
    }

    let token: string;
    try {
      token = this.opts.getMachineToken();
    } catch {
      this.requeueFront(batch);
      this.consecutiveFailures += 1;
      this.nextRetryAt = this.now() + this.computeBackoffMs();
      return;
    }

    const body = JSON.stringify({ entries: batch.map((item) => item.entry) });
    try {
      const res = await this.fetchImpl(this.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
      });

      if (res.ok) {
        // Strictly validate per-entry durable ACK against the full response contract:
        // counts must be non-negative integers, IDs must belong to this batch without
        // duplicates, and accepted + duplicates + conflicts + rejected === batch.length.
        const byClientId = new Map<string, QueuedEntry>();
        for (const item of batch) {
          byClientId.set(item.entry.clientEventId, item);
        }

        let parsedAck: unknown;
        try {
          parsedAck = await res.json();
        } catch {
          this.requeueFront(batch);
          this.consecutiveFailures += 1;
          this.nextRetryAt = this.now() + this.computeBackoffMs();
          return;
        }

        const isValidAck = (raw: unknown): raw is {
          durable: boolean;
          accepted: number;
          duplicates: number;
          conflicts: string[];
          rejected: Array<{ clientEventId: string; status: number }>;
        } => {
          if (typeof raw !== 'object' || raw === null) {
            return false;
          }
          const rec = raw as Record<string, unknown>;
          if (
            typeof rec.durable !== 'boolean' ||
            typeof rec.accepted !== 'number' ||
            !Number.isInteger(rec.accepted) ||
            rec.accepted < 0 ||
            typeof rec.duplicates !== 'number' ||
            !Number.isInteger(rec.duplicates) ||
            rec.duplicates < 0 ||
            !Array.isArray(rec.conflicts) ||
            !Array.isArray(rec.rejected)
          ) {
            return false;
          }
          const seenIds = new Set<string>();
          for (const id of rec.conflicts) {
            if (typeof id !== 'string' || !byClientId.has(id) || seenIds.has(id)) {
              return false;
            }
            seenIds.add(id);
          }
          for (const rej of rec.rejected) {
            if (typeof rej !== 'object' || rej === null) {
              return false;
            }
            const r = rej as Record<string, unknown>;
            if (
              typeof r.clientEventId !== 'string' ||
              !byClientId.has(r.clientEventId) ||
              typeof r.status !== 'number' ||
              !Number.isInteger(r.status) ||
              seenIds.has(r.clientEventId)
            ) {
              return false;
            }
            seenIds.add(r.clientEventId);
          }
          return rec.accepted + rec.duplicates + rec.conflicts.length + rec.rejected.length === batch.length;
        };

        if (!isValidAck(parsedAck)) {
          this.requeueFront(batch);
          this.consecutiveFailures += 1;
          this.nextRetryAt = this.now() + this.computeBackoffMs();
          return;
        }

        const conflictIds = new Set<string>(parsedAck.conflicts);
        const rejectedIds = new Set<string>();
        if (conflictIds.size > 0) {
          this.dropped.rejectedByServer += conflictIds.size;
        }
        for (const rej of parsedAck.rejected) {
          rejectedIds.add(rej.clientEventId);
          const target = byClientId.get(rej.clientEventId);
          if (target?.attemptKey && (rej.status === 409 || rej.status === 403)) {
            this.revokeExecutionPermitByKey(target.attemptKey);
          }
          this.dropped[rej.status === 409 ? 'residencyDenied' : 'rejectedByServer'] += 1;
        }

        if (parsedAck.durable !== true) {
          const unconfirmed: QueuedEntry[] = [];
          const now = this.now();
          for (const item of batch) {
            const eventId = item.entry.clientEventId;
            if (conflictIds.has(eventId) || rejectedIds.has(eventId)) {
              continue;
            }
            if (item.attemptKey !== undefined) {
              const permit = this.permits.get(item.attemptKey);
              if (!permit || permit.policy !== 'remote-allowed') {
                this.dropped.residencyDenied += 1;
                continue;
              }
              if (permit.permitUntil <= now) {
                this.dropped.permitExpired += 1;
                continue;
              }
            }
            unconfirmed.push(item);
          }
          if (unconfirmed.length > 0) {
            this.requeueFront(unconfirmed);
          }
          this.pruneExpiredPermits();
          this.consecutiveFailures += 1;
          this.nextRetryAt = this.now() + this.computeBackoffMs();
          return;
        }

        this.pruneExpiredPermits();
        this.consecutiveFailures = 0;
        this.nextRetryAt = 0;
        this.authRefreshUsedForBatch = false;
        return;
      }

      if (res.status === 413) {
        if (batch.length > 1) {
          this.requeueFront(batch);
          await this.drainBatch(Math.max(1, Math.floor(batch.length / 2)));
        } else {
          this.dropped.oversized += 1;
        }
        return;
      }

      if (res.status === 401 && !this.authRefreshUsedForBatch && this.opts.onAuthRefresh) {
        this.authRefreshUsedForBatch = true;
        const refreshed = await this.opts.onAuthRefresh().catch(() => false);
        if (refreshed) {
          this.requeueFront(batch);
          return;
        }
      }

      if (res.status === 403 || res.status === 409) {
        // Purge execution entries whose attempt/residency was permanently denied;
        // do not let them head-of-line block lifecycle or other attempts.
        const keepLifecycle: QueuedEntry[] = [];
        const deniedAttempts = new Set<string>();
        for (const item of batch) {
          if (item.attemptKey) {
            deniedAttempts.add(item.attemptKey);
            this.dropped[res.status === 409 ? 'residencyDenied' : 'rejectedByServer'] += 1;
          } else {
            keepLifecycle.push(item);
          }
        }
        for (const key of deniedAttempts) {
          this.revokeExecutionPermitByKey(key);
        }
        if (keepLifecycle.length > 0 && res.status !== 403) {
          this.requeueFront(keepLifecycle);
        }
        return;
      }

      if (res.status === 429) {
        this.requeueFront(batch);
        this.consecutiveFailures += 1;
        const retryAfter = parseRetryAfterMs(res.headers.get('retry-after'));
        this.nextRetryAt = this.now() + (retryAfter ?? this.computeBackoffMs());
        return;
      }

      if (res.status >= 400 && res.status < 500) {
        this.dropped.rejectedByServer += batch.length;
        return;
      }

      // 5xx transient server failure
      this.requeueFront(batch);
      this.consecutiveFailures += 1;
      this.nextRetryAt = this.now() + this.computeBackoffMs();
    } catch {
      this.requeueFront(batch);
      this.consecutiveFailures += 1;
      this.nextRetryAt = this.now() + this.computeBackoffMs();
    }
  }

  private revokeExecutionPermitByKey(attemptKey: string): void {
    this.permits.set(attemptKey, { policy: 'local-only', permitUntil: 0 });
    this.purgeAttempt(attemptKey, 'residencyDenied');
  }
}

export interface AttemptScopedLoggerOptions {
  readonly shipper?: HostLogShipper;
  readonly attempt?: ExecutionLogAttemptProof;
  readonly localLogger?: ILogger;
  readonly getActiveSecrets?: () => readonly string[];
  readonly workspaceMode?: 'sticky' | 'clean-ref' | 'none';
  readonly workspaceRevision?: string;
  readonly executionIsolation?: 'container' | 'subprocess' | 'in-process';
  readonly defaultComponent?: string;
}

/**
 * `ILogger` implementation bound to one execution attempt.
 * Ships records through `HostLogShipper` (subject to fail-closed residency permits)
 * and optionally mirrors sanitized output to the local daemon sink.
 */
export function createAttemptScopedLogger(opts: AttemptScopedLoggerOptions): ILogger {
  const getSecrets = opts.getActiveSecrets ?? (() => []);

  const emit = (
    level: HostLogLevel,
    message: string,
    error?: Error,
    meta?: Record<string, unknown>,
  ): void => {
    const secrets = getSecrets().filter(Boolean);
    const baseMsg = error ? `${message}: ${error.message}` : message;
    const cleanMsg = stripUnsafeControlChars(redactLogText(baseMsg, secrets));
    const stream = meta?.stream === 'stderr' ? 'stderr' : meta?.stream === 'stdout' ? 'stdout' : undefined;
    const component = typeof meta?.component === 'string' ? meta.component : opts.defaultComponent;
    const operation = typeof meta?.operation === 'string' ? meta.operation : undefined;
    const reasonCode = typeof meta?.reasonCode === 'string' ? meta.reasonCode : undefined;
    const pluginMeta = meta?.pluginMeta ?? (meta ? { ...meta } : undefined);

    if (opts.shipper && opts.attempt) {
      opts.shipper.enqueueExecution({
        attempt: opts.attempt,
        level,
        message: cleanMsg,
        ...(component ? { component } : {}),
        ...(operation ? { operation } : {}),
        ...(stream ? { stream } : {}),
        ...(reasonCode ? { reasonCode } : {}),
        ...(opts.workspaceMode ? { workspaceMode: opts.workspaceMode } : {}),
        ...(opts.workspaceRevision ? { workspaceRevision: opts.workspaceRevision } : {}),
        ...(opts.executionIsolation ? { executionIsolation: opts.executionIsolation } : {}),
        ...(pluginMeta !== undefined ? { pluginMeta } : {}),
      });
    }

    if (opts.localLogger) {
      const localMeta = sanitizeUntrustedLogMeta(pluginMeta, { secrets });
      switch (level) {
        case 'trace':
          opts.localLogger.trace(cleanMsg, localMeta);
          break;
        case 'debug':
          opts.localLogger.debug(cleanMsg, localMeta);
          break;
        case 'info':
          opts.localLogger.info(cleanMsg, localMeta);
          break;
        case 'warn':
          opts.localLogger.warn(cleanMsg, localMeta);
          break;
        case 'error':
          opts.localLogger.error(cleanMsg, undefined, localMeta);
          break;
        case 'fatal':
          opts.localLogger.fatal(cleanMsg, undefined, localMeta);
          break;
      }
    }
  };

  const logger: ILogger = {
    trace: (msg, meta) => emit('trace', msg, undefined, meta),
    debug: (msg, meta) => emit('debug', msg, undefined, meta),
    info: (msg, meta) => emit('info', msg, undefined, meta),
    warn: (msg, meta) => emit('warn', msg, undefined, meta),
    error: (msg, err, meta) => emit('error', msg, err, meta),
    fatal: (msg, err, meta) => emit('fatal', msg, err, meta),
    child: (bindings) =>
      createAttemptScopedLogger({
        ...opts,
        defaultComponent:
          typeof bindings.component === 'string' ? bindings.component : opts.defaultComponent,
      }),
    flush: async () => {
      if (opts.shipper && opts.attempt) {
        await opts.shipper.flushAttempt(opts.attempt);
      }
    },
  };
  return logger;
}
