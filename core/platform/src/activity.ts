import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase, IDocumentTransaction } from './adapters/database.js';

export type ActivityStatus = 'queued' | 'running' | 'paused' | 'waiting' | 'completed' | 'failed' | 'cancelled';
export type ActivityAction = 'pause' | 'resume' | 'cancel' | 'retry';
export type ActivityInteractionKind = 'choice' | 'form' | 'text' | 'acknowledgement';
export interface ActivityContext {
  tenantId: string;
  projectId: string;
  actorId: string;
  actorType: 'human' | 'machine' | 'shared';
  /** Trusted local Studio request. Never satisfies humanOnly. */
  localOperator?: boolean;
  permissions?: readonly string[];
  authorizationVersion?: string;
}
export interface ActivityReference {
  label: string;
  entityRef?: { kind: string; id: string };
  artifactId?: string;
}
export interface ActivityProgress { message?: string; completed?: number; total?: number; unit?: string }
export interface ActivityRecord {
  recordType: 'activity';
  id: string;
  schemaVersion: 1;
  source: string;
  owner: string;
  parentId?: string;
  rootId: string;
  title: string;
  status: ActivityStatus;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  version: number;
  freshnessInterval?: number;
  stale?: boolean;
  progress?: ActivityProgress;
  summary?: string;
  outcome?: string;
  references: ActivityReference[];
  supportedActions: ActivityAction[];
}
export interface ActivityEvent {
  recordType: 'event';
  id: string;
  schemaVersion: 1;
  source: string;
  owner: string;
  type: string;
  occurredAt: string;
  summary: string;
  references: ActivityReference[];
  activityId?: string;
}
export interface ActivityInteraction {
  recordType: 'interaction';
  id: string;
  schemaVersion: 1;
  activityId: string;
  owner: string;
  kind: ActivityInteractionKind;
  prompt: string;
  inputSchema: Record<string, unknown>;
  choices?: unknown[];
  expiresAt?: string;
  humanOnly?: boolean;
  /** Requires a verified human session or the local Studio operator. */
  operatorOnly?: boolean;
  /**
   * Optional bounded Studio surface descriptor owned strictly by the publishing
   * plugin (`surface.ownerId === owner`, machine actor). Redacted from listings
   * and change streams; returned from `activity.read` only while open and enabled.
   */
  surface?: Record<string, unknown>;
  status: 'open' | 'accepted' | 'expired';
  version: number;
}
export type ActivityVisibleRecord = ActivityRecord | ActivityEvent | ActivityInteraction;
export interface ActivityActionDescriptor { action: ActivityAction; enabled: boolean; reason?: string }
export interface ActivityReadResult {
  record: ActivityVisibleRecord;
  actions: ActivityActionDescriptor[];
  interactionAction?: { enabled: boolean; reason?: string };
  lastControl?: ActivityReceipt;
}
export interface ActivityFilters { source?: string; from?: string; to?: string; outcome?: string; status?: ActivityStatus; title?: string }
export interface ActivitySnapshot { records: ActivityVisibleRecord[]; nextPageToken?: string; cursor: string }
export interface ActivityTransition {
  sequence: number;
  recordType: 'activity' | 'event' | 'interaction';
  recordId: string;
  version?: number;
  type: string;
  timestamp: string;
  data: ActivityVisibleRecord | { id: string; removed: true };
}
export interface ActivityChangesResult { transitions: ActivityTransition[]; cursor: string; more: boolean }
export interface ActivityReceipt {
  id: string;
  activityId: string;
  interactionId?: string;
  action?: ActivityAction;
  status: 'pending' | 'delivered' | 'uncertain' | 'rejected' | 'acknowledged';
  version: number;
  createdAt: string;
  attemptId?: string;
}
export interface ActivityNotification {
  id: string;
  activityId: string;
  interactionId?: string;
  type: string;
  createdAt: string;
  readAt?: string;
}
export type ActivityOperation =
  | 'activity.create' | 'activity.update' | 'activity.read' | 'activity.snapshot' | 'activity.children' | 'activity.changes'
  | 'activity.event.publish' | 'activity.interaction.open' | 'activity.interaction.answer' | 'activity.interaction.pull'
  | 'activity.interaction.acknowledge' | 'activity.control' | 'activity.control.pull' | 'activity.control.acknowledge'
  | 'activity.subscribe' | 'activity.unsubscribe' | 'activity.subscriptions' | 'activity.notifications'
  | 'activity.notification.read' | 'activity.reference.resolve' | 'activity.cleanup';
export const ACTIVITY_OPERATIONS: readonly ActivityOperation[] = [
  'activity.create', 'activity.update', 'activity.read', 'activity.snapshot', 'activity.children', 'activity.changes',
  'activity.event.publish', 'activity.interaction.open', 'activity.interaction.answer', 'activity.interaction.pull',
  'activity.interaction.acknowledge', 'activity.control', 'activity.control.pull', 'activity.control.acknowledge',
  'activity.subscribe', 'activity.unsubscribe', 'activity.subscriptions', 'activity.notifications',
  'activity.notification.read', 'activity.reference.resolve', 'activity.cleanup',
];
export function activityPermissionForOperation(operation: ActivityOperation): string {
  return operation === 'activity.read' || operation === 'activity.snapshot' || operation === 'activity.children' ||
      operation === 'activity.changes' || operation === 'activity.reference.resolve' ? 'activity.read'
      : operation === 'activity.create' || operation === 'activity.event.publish' || operation === 'activity.interaction.open' ? 'activity.publish'
      : operation === 'activity.update' || (operation === 'activity.interaction.pull' || operation === 'activity.control.pull') || operation.endsWith('.acknowledge') ? 'activity.update'
      : operation === 'activity.interaction.answer' ? 'activity.answer'
      : operation === 'activity.control' ? 'activity.control'
      : operation === 'activity.cleanup' ? 'activity.admin' : 'activity.subscribe';
}
export class ActivityError extends Error {
  constructor(public readonly code: string, message: string, public readonly hint: string, public readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'ActivityError';
  }
}
export interface ActivityServiceOptions {
  now?: () => number;
  retentionDays?: number;
  authorize?: (context: ActivityContext, action: string, resource?: ActivityVisibleRecord) => boolean | Promise<boolean>;
  ownerAvailable?: (owner: string, context: ActivityContext) => boolean | Promise<boolean>;
  resolveReference?: (reference: ActivityReference, context: ActivityContext) => Promise<{ available: boolean; href?: string; reason?: string }>;
  onChange?: (context: ActivityContext) => void | Promise<void>;
}
type Results = {
  'activity.create': ActivityRecord;
  'activity.update': ActivityRecord;
  'activity.read': ActivityReadResult;
  'activity.snapshot': ActivitySnapshot;
  'activity.children': { records: ActivityRecord[]; count: number; nextPageToken?: string };
  'activity.changes': ActivityChangesResult;
  'activity.event.publish': ActivityEvent;
  'activity.interaction.open': ActivityInteraction;
  'activity.interaction.answer': ActivityReceipt;
  'activity.interaction.pull': { records: Array<ActivityReceipt & { answer: unknown; actorId?: string }>; nextPageToken?: string };
  'activity.interaction.acknowledge': ActivityReceipt;
  'activity.control': ActivityReceipt;
  'activity.control.pull': { records: ActivityReceipt[]; nextPageToken?: string };
  'activity.control.acknowledge': ActivityReceipt;
  'activity.subscribe': { id: string; subscribed: boolean };
  'activity.unsubscribe': { id: string; subscribed: boolean };
  'activity.subscriptions': { records: Array<{ id: string; subscribed: boolean }>; nextPageToken?: string };
  'activity.notifications': { records: ActivityNotification[]; nextPageToken?: string };
  'activity.notification.read': ActivityNotification;
  'activity.reference.resolve': { available: boolean; reference: ActivityReference; href?: string; reason?: string };
  'activity.cleanup': { removed: number };
};

