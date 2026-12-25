/**
 * Append-only Control-Plane SaaS metering journal (`ADR-0064 §7`).
 *
 * Records immutable usage events measured by the Control Plane:
 * - `node-active-seconds` (strictly capped at Control-Plane lease elapsed time)
 * - `sleeping-storage-gb-hour`
 * - `llm-tokens`
 *
 * Uses `IDocumentDatabase` for durable persistence when provided, or falls back
 * to an in-memory append-only store. Writes are idempotent when scoped by
 * `(tenantId, projectId, idempotencyKey)` and reject conflicting duplicate
 * payloads (`kind`, `quantity`, or explicit `recordedAtMs`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
} from '@kb-labs/core-platform/adapters';

export const METERING_EVENTS_COLLECTION = 'execution_metering_events';
export const MAX_METERING_METADATA_KEYS = 32;
export const MAX_METERING_METADATA_BYTES = 4096;

export type MeterKind =
  | 'node-active-seconds'
  | 'sleeping-storage-gb-hour'
  | 'llm-tokens';

export type MeteringMetadata = Readonly<Record<string, string | number | boolean>>;

export class MeteringIdempotencyConflictError extends Error {
  public readonly code = 'METERING_IDEMPOTENCY_CONFLICT' as const;
  public readonly tenantId: string;
  public readonly projectId: string;
  public readonly idempotencyKey: string;

  constructor(
    tenantId: string,
    projectId: string,
    idempotencyKey: string,
    message?: string,
  ) {
    super(
      message ??
        `Idempotency key conflict for (${tenantId}, ${projectId}, ${idempotencyKey})`,
    );
    this.name = 'MeteringIdempotencyConflictError';
    this.tenantId = tenantId;
    this.projectId = projectId;
    this.idempotencyKey = idempotencyKey;
  }
}

export interface MeteringEvent {
  readonly eventId: string;
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly kind: MeterKind;
  readonly quantity: number;
  readonly recordedAtMs: number;
  readonly source: 'control-plane';
  readonly leaseId?: string;
  readonly taskId?: string;
  readonly metadata?: MeteringMetadata;
}

export interface RecordMeteringEventInput {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly kind: MeterKind;
  readonly quantity: number;
  readonly recordedAtMs?: number;
  readonly leaseId?: string;
  readonly taskId?: string;
  readonly metadata?: MeteringMetadata;
}

export interface RecordLeaseComputeUsageInput {
  readonly idempotencyKey: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly leaseId: string;
  readonly taskId?: string;
  readonly leasedAtMs: number;
  readonly completedAtMs: number;
  readonly nodeReportedActiveMs?: number;
  readonly recordedAtMs?: number;
  readonly metadata?: MeteringMetadata;
}

export interface SummarizeProjectUsageInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ListProjectEventsInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly limit?: number;
  readonly offset?: number;
}

export interface ProjectUsageSummary {
  readonly tenantId: string;
  readonly projectId: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly totals: {
    readonly 'node-active-seconds': number;
    readonly 'sleeping-storage-gb-hour': number;
    readonly 'llm-tokens': number;
  };
  readonly eventCount: number;
}

export interface ExecutionMeteringJournalOptions {
  readonly docs?: IDocumentDatabase;
  readonly now?: () => number;
}

interface MeteringEventDoc extends BaseDocument {
  eventId: string;
  idempotencyScopeKey: string;
  idempotencyKey: string;
  tenantId: string;
  projectId: string;
  kind: MeterKind;
  quantity: number;
  recordedAtMs: number;
  source: 'control-plane';
  leaseId?: string;
  taskId?: string;
  metadata?: Record<string, string | number | boolean>;
}

const VALID_METER_KINDS: ReadonlySet<string> = new Set<MeterKind>([
  'node-active-seconds',
  'sleeping-storage-gb-hour',
  'llm-tokens',
]);

function scopeIdempotencyKey(
  tenantId: string,
  projectId: string,
  idempotencyKey: string,
): string {
  return JSON.stringify([tenantId, projectId, idempotencyKey]);
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return trimmed;
}

function assertFiniteNumber(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${fieldName} must be a finite number`);
  }
  return value;
}

function assertFiniteNonNegative(value: number, fieldName: string): number {
  const num = assertFiniteNumber(value, fieldName);
  if (num < 0) {
    throw new Error(`${fieldName} must be a non-negative finite number`);
  }
  return num;
}

function assertNonNegativeInteger(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`${fieldName} must be a non-negative integer`);
  }
  return value;
}

function validateAndCloneMetadata(
  metadata: MeteringMetadata | undefined,
): Record<string, string | number | boolean> | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  const keys = Object.keys(metadata);
  if (keys.length > MAX_METERING_METADATA_KEYS) {
    throw new Error(
      `metadata exceeds maximum key count (${keys.length} > ${MAX_METERING_METADATA_KEYS})`,
    );
  }
  const cloned: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    cloned[key] = metadata[key]!;
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(cloned), 'utf8');
  if (serializedBytes > MAX_METERING_METADATA_BYTES) {
    throw new Error(
      `metadata exceeds maximum serialized size (${serializedBytes} bytes > ${MAX_METERING_METADATA_BYTES} bytes)`,
    );
  }
  return cloned;
}

function cloneEvent(event: MeteringEvent): MeteringEvent {
  return {
    ...event,
    ...(event.metadata !== undefined ? { metadata: { ...event.metadata } } : {}),
  };
}

function docToEvent(doc: MeteringEventDoc): MeteringEvent {
  return {
    eventId: doc.eventId,
    idempotencyKey: doc.idempotencyKey,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    kind: doc.kind,
    quantity: doc.quantity,
    recordedAtMs: doc.recordedAtMs,
    source: doc.source,
    ...(doc.leaseId !== undefined ? { leaseId: doc.leaseId } : {}),
    ...(doc.taskId !== undefined ? { taskId: doc.taskId } : {}),
    ...(doc.metadata !== undefined ? { metadata: { ...doc.metadata } } : {}),
  };
}

function assertCompatibleRetry(
  existing: MeteringEvent,
  input: {
    tenantId: string;
    projectId: string;
    idempotencyKey: string;
    kind: MeterKind;
    quantity: number;
    explicitRecordedAtMs: number | undefined;
  },
): void {
  if (
    existing.kind !== input.kind ||
    existing.quantity !== input.quantity ||
    (input.explicitRecordedAtMs !== undefined &&
      existing.recordedAtMs !== input.explicitRecordedAtMs)
  ) {
    throw new MeteringIdempotencyConflictError(
      input.tenantId,
      input.projectId,
      input.idempotencyKey,
      `Idempotency key "${input.idempotencyKey}" already recorded for (${input.tenantId}, ${input.projectId}) with conflicting payload.`,
    );
  }
}

export class ExecutionMeteringJournal {
  private readonly docs?: IDocumentDatabase;
  private readonly now: () => number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  // In-memory append-only backing store used when no IDocumentDatabase is provided.
  private readonly memEvents: MeteringEvent[] = [];
  private readonly memByScopeKey = new Map<string, MeteringEvent>();

  constructor(options: ExecutionMeteringJournalOptions = {}) {
    this.docs = options.docs;
    this.now = options.now ?? Date.now;
  }

  /** Serialize writes so concurrent identical idempotency keys never double-record. */
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockChain;
    let release!: () => void;
    this.lockChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async ensureSchema(): Promise<void> {
    if (!this.docs) {
      return;
    }
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(METERING_EVENTS_COLLECTION, {
        indexes: [
          { path: 'idempotencyScopeKey', unique: true },
          { path: 'eventId', unique: true },
          { path: ['tenantId', 'projectId', 'recordedAtMs'] },
        ],
      });
    }
    await this.initialised;
  }

  private async findByScopeKey(scopeKey: string): Promise<MeteringEvent | null> {
    if (!this.docs) {
      const existing = this.memByScopeKey.get(scopeKey);
      return existing ? cloneEvent(existing) : null;
    }
    const [doc] = await this.docs.find<MeteringEventDoc>(
      METERING_EVENTS_COLLECTION,
      { idempotencyScopeKey: { $eq: scopeKey } },
      { limit: 1 },
    );
    return doc ? docToEvent(doc) : null;
  }

  async recordEvent(input: RecordMeteringEventInput): Promise<MeteringEvent> {
    return this.withLock(async () => {
      await this.ensureSchema();

      const idempotencyKey = assertNonEmpty(input.idempotencyKey, 'idempotencyKey');
      const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
      const projectId = assertNonEmpty(input.projectId, 'projectId');
      if (!VALID_METER_KINDS.has(input.kind)) {
        throw new Error(`Invalid meter kind: ${String(input.kind)}`);
      }
      const quantity = assertFiniteNonNegative(input.quantity, 'quantity');
      const explicitRecordedAtMs =
        input.recordedAtMs !== undefined
          ? assertFiniteNumber(input.recordedAtMs, 'recordedAtMs')
          : undefined;
      const recordedAtMs = explicitRecordedAtMs ?? assertFiniteNumber(this.now(), 'recordedAtMs');
      const leaseId = input.leaseId !== undefined ? assertNonEmpty(input.leaseId, 'leaseId') : undefined;
      const taskId = input.taskId !== undefined ? assertNonEmpty(input.taskId, 'taskId') : undefined;
      const metadata = validateAndCloneMetadata(input.metadata);
      const idempotencyScopeKey = scopeIdempotencyKey(tenantId, projectId, idempotencyKey);

      const existing = await this.findByScopeKey(idempotencyScopeKey);
      if (existing) {
        assertCompatibleRetry(existing, {
          tenantId,
          projectId,
          idempotencyKey,
          kind: input.kind,
          quantity,
          explicitRecordedAtMs,
        });
        return existing;
      }

      const event: MeteringEvent = {
        eventId: randomUUID(),
        idempotencyKey,
        tenantId,
        projectId,
        kind: input.kind,
        quantity,
        recordedAtMs,
        source: 'control-plane',
        ...(leaseId !== undefined ? { leaseId } : {}),
        ...(taskId !== undefined ? { taskId } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
      };

      if (!this.docs) {
        this.memEvents.push(event);
        this.memByScopeKey.set(idempotencyScopeKey, event);
        return cloneEvent(event);
      }

      try {
        const inserted = await this.docs.insertOne<MeteringEventDoc>(METERING_EVENTS_COLLECTION, {
          eventId: event.eventId,
          idempotencyScopeKey,
          idempotencyKey: event.idempotencyKey,
          tenantId: event.tenantId,
          projectId: event.projectId,
          kind: event.kind,
          quantity: event.quantity,
          recordedAtMs: event.recordedAtMs,
          source: event.source,
          ...(event.leaseId !== undefined ? { leaseId: event.leaseId } : {}),
          ...(event.taskId !== undefined ? { taskId: event.taskId } : {}),
          ...(event.metadata !== undefined ? { metadata: event.metadata } : {}),
        });
        return docToEvent(inserted);
      } catch (err) {
        // Handle concurrent duplicate writes that collided on the unique idempotencyScopeKey index.
        const raced = await this.findByScopeKey(idempotencyScopeKey);
        if (raced) {
          assertCompatibleRetry(raced, {
            tenantId,
            projectId,
            idempotencyKey,
            kind: input.kind,
            quantity,
            explicitRecordedAtMs,
          });
          return raced;
        }
        throw err;
      }
    });
  }

  async recordLeaseComputeUsage(input: RecordLeaseComputeUsageInput): Promise<MeteringEvent> {
    const leaseId = assertNonEmpty(input.leaseId, 'leaseId');
    const leasedAtMs = assertFiniteNumber(input.leasedAtMs, 'leasedAtMs');
    const completedAtMs = assertFiniteNumber(input.completedAtMs, 'completedAtMs');
    if (completedAtMs < leasedAtMs) {
      throw new Error(
        `completedAtMs (${completedAtMs}) must be greater than or equal to leasedAtMs (${leasedAtMs})`,
      );
    }

    const controlPlaneElapsedMs = completedAtMs - leasedAtMs;
    const nodeReportedActiveMs =
      input.nodeReportedActiveMs !== undefined
        ? assertFiniteNonNegative(input.nodeReportedActiveMs, 'nodeReportedActiveMs')
        : undefined;

    // Never trust a node report that exceeds Control-Plane measured lease wall time.
    const billedActiveMs =
      nodeReportedActiveMs !== undefined
        ? Math.min(controlPlaneElapsedMs, nodeReportedActiveMs)
        : controlPlaneElapsedMs;

    const metadata: Record<string, string | number | boolean> = {
      ...(input.metadata ?? {}),
      controlPlaneElapsedMs,
      ...(nodeReportedActiveMs !== undefined
        ? {
            nodeReportedActiveMs,
            cappedByControlPlane: nodeReportedActiveMs > controlPlaneElapsedMs,
          }
        : {}),
    };

    return this.recordEvent({
      idempotencyKey: input.idempotencyKey,
      tenantId: input.tenantId,
      projectId: input.projectId,
      kind: 'node-active-seconds',
      quantity: billedActiveMs / 1000,
      recordedAtMs: input.recordedAtMs ?? completedAtMs,
      leaseId,
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      metadata,
    });
  }

  async listProjectEvents(input: ListProjectEventsInput): Promise<MeteringEvent[]> {
    await this.ensureSchema();

    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const fromMs =
      input.fromMs !== undefined ? assertFiniteNumber(input.fromMs, 'fromMs') : undefined;
    const toMs = input.toMs !== undefined ? assertFiniteNumber(input.toMs, 'toMs') : undefined;
    if (fromMs !== undefined && toMs !== undefined && fromMs > toMs) {
      throw new Error(`fromMs (${fromMs}) must be less than or equal to toMs (${toMs})`);
    }
    const offset =
      input.offset !== undefined ? assertNonNegativeInteger(input.offset, 'offset') : 0;
    const limit =
      input.limit !== undefined ? assertNonNegativeInteger(input.limit, 'limit') : undefined;

    let events: MeteringEvent[];
    if (!this.docs) {
      events = this.memEvents
        .filter((event) => {
          if (event.tenantId !== tenantId || event.projectId !== projectId) {
            return false;
          }
          if (fromMs !== undefined && event.recordedAtMs < fromMs) {
            return false;
          }
          if (toMs !== undefined && event.recordedAtMs > toMs) {
            return false;
          }
          return true;
        })
        .map(cloneEvent);
    } else {
      const clauses: DocumentFilter<MeteringEventDoc>[] = [
        { tenantId: { $eq: tenantId } },
        { projectId: { $eq: projectId } },
      ];
      if (fromMs !== undefined) {
        clauses.push({ recordedAtMs: { $gte: fromMs } });
      }
      if (toMs !== undefined) {
        clauses.push({ recordedAtMs: { $lte: toMs } });
      }
      const docs = await this.docs.find<MeteringEventDoc>(METERING_EVENTS_COLLECTION, {
        $and: clauses,
      });
      events = docs.map(docToEvent);
    }

    events.sort(
      (a, b) => a.recordedAtMs - b.recordedAtMs || a.eventId.localeCompare(b.eventId),
    );
    if (limit !== undefined) {
      return events.slice(offset, offset + limit);
    }
    return offset > 0 ? events.slice(offset) : events;
  }

  async summarizeProjectUsage(input: SummarizeProjectUsageInput): Promise<ProjectUsageSummary> {
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const fromMs =
      input.fromMs !== undefined ? assertFiniteNumber(input.fromMs, 'fromMs') : undefined;
    const toMs = input.toMs !== undefined ? assertFiniteNumber(input.toMs, 'toMs') : undefined;

    const events = await this.listProjectEvents({
      tenantId,
      projectId,
      ...(fromMs !== undefined ? { fromMs } : {}),
      ...(toMs !== undefined ? { toMs } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.offset !== undefined ? { offset: input.offset } : {}),
    });

    const totals = {
      'node-active-seconds': 0,
      'sleeping-storage-gb-hour': 0,
      'llm-tokens': 0,
    };
    for (const event of events) {
      totals[event.kind] += event.quantity;
    }

    return {
      tenantId,
      projectId,
      ...(fromMs !== undefined ? { fromMs } : {}),
      ...(toMs !== undefined ? { toMs } : {}),
      totals,
      eventCount: events.length,
    };
  }
}