const COLLECTION = 'platform_activity_v1';
const TERMINAL = new Set<ActivityStatus>(['completed', 'failed', 'cancelled']);
const STATUSES = new Set<ActivityStatus>(['queued', 'running', 'paused', 'waiting', 'completed', 'failed', 'cancelled']);
const ACTIONS: readonly ActivityAction[] = ['pause', 'resume', 'cancel', 'retry'];
type Row = BaseDocument & {
  scope: string;
  key: string;
  category: 'meta' | 'record' | 'transition' | 'idem' | 'receipt' | 'subscription' | 'notification' | 'audit';
  value: unknown;
  sequence?: number;
  recordId?: string;
  createdSequence?: number;
  recordType?: ActivityVisibleRecord['recordType'];
  parentId?: string;
  status?: ActivityStatus | ActivityInteraction['status'];
  source?: string;
};
type Meta = { sequence: number; secret: string; minimum: number };
type ReceiptData = { receipt: ActivityReceipt; owner: string; answer?: unknown; actor?: string; dispatched?: boolean };
type Subscription = { id: string; actor: string; subscribed: boolean };
type Token = { purpose: string; binding: string; boundary: number; offset: number; filter?: unknown; fingerprint?: string };
type Obj = Record<string, unknown>;
const object = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const fail = (code: string, message: string, hint: string, details?: Obj): never => { throw new ActivityError(code, message, hint, details); };
const invalid = (message: string): never => fail('INVALID_INPUT', message, 'Correct the input and try again.');
const text = (v: unknown, name: string): string => typeof v === 'string' && v.trim().length > 0 && v.length <= 4096 ? v : invalid(name + ' must be a non-empty string.');
const hash = (v: unknown): string => createHash('sha256').update(stable(v)).digest('hex');
function stable(v: unknown): string {
  if (Array.isArray(v)) { return '[' + v.map(stable).join(',') + ']'; }
  if (object(v)) { return '{' + Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'; }
  return JSON.stringify(v) ?? 'null';
}
const MAX_SURFACE_BYTES = 65_536;
const MAX_SURFACE_DEPTH = 8;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SURFACE_PLACEMENTS = new Set(['inline', 'inspector', 'both']);

function isPlainObject(v: unknown): v is Obj {
  if (!v || typeof v !== 'object' || Array.isArray(v)) { return false; }
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function assertSafeBoundedJson(value: unknown, depth: number, seen: Set<object>): void {
  if (depth > MAX_SURFACE_DEPTH) {
    invalid('Surface descriptor exceeds maximum nesting depth.');
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') { return; }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) { invalid('Surface descriptor contains a non-finite number.'); }
    return;
  }
  if (value === null || typeof value !== 'object') {
    return invalid('Surface descriptor must contain only JSON-serializable values.');
  }
  if (seen.has(value)) {
    return invalid('Surface descriptor contains a cyclic reference.');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (const item of value) {
        assertSafeBoundedJson(item, depth + 1, seen);
      }
    } else if (isPlainObject(value)) {
      for (const key of Object.keys(value)) {
        if (FORBIDDEN_KEYS.has(key)) {
          return invalid('Surface descriptor contains a forbidden property key.');
        }
        assertSafeBoundedJson(value[key], depth + 1, seen);
      }
    } else {
      return invalid('Surface descriptor must contain only plain objects and arrays.');
    }
  } finally {
    seen.delete(value);
  }
}

function surfaceString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 256) {
    return invalid(`surface.${name} must be a non-empty string (<= 256 chars).`);
  }
  return value.trim();
}

/**
 * Validate an opaque bounded `kb.studio-surface/1` descriptor without importing
 * `@kb-labs/plugin-contracts`. Runs BEFORE idempotency hashing to prevent cycles,
 * deep recursion, prototype pollution, oversized payloads, and cross-producer spoofing.
 */
function validateActivitySurface(
  value: unknown,
  actor: { actorId: string; actorType: ActivityContext['actorType'] },
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    return invalid('surface must be a plain object.');
  }
  assertSafeBoundedJson(value, 0, new Set());
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return invalid('surface must be JSON-serializable.');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_SURFACE_BYTES) {
    return invalid('surface descriptor exceeds maximum size (64 KB).');
  }
  if (value.schema !== 'kb.studio-surface/1') {
    return invalid('surface.schema must be "kb.studio-surface/1".');
  }
  if (value.provider !== 'plugin') {
    return invalid('surface.provider must be "plugin".');
  }
  const ownerId = surfaceString(value.ownerId, 'ownerId');
  const surfaceId = surfaceString(value.surfaceId, 'surfaceId');
  const instanceId = surfaceString(value.instanceId, 'instanceId');
  if (typeof value.propsVersion !== 'number' || !Number.isSafeInteger(value.propsVersion) || value.propsVersion <= 0) {
    return invalid('surface.propsVersion must be a positive integer.');
  }
  if (typeof value.placement !== 'string' || !SURFACE_PLACEMENTS.has(value.placement)) {
    return invalid('surface.placement must be "inline", "inspector", or "both".');
  }
  if (!isPlainObject(value.props)) {
    return invalid('surface.props must be a plain object.');
  }
  if (!isPlainObject(value.fallback) || typeof value.fallback.title !== 'string' || !value.fallback.title.trim()) {
    return invalid('surface.fallback.title must be a non-empty string.');
  }
  if (actor.actorType !== 'machine' || ownerId !== actor.actorId) {
    return fail('FORBIDDEN', 'Surface owner must match the authenticated publishing plugin.', 'Publish interactions with a surface owned by your own plugin.');
  }
  const cloned = JSON.parse(serialized) as Record<string, unknown>;
  cloned.ownerId = ownerId;
  cloned.surfaceId = surfaceId;
  cloned.instanceId = instanceId;
  return cloned;
}

function redactRecordForListing(record: ActivityVisibleRecord): ActivityVisibleRecord {
  if (record.recordType === 'interaction' && record.surface !== undefined) {
    const { surface: _omitted, ...rest } = record;
    return rest;
  }
  return record;
}

const prefix = (kind: string) => kind + '-' + randomUUID();
const iso = (n: number) => new Date(n).toISOString();
const canAction = (s: ActivityStatus, a: ActivityAction): boolean =>
  a === 'pause' ? s === 'running' || s === 'waiting' : a === 'resume' ? s === 'paused' : a === 'cancel' ? !TERMINAL.has(s) : s === 'failed';
const allowedTransition = (from: ActivityStatus, to: ActivityStatus): boolean =>
  from === to || (!TERMINAL.has(from) && (from === 'queued' ? to !== 'paused' : true));

export class ActivityService {
  private ready?: Promise<void>;
  private readonly now: () => number;
  constructor(private readonly docs: IDocumentDatabase, private readonly options: ActivityServiceOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  async execute<O extends ActivityOperation>(ctx: ActivityContext, operation: O, input: unknown): Promise<Results[O]> {
    if (!ctx || !ctx.tenantId || !ctx.projectId || !ctx.actorId || !['human', 'machine', 'shared'].includes(ctx.actorType)) {
      return fail('UNAUTHENTICATED', 'Validated project identity is required.', 'Authenticate and select a project.');
    }
    if (!ACTIVITY_OPERATIONS.includes(operation) || !object(input)) { return invalid('Unknown operation or invalid input.'); }
    if (input.schemaVersion !== undefined && input.schemaVersion !== 1) {
      return fail('UNSUPPORTED_VERSION', 'Unsupported Activity schema version.', 'Use schema version 1.');
    }
    const permission = activityPermissionForOperation(operation);
    await this.authorize(ctx, permission);
    if (operation === 'activity.interaction.open' && input.surface !== undefined) {
      validateActivitySurface(input.surface, ctx);
    }
    if (!this.ready) {
      this.ready = this.docs.ensureCollection(COLLECTION, { indexes: [
        { path: ['scope', 'key'], unique: true }, { path: ['scope', 'category'] }, { path: ['scope', 'sequence'] },
        { path: ['scope', 'category', 'recordId', 'sequence'] },
        { path: ['scope', 'category', 'recordType', 'parentId'] },
        { path: ['scope', 'category', 'createdSequence'] },
      ] }).catch(err => { this.ready = undefined; throw err; });
    }
    await this.ready;
    const scope = hash([ctx.tenantId, ctx.projectId]);
    const readOnly = ['activity.read', 'activity.snapshot', 'activity.children', 'activity.changes',
      'activity.subscriptions', 'activity.notifications', 'activity.reference.resolve'].includes(operation);
    // A project metadata row serializes all mutations and supplies the durable sequence and cursor key.
    const result = await this.docs.transaction(async tx => {
      let metaRow = await this.find(tx, scope, 'meta');
      if (!metaRow) {
        metaRow = await this.insert(tx, scope, 'meta', 'meta', { sequence: 0, minimum: 0, secret: randomBytes(32).toString('hex') }, 0);
      }
      const meta = metaRow.value as Meta;
      if (!readOnly) {
        const locked = await tx.updateOne<Row>(COLLECTION, { id: metaRow.id, sequence: metaRow.sequence }, { $inc: { sequence: 1 } });
        if (!locked) { return fail('CONFLICT', 'Concurrent project update.', 'Retry with the same request key.'); }
        meta.sequence = locked.sequence ?? 0;
      } else {
        meta.sequence = metaRow.sequence ?? 0;
      }
      const key = !readOnly && !['activity.interaction.pull', 'activity.control.pull'].includes(operation) ? text(input.requestKey ?? (operation === 'activity.cleanup' ? 'cleanup-' + randomUUID() : undefined), 'requestKey') : undefined;
      const idemKey = key ? 'idem:' + hash([ctx.actorId, operation, key]) : undefined;
      const inputHash = hash(input);
      if (idemKey) {
        const previous = await this.find(tx, scope, idemKey);
        if (previous) {
          const saved = previous.value as { inputHash: string; result?: unknown; expired?: boolean };
          if (saved.inputHash !== inputHash) { return fail('CONFLICT', 'Request key was used with different input.', 'Use a new request key.'); }
          if (saved.expired) { return fail('EXPIRED', 'The original result has expired.', 'Use a new request key for new work.'); }
          const result = saved.result;
          if (object(result)) {
            const id = typeof result.activityId === 'string' ? result.activityId
              : typeof result.id === 'string' && 'recordType' in result ? result.id : undefined;
            if (id) { await this.record(tx, ctx, scope, id, 'activity.read'); }
          }
          return result;
        }
      }
      const value = await this.perform(tx, ctx, scope, metaRow, meta, operation, input);
      if (idemKey) { await this.insert(tx, scope, idemKey, 'idem', { inputHash, result: value }); }
      return value;
    });
    if (operation === 'activity.reference.resolve') {
      const reference = result as ActivityReference;
      const resolution = this.options.resolveReference
        ? await this.options.resolveReference(reference, ctx)
        : { available: false, reason: 'No authorized reference handler is available.' };
      return { reference, ...resolution } as Results[O];
    }
    if (!readOnly && !['activity.interaction.pull', 'activity.control.pull'].includes(operation) && this.options.onChange) {
      try { await this.options.onChange(ctx); } catch { /* Hints never affect committed data. */ }
    }
    return result as Results[O];
  }

  private async authorize(ctx: ActivityContext, action: string, resource?: ActivityVisibleRecord): Promise<void> {
    if (!ctx.permissions?.includes(action) && !ctx.permissions?.includes('*')) {
      return fail('FORBIDDEN', 'Activity operation is not permitted.', 'Request the required project permission.');
    }
    if (this.options.authorize && !await this.options.authorize(ctx, action, resource)) {
      return fail(resource ? 'NOT_FOUND' : 'FORBIDDEN', 'Activity resource is unavailable.', 'Check project access.');
    }
  }
  private async visible(ctx: ActivityContext, record: ActivityVisibleRecord): Promise<boolean> {
    return !this.options.authorize || this.options.authorize(ctx, 'activity.read', record);
  }
  private async find(tx: IDocumentTransaction, scope: string, key: string): Promise<Row | undefined> {
    return (await tx.find<Row>(COLLECTION, { scope, key }, { limit: 1 }))[0];
  }
  private async insert(tx: IDocumentTransaction, scope: string, key: string, category: Row['category'], value: unknown, sequence?: number): Promise<Row> {
    return tx.insertOne<Row>(COLLECTION, { scope, key, category, value, ...(sequence === undefined ? {} : { sequence }) });
  }
  private async store(tx: IDocumentTransaction, scope: string, key: string, category: Row['category'], value: unknown): Promise<void> {
    const row = await this.find(tx, scope, key);
    if (row) { await tx.updateById<Row>(COLLECTION, row.id, { $set: { value } }); }
    else if (category === 'receipt' && object(value) && object(value.receipt) && typeof value.receipt.activityId === 'string') {
      await tx.insertOne<Row>(COLLECTION, { scope, key, category, value, parentId: value.receipt.activityId });
    } else { await this.insert(tx, scope, key, category, value); }
  }
  private async record(tx: IDocumentTransaction, ctx: ActivityContext, scope: string, id: string, action = 'activity.read'): Promise<ActivityVisibleRecord> {
    const row = await this.find(tx, scope, 'record:' + id);
    if (!row) { return fail('NOT_FOUND', 'Activity resource is unavailable.', 'Check its ID and project access.'); }
    const record = row.value as ActivityVisibleRecord;
    await this.authorize(ctx, 'activity.read', record);
    if (action !== 'activity.read') { await this.authorize(ctx, action, record); }
    return record;
  }
  private async saveRecord(tx: IDocumentTransaction, scope: string, meta: Meta, record: ActivityVisibleRecord, type: string): Promise<void> {
    const key = 'record:' + record.id;
    const existing = await this.find(tx, scope, key);
    const fields = {
      value: record, sequence: meta.sequence, recordId: record.id, recordType: record.recordType,
      ...(record.recordType === 'activity' && record.parentId ? { parentId: record.parentId } : {}),
      ...('status' in record ? { status: record.status } : {}),
      ...('source' in record ? { source: record.source } : {}),
    };
    if (existing) { await tx.updateById<Row>(COLLECTION, existing.id, { $set: fields }); }
    else { await tx.insertOne<Row>(COLLECTION, { scope, key, category: 'record', createdSequence: meta.sequence, ...fields }); }
    const transitionRecord = redactRecordForListing(record);
    const transition: ActivityTransition = {
      sequence: meta.sequence, recordType: record.recordType, recordId: record.id,
      ...('version' in record ? { version: record.version } : {}), type, timestamp: iso(this.now()), data: transitionRecord,
    };
    await tx.insertOne<Row>(COLLECTION, {
      scope, key: 'transition:' + meta.sequence + ':' + record.id, category: 'transition',
      value: transition, sequence: meta.sequence, recordId: record.id,
    });
  }

  private async perform(tx: IDocumentTransaction, ctx: ActivityContext, scope: string, metaRow: Row, meta: Meta, op: ActivityOperation, input: Obj): Promise<unknown> {
    const timestamp = iso(this.now());
    const owned = (record: { owner: string }) => {
      if (record.owner !== ctx.actorId) { return fail('FORBIDDEN', 'Only the owner may report this operation.', 'Use the authenticated publisher identity.'); }
    };
    const activity = async (id: unknown, permission = 'activity.read'): Promise<ActivityRecord> => {
      const record = await this.record(tx, ctx, scope, text(id, 'id'), permission);
      if (record.recordType !== 'activity') { return fail('NOT_FOUND', 'Activity is unavailable.', 'Check the activity ID.'); }
      return record;
    };
    const interaction = async (id: unknown, permission = 'activity.read'): Promise<ActivityInteraction> => {
      const record = await this.record(tx, ctx, scope, text(id, 'id'), permission);
      if (record.recordType !== 'interaction') { return fail('NOT_FOUND', 'Request is unavailable.', 'Check the request ID.'); }
      await activity(record.activityId);
      return record;
    };
    const conflictVersion = (actual: number) => fail('CONFLICT', 'The record has changed.', 'Read the current record and retry.', { currentVersion: actual });
    const checkVersion = (actual: number) => {
      if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== actual) { conflictVersion(actual); }
    };
    const refs = (value: unknown): ActivityReference[] => {
      if (value === undefined) { return []; }
      if (!Array.isArray(value) || value.length > 100) { return invalid('references must be a bounded array.'); }
      return value.map(v => {
        if (!object(v)) { return invalid('Invalid reference.'); }
        const label = text(v.label, 'label');
        if (object(v.entityRef) && v.artifactId === undefined) {
          return { label, entityRef: { kind: text(v.entityRef.kind, 'kind'), id: text(v.entityRef.id, 'id') } };
        }
        if (v.entityRef === undefined && typeof v.artifactId === 'string') { return { label, artifactId: text(v.artifactId, 'artifactId') }; }
        return invalid('Reference must contain exactly one entityRef or artifactId.');
      });
    };
    const actions = (value: unknown): ActivityAction[] => {
      if (value === undefined) { return []; }
      if (!Array.isArray(value) || value.some(v => !ACTIONS.includes(v))) { return invalid('Invalid supported actions.'); }
      return [...new Set(value as ActivityAction[])];
    };
    const makeActivity = async (source: string, title: string, parent?: ActivityRecord, supportedActions: ActivityAction[] = [], extra?: { freshnessInterval?: number; references: ActivityReference[] }): Promise<ActivityRecord> => {
      const id = prefix('act');
      const record: ActivityRecord = {
        recordType: 'activity', id, schemaVersion: 1, source, owner: ctx.actorId,
        ...(parent ? { parentId: parent.id } : {}), rootId: parent?.rootId ?? id, title,
        status: 'running', startedAt: timestamp, updatedAt: timestamp, version: 1, references: extra?.references ?? [], supportedActions,
        ...(extra?.freshnessInterval === undefined ? {} : { freshnessInterval: extra.freshnessInterval }),
      };
      await this.saveRecord(tx, scope, meta, record, 'activity.created');
      return record;
    };
    switch (op) {
      case 'activity.create': {
        const parent = input.parentId === undefined ? undefined : await activity(input.parentId, 'activity.publish');
        if (input.freshnessInterval !== undefined && (typeof input.freshnessInterval !== 'number' || input.freshnessInterval <= 0 || !Number.isFinite(input.freshnessInterval))) { return invalid('freshnessInterval must be positive milliseconds.'); }
        const record = await makeActivity(text(input.source, 'source'), text(input.title, 'title'), parent, actions(input.actions), {
          freshnessInterval: input.freshnessInterval as number | undefined, references: refs(input.references),
        });
        return record;
      }
      case 'activity.update': {
        const record = await activity(input.id, 'activity.update');
        owned(record);
        checkVersion(record.version);
        if (!object(input.patch)) { return invalid('patch must be an object.'); }
        const patch = input.patch;
        const allowed = ['status', 'progress', 'summary', 'outcome', 'references', 'freshnessInterval', 'actions', 'title'];
        if (Object.keys(patch).some(k => !allowed.includes(k))) { return invalid('Patch contains immutable or unknown fields.'); }
        const previous = record.status;
        if (patch.status !== undefined) {
          if (!STATUSES.has(patch.status as ActivityStatus)) { return invalid('Invalid activity status.'); }
          const status = patch.status as ActivityStatus;
          if (!allowedTransition(previous, status)) { return fail('CONFLICT', 'Status transition is not permitted.', 'Create a linked attempt for a retry.'); }
          record.status = status;
          if (TERMINAL.has(status) && !record.endedAt) { record.endedAt = timestamp; }
        }
        if (!TERMINAL.has(previous) && TERMINAL.has(record.status)) {
          await this.expireOpenInteractionsForTree(tx, scope, meta, record.id);
        }
        if (patch.title !== undefined) { record.title = text(patch.title, 'title'); }
        if (patch.summary !== undefined) { record.summary = text(patch.summary, 'summary'); }
        if (patch.outcome !== undefined) { record.outcome = text(patch.outcome, 'outcome'); }
        if (patch.references !== undefined) { record.references = refs(patch.references); }
        if (patch.actions !== undefined) { record.supportedActions = actions(patch.actions); }
        if (patch.freshnessInterval !== undefined) {
          if (typeof patch.freshnessInterval !== 'number' || !Number.isFinite(patch.freshnessInterval) || patch.freshnessInterval <= 0) { return invalid('Invalid freshnessInterval.'); }
          record.freshnessInterval = patch.freshnessInterval;
        }
        if (patch.progress !== undefined) {
          if (!object(patch.progress)) { return invalid('progress must be an object.'); }
          const p = patch.progress;
          if ((p.completed !== undefined && (typeof p.completed !== 'number' || !Number.isFinite(p.completed) || p.completed < 0)) ||
              (p.total !== undefined && (typeof p.total !== 'number' || !Number.isFinite(p.total) || p.total <= 0)) ||
              (typeof p.completed === 'number' && typeof p.total === 'number' && p.completed > p.total)) { return invalid('Invalid progress values.'); }
          record.progress = {
            ...(p.message === undefined ? {} : { message: text(p.message, 'message') }),
            ...(p.unit === undefined ? {} : { unit: text(p.unit, 'unit') }),
            ...(typeof p.completed === 'number' ? { completed: p.completed } : {}),
            ...(typeof p.total === 'number' ? { total: p.total } : {}),
          };
        }
        record.version += 1;
        record.updatedAt = timestamp;
        await this.saveRecord(tx, scope, meta, record, previous === record.status ? 'activity.updated' : 'activity.' + record.status);
        if (previous !== record.status) { await this.notify(tx, scope, record, 'activity.' + record.status); }
        return record;
      }
      case 'activity.event.publish': {
        const parent = input.activityId === undefined ? undefined : await activity(input.activityId, 'activity.publish');
        const event: ActivityEvent = {
          recordType: 'event', id: prefix('evt'), schemaVersion: 1, source: text(input.source, 'source'), owner: ctx.actorId,
          type: text(input.type, 'type'), summary: text(input.summary, 'summary'), occurredAt: timestamp,
          references: refs(input.references), ...(parent ? { activityId: parent.id } : {}),
        };
        await this.saveRecord(tx, scope, meta, event, 'event.published');
        return event;
      }
      case 'activity.interaction.open': {
        const parent = await activity(input.activityId, 'activity.publish');
        owned(parent);
        if (TERMINAL.has(parent.status)) { return fail('CONFLICT', 'Activity has ended.', 'Open requests on active work.'); }
        if (!['choice', 'form', 'text', 'acknowledgement'].includes(String(input.kind)) || !object(input.inputSchema)) { return invalid('Invalid interaction kind or schema.'); }
        this.validateSchema(input.inputSchema);
        if (input.choices !== undefined && (!Array.isArray(input.choices) || !input.choices.length || input.choices.length > 100)) { return invalid('Invalid choices.'); }
        if (input.kind === 'choice' && !Array.isArray(input.choices)) { return invalid('Choice requests require choices.'); }
        if (input.expiresAt !== undefined && (typeof input.expiresAt !== 'string' || !Number.isFinite(Date.parse(input.expiresAt)) || Date.parse(input.expiresAt) <= this.now())) { return invalid('Expiry must be a future timestamp.'); }
        const surface = input.surface === undefined ? undefined : validateActivitySurface(input.surface, ctx);
        const request: ActivityInteraction = {
          recordType: 'interaction', id: prefix('req'), schemaVersion: 1, activityId: parent.id, owner: ctx.actorId,
          kind: input.kind as ActivityInteractionKind, prompt: text(input.prompt, 'prompt'), inputSchema: input.inputSchema,
          ...(Array.isArray(input.choices) ? { choices: input.choices } : {}),
          ...(typeof input.expiresAt === 'string' ? { expiresAt: iso(Date.parse(input.expiresAt)) } : {}),
          ...(input.operatorOnly === true ? { operatorOnly: true } : {}),
          ...(input.humanOnly === true ? { humanOnly: true } : {}),
          ...(surface ? { surface } : {}),
          status: 'open', version: 1,
        };
        await this.saveRecord(tx, scope, meta, request, 'interaction.opened');
        await this.notify(tx, scope, parent, 'interaction.opened', request.id);
        return request;
      }
      case 'activity.interaction.answer': {
        const request = await interaction(input.id, 'activity.answer');
        if (request.humanOnly && ctx.actorType !== 'human') { return fail('FORBIDDEN', 'A verified human identity is required.', 'Sign in as an authorized human.'); }
        if (request.operatorOnly && ctx.actorType !== 'human' && !ctx.localOperator) {
          return fail('FORBIDDEN', 'An operator decision is required.', 'Answer in Studio.');
        }
        if (request.status !== 'open') { return fail('CONFLICT', 'Request has already been resolved.', 'Read its current state.'); }
        checkVersion(request.version);
        if (await this.hasTerminalAncestor(tx, scope, request.activityId)) {
          return fail('CONFLICT', 'Activity is already terminal.', 'Read its current state.');
        }
        if (request.expiresAt && Date.parse(request.expiresAt) <= this.now()) {
          request.status = 'expired'; request.version++;
          await this.saveRecord(tx, scope, meta, request, 'interaction.expired');
          // Return a structured error after committing expiry on the next read.
          return fail('EXPIRED', 'Request has expired.', 'Ask the owner to open a new request.');
        }
        if (this.options.ownerAvailable && !await this.options.ownerAvailable(request.owner, ctx)) {
          return fail('UNAVAILABLE', 'Request owner is unavailable.', 'Wait for the owner to reconnect.');
        }
        this.validateAnswer(request, input.answer);
        request.status = 'accepted'; request.version++;
        await this.saveRecord(tx, scope, meta, request, 'interaction.accepted');
        const receipt: ActivityReceipt = {
          id: prefix('receipt'), activityId: request.activityId, interactionId: request.id, status: 'pending', version: 1, createdAt: timestamp,
        };
        await this.store(tx, scope, 'receipt:' + request.id, 'receipt', { receipt, owner: request.owner, answer: input.answer, actor: ctx.actorId } satisfies ReceiptData);
        await this.audit(tx, scope, ctx, request.id, 'interaction.answer', 'accepted');
        return receipt;
      }
      default: return this.other(tx, ctx, scope, metaRow, meta, op, input, timestamp, activity, interaction, owned, checkVersion);
    }
  }

  private validateSchema(schema: Obj, depth = 0): void {
    if (depth > 8) { return invalid('Interaction schema is too deeply nested.'); }
    const allowed = ['type', 'properties', 'required', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'description', 'title', 'additionalProperties'];
    if (Object.keys(schema).some(key => !allowed.includes(key))) { return invalid('Unsupported interaction schema keyword.'); }
    if (schema.type !== undefined && !['string', 'boolean', 'number', 'integer', 'object'].includes(String(schema.type))) { return invalid('Unsupported interaction schema type.'); }
    if (schema.properties !== undefined) {
      if (!object(schema.properties) || Object.keys(schema.properties).length > 100) { return invalid('Invalid schema properties.'); }
      for (const nested of Object.values(schema.properties)) {
        if (!object(nested)) { return invalid('Invalid property schema.'); }
        this.validateSchema(nested, depth + 1);
      }
    }
    if (schema.required !== undefined && (!Array.isArray(schema.required) ||
        schema.required.some(key => typeof key !== 'string' || !object(schema.properties) || !(key in schema.properties)))) { return invalid('Invalid required fields.'); }
    if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length || schema.enum.length > 100)) { return invalid('Invalid schema enum.'); }
    for (const key of ['minLength', 'maxLength', 'minimum', 'maximum']) {
      if (schema[key] !== undefined && (typeof schema[key] !== 'number' || !Number.isFinite(schema[key]))) { return invalid('Invalid schema constraint.'); }
    }
    if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') { return invalid('Invalid additionalProperties.'); }
  }

  private validateAnswer(request: ActivityInteraction, answer: unknown): void {
    const bad = (message: string): never => fail('INVALID_INPUT', message, 'Correct the answer and submit it again.');
    if (request.kind === 'choice' && !request.choices?.some(c => stable(c) === stable(answer))) { return bad('Choose a permitted option.'); }
    const validate = (schema: Obj, value: unknown, path: string): void => {
      if (schema.type === 'string' && typeof value !== 'string') { return bad(path + ' must be text.'); }
      if (schema.type === 'boolean' && typeof value !== 'boolean') { return bad(path + ' must be a boolean.'); }
      if (schema.type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) { return bad(path + ' must be a number.'); }
      if (schema.type === 'integer' && !Number.isInteger(value)) { return bad(path + ' must be an integer.'); }
      if (schema.type === 'object' && !object(value)) { return bad(path + ' must be an object.'); }
      if (schema.type !== undefined && !['string', 'boolean', 'number', 'integer', 'object'].includes(String(schema.type))) { return bad('Unsupported schema type.'); }
      if (Array.isArray(schema.enum) && !schema.enum.some(v => stable(v) === stable(value))) { return bad(path + ' must be a permitted value.'); }
      if (typeof value === 'string') {
        if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) { return bad(path + ' is required or too short.'); }
        if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) { return bad(path + ' is too long.'); }
      }
      if (typeof value === 'number') {
        if (typeof schema.minimum === 'number' && value < schema.minimum) { return bad(path + ' is too small.'); }
        if (typeof schema.maximum === 'number' && value > schema.maximum) { return bad(path + ' is too large.'); }
      }
      if (object(value)) {
        const properties = object(schema.properties) ? schema.properties : {};
        if (schema.additionalProperties === false && Object.keys(value).some(key => !(key in properties))) { return bad(path + ' contains unknown fields.'); }
        if (Array.isArray(schema.required)) {
          for (const key of schema.required) {
            if (typeof key !== 'string' || value[key] === undefined || value[key] === null || (typeof value[key] === 'string' && !value[key].trim())) { return bad(path + '.' + String(key) + ' is required.'); }
          }
        }
        for (const [key, nested] of Object.entries(properties)) {
          if (value[key] !== undefined && object(nested)) { validate(nested, value[key], path + '.' + key); }
        }
      }
    };
    if (answer === undefined || answer === null) { return bad('An answer is required.'); }
    if (request.kind === 'text' && (typeof answer !== 'string' || !answer.trim())) { return bad('Text is required.'); }
    if (request.kind === 'form' && !object(answer)) { return bad('A form object is required.'); }
    if (request.kind === 'acknowledgement' && typeof answer !== 'boolean') { return bad('A boolean acknowledgement is required.'); }
    validate(request.inputSchema, answer, 'answer');
  }

  private async hasTerminalAncestor(tx: IDocumentTransaction, scope: string, activityId: string): Promise<boolean> {
    const visited = new Set<string>();
    let currentId: string | undefined = activityId;
    while (currentId && !visited.has(currentId)) {
      visited.add(currentId);
      const row = await this.find(tx, scope, 'record:' + currentId);
      if (!row) { return false; }
      const record = row.value as ActivityVisibleRecord;
      if (record.recordType !== 'activity') { return false; }
      if (TERMINAL.has(record.status)) { return true; }
      currentId = record.parentId;
    }
    return false;
  }
  private async expireOpenInteractionsForTree(tx: IDocumentTransaction, scope: string, meta: Meta, rootActivityId: string): Promise<void> {
    const affectedIds = new Set<string>([rootActivityId]);
    const activities = await tx.find<Row>(COLLECTION, { scope, category: 'record', recordType: 'activity' });
    let added = true;
    while (added) {
      added = false;
      for (const row of activities) {
        const record = row.value as ActivityRecord;
        if (record.parentId && affectedIds.has(record.parentId) && !affectedIds.has(record.id)) {
          affectedIds.add(record.id);
          added = true;
        }
      }
    }
    const requests = await tx.find<Row>(COLLECTION, { scope, category: 'record', recordType: 'interaction' });
    for (const row of requests) {
      const request = row.value as ActivityInteraction;
      if (!affectedIds.has(request.activityId) || request.status !== 'open') { continue; }
      request.status = 'expired';
      request.version++;
      await this.saveRecord(tx, scope, meta, request, 'interaction.expired');
    }
  }
  private async audit(tx: IDocumentTransaction, scope: string, ctx: ActivityContext, id: string, action: string, outcome: string): Promise<void> {
    await this.insert(tx, scope, 'audit:' + randomUUID(), 'audit', { actorId: ctx.actorId, recordId: id, action, outcome, timestamp: iso(this.now()) });
  }
  private async notify(tx: IDocumentTransaction, scope: string, record: ActivityRecord, type: string, interactionId?: string): Promise<void> {
    const rows = await tx.find<Row>(COLLECTION, { scope, category: 'subscription' });
    for (const row of rows) {
      const sub = row.value as Subscription;
      if (!sub.subscribed || sub.id !== record.id) { continue; }
      const notification: ActivityNotification = {
        id: prefix('notification'), activityId: record.id, ...(interactionId ? { interactionId } : {}), type, createdAt: iso(this.now()),
      };
      await this.insert(tx, scope, 'notification:' + notification.id, 'notification', { actor: sub.actor, notification });
    }
  }
  private present(record: ActivityVisibleRecord): ActivityVisibleRecord {
    if (record.recordType === 'activity' && record.freshnessInterval) {
      return { ...record, stale: !TERMINAL.has(record.status) && this.now() - Date.parse(record.updatedAt) > record.freshnessInterval };
    }
    if (record.recordType === 'interaction' && record.status === 'open' && record.expiresAt && Date.parse(record.expiresAt) <= this.now()) {
      return { ...record, status: 'expired' };
    }
    return record;
  }
  private sign(meta: Meta, token: Token): string {
    const payload = Buffer.from(JSON.stringify(token)).toString('base64url');
    return payload + '.' + createHmac('sha256', meta.secret).update(payload).digest('base64url');
  }
  private decode(meta: Meta, raw: unknown, purpose: string, binding: string): Token {
    if (typeof raw !== 'string' || raw.length > 16384) { return fail('RESYNC_REQUIRED', 'Invalid or expired cursor.', 'Read a fresh snapshot.'); }
    const [payload, signature, extra] = raw.split('.');
    const expected = createHmac('sha256', meta.secret).update(payload ?? '').digest();
    let actual: Buffer;
    try { actual = Buffer.from(signature ?? '', 'base64url'); } catch { actual = Buffer.alloc(0); }
    if (!payload || !signature || extra || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return fail('RESYNC_REQUIRED', 'Invalid or expired cursor.', 'Read a fresh snapshot.');
    }
    let token: Token;
    try { token = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Token; }
    catch { return fail('RESYNC_REQUIRED', 'Invalid cursor.', 'Read a fresh snapshot.'); }
    if (token.purpose !== purpose || token.binding !== binding || token.boundary < meta.minimum || token.boundary > meta.sequence) {
      return fail('RESYNC_REQUIRED', 'Cursor is unavailable in this scope.', 'Read a fresh snapshot.');
    }
    return token;
  }
  private pageSize(value: unknown): number {
    if (value === undefined) { return 50; }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 200) { return invalid('pageSize must be between 1 and 200.'); }
    return value;
  }
  private async recordAt(tx: IDocumentTransaction, scope: string, row: Row, boundary: number): Promise<ActivityVisibleRecord | undefined> {
    if ((row.sequence ?? 0) <= boundary) { return row.value as ActivityVisibleRecord; }
    const previous = await tx.find<Row>(COLLECTION, {
      scope, category: 'transition', recordId: row.recordId, sequence: { $lte: boundary },
    }, { sort: { sequence: -1 }, limit: 1 });
    const data = (previous[0]?.value as ActivityTransition | undefined)?.data;
    return data && !('removed' in data) ? data : undefined;
  }
  private matches(record: ActivityVisibleRecord, filter: unknown): boolean {
    if (!object(filter)) { return true; }
    const f = object(filter.filters) ? filter.filters : {};
    const view = filter.view;
    if (view === 'live' && (record.recordType !== 'activity' || TERMINAL.has(record.status))) { return false; }
    if (view === 'inbox' && (record.recordType !== 'interaction' || (record.status !== 'open' || (!!record.expiresAt && Date.parse(record.expiresAt) <= this.now())))) { return false; }
    if (view === 'history' && !(record.recordType === 'event' || (record.recordType === 'activity' && TERMINAL.has(record.status)))) { return false; }
    if (filter.parentId !== undefined && (record.recordType !== 'activity' || record.parentId !== filter.parentId)) { return false; }
    if (f.source !== undefined && (!('source' in record) || record.source !== f.source)) { return false; }
    if (f.outcome !== undefined && (record.recordType !== 'activity' || record.outcome !== f.outcome)) { return false; }
    if (f.status !== undefined && (record.recordType !== 'activity' || record.status !== f.status)) { return false; }
    if (f.title !== undefined && (record.recordType !== 'activity' || !record.title.toLowerCase().includes(String(f.title).toLowerCase()))) { return false; }
    const date = record.recordType === 'activity' ? record.startedAt : record.recordType === 'event' ? record.occurredAt : undefined;
    if (f.from !== undefined && (!date || date < String(f.from))) { return false; }
    if (f.to !== undefined && (!date || date > String(f.to))) { return false; }
    return true;
  }
  private async accessible(ctx: ActivityContext, tx: IDocumentTransaction, scope: string, record: ActivityVisibleRecord): Promise<boolean> {
    const row = await this.find(tx, scope, 'record:' + record.id);
    if (!row || !await this.visible(ctx, row.value as ActivityVisibleRecord)) { return false; }
    if (record.recordType === 'interaction') {
      const parent = await this.find(tx, scope, 'record:' + record.activityId);
      return !!parent && this.visible(ctx, parent.value as ActivityVisibleRecord);
    }
    return true;
  }
  private async fingerprint(ctx: ActivityContext, tx: IDocumentTransaction, scope: string, boundary: number): Promise<string> {
    if (!this.options.authorize) { return 'project-access'; }
    const ids: string[] = [];
    let skip = 0;
    for (;;) {
      const rows = await tx.find<Row>(COLLECTION, { scope, category: 'record' }, { sort: { key: 1 }, limit: 200, skip });
      for (const row of rows) {
        const record = await this.recordAt(tx, scope, row, boundary);
        if (record && await this.accessible(ctx, tx, scope, record)) { ids.push(record.id); }
      }
      if (rows.length < 200) { break; }
      skip += rows.length;
    }
    return hash(ids);
  }

  private async other(
    tx: IDocumentTransaction, ctx: ActivityContext, scope: string, metaRow: Row, meta: Meta, op: ActivityOperation,
    input: Obj, timestamp: string,
    activity: (id: unknown, permission?: string) => Promise<ActivityRecord>,
    _interaction: (id: unknown, permission?: string) => Promise<ActivityInteraction>,
    owned: (record: { owner: string }) => void, checkVersion: (actual: number) => void,
  ): Promise<unknown> {
    const binding = hash([scope, ctx.actorId, ctx.actorType, ctx.localOperator, [...(ctx.permissions ?? [])].sort(), ctx.authorizationVersion]);
    const size = () => this.pageSize(input.pageSize);
    const descriptors = (record: ActivityRecord): Promise<ActivityActionDescriptor[]> => (async () => {
      const result: ActivityActionDescriptor[] = [];
      const pending = await tx.find<Row>(COLLECTION, { scope, category: 'receipt', parentId: record.id });
      for (const action of record.supportedActions) {
        const permitted = !!(ctx.permissions?.includes('*') || ctx.permissions?.includes('activity.control')) &&
          (!this.options.authorize || await this.options.authorize(ctx, 'activity.control', record));
        const available = !this.options.ownerAvailable || await this.options.ownerAvailable(record.owner, ctx);
        const outstanding = pending.some(row => {
          const receipt = (row.value as ReceiptData).receipt;
          return !!receipt.action && ['pending', 'uncertain', 'delivered'].includes(receipt.status);
        });
        if (canAction(record.status, action) && permitted && available && !outstanding) { result.push({ action, enabled: true }); }
        else { result.push({ action, enabled: false, reason: !available ? 'Owner is unavailable.' : !permitted ? 'Permission required.' : outstanding ? 'Command is awaiting owner acknowledgement.' : 'Action is unavailable in this state.' }); }
      }
      return result;
    })();
    switch (op) {
      case 'activity.read': {
        const record = this.present(await this.record(tx, ctx, scope, text(input.id, 'id')));
        if (record.recordType === 'interaction') { await activity(record.activityId); }
        if (record.recordType === 'interaction') {
          const permitted = !!(ctx.permissions?.includes('*') || ctx.permissions?.includes('activity.answer')) &&
            (!this.options.authorize || await this.options.authorize(ctx, 'activity.answer', record));
          const available = !this.options.ownerAvailable || await this.options.ownerAvailable(record.owner, ctx);
          const reason = record.status !== 'open' ? 'Request has been resolved or expired.'
            : record.humanOnly && ctx.actorType !== 'human' ? 'A verified human identity is required.'
            : record.operatorOnly && ctx.actorType !== 'human' && !ctx.localOperator ? 'An operator decision is required.'
            : !permitted ? 'Permission required.' : !available ? 'Owner is unavailable.' : undefined;
          const visibleRecord = reason ? redactRecordForListing(record) : record;
          return { record: visibleRecord, actions: [], interactionAction: reason ? { enabled: false, reason } : { enabled: true } };
        }
        if (record.recordType === 'activity') {
          const rows = await tx.find<Row>(COLLECTION, { scope, category: 'receipt', parentId: record.id });
          const commands = rows.map(row => (row.value as ReceiptData).receipt).filter(receipt => !!receipt.action);
          const lastControl = commands.at(-1);
          return { record, actions: await descriptors(record), ...(lastControl ? { lastControl } : {}) };
        }
        return { record, actions: [] };
      }
      case 'activity.snapshot':
      case 'activity.children': {
        const child = op === 'activity.children';
        let filter: Obj;
        if (child) {
          const parent = await activity(input.parentId);
          filter = { parentId: parent.id };
        } else {
          if (!['live', 'inbox', 'history'].includes(String(input.view))) { return invalid('Invalid view.'); }
          if (input.filters !== undefined && !object(input.filters)) { return invalid('Invalid filters.'); }
          filter = { view: input.view, ...(input.filters ? { filters: input.filters } : {}) };
        }
        const filterBinding = hash([binding, op, filter]);
        const token = input.pageToken === undefined ? undefined : this.decode(meta, input.pageToken, 'page', filterBinding);
        const boundary = token?.boundary ?? meta.sequence;
        if (token && token.fingerprint !== await this.fingerprint(ctx, tx, scope, boundary)) {
          return fail('RESYNC_REQUIRED', 'Authorization changed.', 'Read a fresh snapshot.');
        }
        const records: ActivityVisibleRecord[] = [];
        const offset = token?.offset ?? 0;
        const pageSize = size();
        let skipped = 0;
        let count = 0;
        let scanOffset = 0;
        let hasMore = false;
        const base = child
          ? { scope, category: 'record' as const, recordType: 'activity' as const, parentId: String(filter.parentId) }
          : { scope, category: 'record' as const, recordType: (filter.view === 'inbox' ? 'interaction' : filter.view === 'live' ? 'activity' : { $in: ['activity', 'event'] }) as Row['recordType'] | { $in: Array<Row['recordType']> } };
        for (;;) {
          const rows = await tx.find<Row>(COLLECTION, base, { sort: { createdSequence: child ? 1 : -1, key: 1 }, limit: 200, skip: scanOffset });
          for (const row of rows) {
            const record = await this.recordAt(tx, scope, row, boundary);
            if (!record || !this.matches(record, filter) || !await this.accessible(ctx, tx, scope, record)) { continue; }
            count++;
            if (skipped < offset) { skipped++; continue; }
            if (records.length < pageSize) { records.push(redactRecordForListing(this.present(record))); }
            else { hasMore = true; if (!child) { break; } }
          }
          if ((!child && hasMore) || rows.length < 200) { break; }
          scanOffset += rows.length;
        }
        const page = records;
        const nextPageToken = hasMore
          ? this.sign(meta, { purpose: 'page', binding: filterBinding, boundary, offset: offset + page.length, fingerprint: await this.fingerprint(ctx, tx, scope, boundary) }) : undefined;
        if (child) { return { records: page, count, ...(nextPageToken ? { nextPageToken } : {}) }; }
        const cursor = this.sign(meta, { purpose: 'changes', binding, boundary, offset: 0, filter, fingerprint: await this.fingerprint(ctx, tx, scope, boundary) });
        return { records: page, cursor, ...(nextPageToken ? { nextPageToken } : {}) };
      }
      case 'activity.changes': {
        const token = this.decode(meta, input.cursor, 'changes', binding);
        if (token.fingerprint !== await this.fingerprint(ctx, tx, scope, token.boundary)) {
          return fail('RESYNC_REQUIRED', 'Authorization changed.', 'Read a fresh snapshot.');
        }
        const limit = size();
        const rows = await tx.find<Row>(COLLECTION, {
          scope, category: 'transition', sequence: { $gt: token.boundary },
        }, { sort: { sequence: 1 }, limit: limit + 1 });
        const more = rows.length > limit;
        const batch = rows.slice(0, limit).map(row => row.value as ActivityTransition);
        const transitions: ActivityTransition[] = [];
        for (const transition of batch) {
          const priorRows = await tx.find<Row>(COLLECTION, {
            scope, category: 'transition', recordId: transition.recordId, sequence: { $lt: transition.sequence },
          }, { sort: { sequence: -1 }, limit: 1 });
          const prior = (priorRows[0]?.value as ActivityTransition | undefined)?.data;
          const old = prior && !('removed' in prior) ? prior : undefined;
          const record = 'removed' in transition.data ? old : transition.data;
          if (!record || !await this.accessible(ctx, tx, scope, record)) { continue; }
          const was = !!old && this.matches(old, token.filter);
          const is = !('removed' in transition.data) && this.matches(transition.data, token.filter);
          if (is) { transitions.push({ ...transition, data: redactRecordForListing(this.present(transition.data as ActivityVisibleRecord)) }); }
          else if (was) { transitions.push({ ...transition, data: { id: transition.recordId, removed: true } }); }
        }
        const boundary = more ? batch[batch.length - 1]!.sequence : meta.sequence;
        const cursor = this.sign(meta, { ...token, boundary, fingerprint: await this.fingerprint(ctx, tx, scope, boundary) });
        return { transitions, cursor, more };
      }
      case 'activity.control': {
        const record = await activity(input.id, 'activity.control');
        checkVersion(record.version);
        const action = input.action as ActivityAction;
        if (!ACTIONS.includes(action) || !record.supportedActions.includes(action) || !canAction(record.status, action)) {
          return fail('CONFLICT', 'Control action is unsupported in this state.', 'Read the available actions.');
        }
        if (this.options.ownerAvailable && !await this.options.ownerAvailable(record.owner, ctx)) {
          return fail('UNAVAILABLE', 'Owner is unavailable.', 'Wait for the owner to reconnect.');
        }
        const commands = await tx.find<Row>(COLLECTION, { scope, category: 'receipt', parentId: record.id });
        if (commands.some(row => {
          const data = row.value as ReceiptData;
          return !!data.receipt.action && data.receipt.activityId === record.id && ['pending', 'uncertain', 'delivered'].includes(data.receipt.status);
        })) { return fail('CONFLICT', 'A command is already pending.', 'Wait for the owner to reconcile the pending command.'); }
        const receipt: ActivityReceipt = { id: prefix('command'), activityId: record.id, action, status: 'pending', version: 1, createdAt: timestamp };
        await this.store(tx, scope, 'command:' + receipt.id, 'receipt', { receipt, owner: record.owner, actor: ctx.actorId } satisfies ReceiptData);
        await this.audit(tx, scope, ctx, record.id, 'activity.control', 'pending');
        return receipt;
      }
      case 'activity.control.acknowledge':
      case 'activity.interaction.acknowledge': {
        const id = text(input.id, 'id');
        let row: Row | undefined;
        if (op === 'activity.control.acknowledge') { row = await this.find(tx, scope, 'command:' + id); }
        else {
          row = await this.find(tx, scope, 'receipt:' + id);
          if (!row) {
            const receipts = await tx.find<Row>(COLLECTION, { scope, category: 'receipt' });
            row = receipts.find(r => {
              const candidate = (r.value as ReceiptData).receipt;
              return Boolean(candidate.interactionId) && candidate.id === id;
            });
          }
        }
        if (!row) { return fail('NOT_FOUND', 'Receipt is unavailable.', 'Check the receipt ID.'); }
        const data = row.value as ReceiptData;
        owned(data);
        await activity(data.receipt.activityId, 'activity.update');
        if (!['delivered', 'uncertain', 'rejected', 'acknowledged'].includes(String(input.outcome))) { return invalid('Invalid delivery outcome.'); }
        if (['acknowledged', 'rejected'].includes(data.receipt.status)) { return fail('CONFLICT', 'Receipt is already resolved.', 'Read the receipt.'); }
        const outcome = input.outcome as ActivityReceipt['status'];
        if (op === 'activity.control.acknowledge' && outcome === 'acknowledged') {
          const record = await activity(data.receipt.activityId, 'activity.update');
          const action = data.receipt.action!;
          if (action === 'retry') {
            if (input.attemptId !== undefined) {
              const attempt = await activity(input.attemptId, 'activity.update');
              owned(attempt);
              if (attempt.parentId !== record.id || attempt.id === record.id) {
                return fail('CONFLICT', 'Retry requires a linked owner-published attempt.', 'Publish the real attempt before acknowledging.');
              }
              data.receipt.attemptId = attempt.id;
            } else {
              if (!canAction(record.status, action)) { return fail('CONFLICT', 'Activity state changed.', 'Reconcile the command with the current state.'); }
              const attempt: ActivityRecord = { ...record, id: prefix('act'), parentId: record.id, status: 'running', version: 1, startedAt: timestamp, updatedAt: timestamp };
              delete attempt.endedAt;
              delete attempt.outcome;
              delete attempt.progress;
              data.receipt.attemptId = attempt.id;
              await this.saveRecord(tx, scope, meta, attempt, 'activity.created');
            }
          } else {
            const expected = action === 'pause' ? 'paused' : action === 'resume' ? 'running' : 'cancelled';
            if (record.status !== expected) {
              if (!canAction(record.status, action)) { return fail('CONFLICT', 'Activity state changed.', 'Reconcile the command with the current state.'); }
              record.status = expected;
              record.version++;
              record.updatedAt = timestamp;
              if (TERMINAL.has(record.status)) { record.endedAt = timestamp; }
              await this.saveRecord(tx, scope, meta, record, 'activity.' + record.status);
              if (TERMINAL.has(record.status)) {
                await this.expireOpenInteractionsForTree(tx, scope, meta, record.id);
              }
              await this.notify(tx, scope, record, 'activity.' + record.status);
            }
          }
        }
        data.receipt.status = outcome;
        if (outcome === 'acknowledged' || outcome === 'rejected') { delete data.answer; }
        data.receipt.version++;
        await tx.updateById<Row>(COLLECTION, row.id, { $set: { value: data } });
        await this.audit(tx, scope, ctx, data.receipt.interactionId ?? data.receipt.activityId, op, outcome);
        return data.receipt;
      }
      case 'activity.control.pull':
      case 'activity.interaction.pull': {
        const id = input.id === undefined ? undefined : text(input.id, 'id');
        const rows = await tx.find<Row>(COLLECTION, { scope, category: 'receipt' });
        const pageBinding = hash([binding, op, id]);
        const token = input.pageToken === undefined ? undefined : this.decode(meta, input.pageToken, op, pageBinding);
        const eligible: Row[] = [];
        for (const row of rows) {
          const data = row.value as ReceiptData;
          const isControl = op === 'activity.control.pull';
          const targetId = isControl ? (data.receipt.action ? data.receipt.id : undefined) : data.receipt.interactionId;
          if (data.owner !== ctx.actorId || !targetId || (id && targetId !== id)) { continue; }
          if (!['pending', 'uncertain', 'delivered'].includes(data.receipt.status)) { continue; }
          await activity(data.receipt.activityId, 'activity.update');
          eligible.push(row);
        }
        const offset = token?.offset ?? 0;
        const selected = eligible.slice(offset, offset + size());
        const records: Array<ActivityReceipt & { answer: unknown; actorId?: string }> = [];
        for (const row of selected) {
          const data = row.value as ReceiptData;
          const original = { ...data.receipt };
          if (!data.dispatched) {
            data.dispatched = true;
            data.receipt.status = 'uncertain';
            data.receipt.version++;
            await tx.updateById<Row>(COLLECTION, row.id, { $set: { value: data } });
          }
          records.push({ ...original, answer: data.answer, actorId: data.actor });
        }
        const nextPageToken = offset + selected.length < eligible.length
          ? this.sign(meta, { purpose: op, binding: pageBinding, boundary: meta.sequence, offset: offset + selected.length }) : undefined;
        return { records, ...(nextPageToken ? { nextPageToken } : {}) };
      }
      case 'activity.subscribe':
      case 'activity.unsubscribe': {
        const record = await activity(input.id);
        const subscribed = op === 'activity.subscribe';
        const value: Subscription = { id: record.id, actor: ctx.actorId, subscribed };
        await this.store(tx, scope, 'subscription:' + hash([ctx.actorId, record.id]), 'subscription', value);
        return { id: record.id, subscribed };
      }
      case 'activity.subscriptions':
      case 'activity.notifications': {
        const category = op === 'activity.subscriptions' ? 'subscription' : 'notification';
        const pageBinding = hash([binding, op]);
        const token = input.pageToken === undefined ? undefined : this.decode(meta, input.pageToken, op, pageBinding);
        const rows = await tx.find<Row>(COLLECTION, { scope, category });
        const values: Array<ActivityNotification | { id: string; subscribed: boolean }> = [];
        for (const row of rows) {
          if (category === 'subscription') {
            const sub = row.value as Subscription;
            if (sub.actor !== ctx.actorId || !sub.subscribed) { continue; }
            const record = await this.find(tx, scope, 'record:' + sub.id);
            if (record && await this.visible(ctx, record.value as ActivityVisibleRecord)) { values.push({ id: sub.id, subscribed: true }); }
          } else {
            const item = row.value as { actor: string; notification: ActivityNotification };
            if (item.actor !== ctx.actorId) { continue; }
            const record = await this.find(tx, scope, 'record:' + item.notification.activityId);
            if (record && await this.visible(ctx, record.value as ActivityVisibleRecord)) { values.push(item.notification); }
          }
        }
        const offset = token?.offset ?? 0;
        const records = values.slice(offset, offset + size());
        const nextPageToken = offset + records.length < values.length
          ? this.sign(meta, { purpose: op, binding: pageBinding, boundary: meta.sequence, offset: offset + records.length }) : undefined;
        return { records, ...(nextPageToken ? { nextPageToken } : {}) };
      }
      case 'activity.notification.read': {
        const row = await this.find(tx, scope, 'notification:' + text(input.id, 'id'));
        if (!row) { return fail('NOT_FOUND', 'Notification is unavailable.', 'Check the notification ID.'); }
        const item = row.value as { actor: string; notification: ActivityNotification };
        if (item.actor !== ctx.actorId) { return fail('NOT_FOUND', 'Notification is unavailable.', 'Check the notification ID.'); }
        await activity(item.notification.activityId);
        item.notification.readAt ??= timestamp;
        await tx.updateById<Row>(COLLECTION, row.id, { $set: { value: item } });
        return item.notification;
      }
      case 'activity.reference.resolve': {
        if (!object(input.reference)) { return invalid('Reference is required.'); }
        const r = input.reference;
        const label = text(r.label, 'label');
        let reference: ActivityReference;
        if (object(r.entityRef) && r.artifactId === undefined) {
          reference = { label, entityRef: { kind: text(r.entityRef.kind, 'kind'), id: text(r.entityRef.id, 'id') } };
        } else if (r.entityRef === undefined && typeof r.artifactId === 'string') {
          reference = { label, artifactId: text(r.artifactId, 'artifactId') };
        } else { return invalid('Invalid reference.'); }
        if (reference.entityRef?.kind === 'activity') { await activity(reference.entityRef.id); }
        return reference;
      }
      case 'activity.cleanup': {
        const days = this.options.retentionDays ?? 14;
        if (!Number.isFinite(days) || days < 0) { return invalid('Retention must be a non-negative number of days.'); }
        const cutoff = this.now() - days * 86400000;
        const rows = await tx.find<Row>(COLLECTION, { scope, category: 'record' });
        const records = rows.map(r => r.value as ActivityVisibleRecord);
        const receipts = await tx.find<Row>(COLLECTION, { scope, category: 'receipt' });
        const candidates = new Set<string>();
        for (const record of records) {
          if ((record.recordType === 'activity' && record.endedAt && Date.parse(record.endedAt) < cutoff) ||
              (record.recordType === 'event' && !record.activityId && Date.parse(record.occurredAt) < cutoff)) {
            candidates.add(record.id);
          }
        }
        // Unresolved delivery must remain available for owner reconciliation.
        for (const row of receipts) {
          const data = row.value as ReceiptData;
          if (['pending', 'uncertain', 'delivered'].includes(data.receipt.status)) {
            candidates.delete(data.receipt.activityId);
          }
        }
        for (const record of records) {
          if (record.recordType === 'interaction' && record.status === 'open' &&
              (!record.expiresAt || Date.parse(record.expiresAt) > this.now())) {
            candidates.delete(record.activityId);
          }
        }
        // Retained children keep their entire ancestry available.
        let changed = true;
        while (changed) {
          changed = false;
          for (const record of records) {
            if (record.recordType === 'activity' && !candidates.has(record.id) && record.parentId && candidates.delete(record.parentId)) { changed = true; }
          }
        }
        const removedIds = new Set(candidates);
        for (const record of records) {
          if ((record.recordType === 'interaction' || record.recordType === 'event') &&
              record.activityId && candidates.has(record.activityId)) { removedIds.add(record.id); }
        }
        for (const row of rows) {
          if (removedIds.has((row.value as ActivityVisibleRecord).id)) { await tx.deleteById(COLLECTION, row.id); }
        }
        for (const id of removedIds) {
          const transitions = await tx.find<Row>(COLLECTION, { scope, category: 'transition', recordId: id });
          for (const row of transitions) { await tx.deleteById(COLLECTION, row.id); }
        }
        if (removedIds.size) {
          for (const row of receipts) {
            const data = row.value as ReceiptData;
            if (removedIds.has(data.receipt.activityId) || (data.receipt.interactionId && removedIds.has(data.receipt.interactionId))) {
              await tx.deleteById(COLLECTION, row.id);
            }
          }
          for (const category of ['subscription', 'notification', 'idem'] as const) {
            const related = await tx.find<Row>(COLLECTION, { scope, category });
            for (const row of related) {
              const value = row.value as Obj;
              if (category === 'subscription' && removedIds.has(String(value.id))) { await tx.deleteById(COLLECTION, row.id); }
              if (category === 'notification' && object(value.notification) &&
                  (removedIds.has(String(value.notification.activityId)) || removedIds.has(String(value.notification.interactionId)))) {
                await tx.deleteById(COLLECTION, row.id);
              }
              if (category === 'idem' && object(value.result)) {
                const result = value.result;
                if (removedIds.has(String(result.id)) || removedIds.has(String(result.activityId)) || removedIds.has(String(result.interactionId))) {
                  await tx.updateById<Row>(COLLECTION, row.id, { $set: { value: { inputHash: value.inputHash, expired: true } } });
                }
              }
            }
          }
          meta.minimum = meta.sequence;
          await tx.updateById<Row>(COLLECTION, metaRow.id, { $set: { value: meta } });
        }
        return { removed: removedIds.size };
      }
      default: return invalid('Unknown operation.');
    }
  }
}
