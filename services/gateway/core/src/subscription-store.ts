/**
 * Durable event SubscriptionStore, declarative matcher/template evaluator,
 * dry-run preview, and operator-confirmed YAML import helpers backed strictly
 * by `IDocumentDatabase` (ADR-0071 §3.3; `S-446.1`, `S-446.2`, `S-446.3`).
 */

import { randomUUID } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import {
  matchesTopicPattern,
  YamlTriggerSpecSchema,
  type EventSchemaDiff,
  type PlatformEvent,
  type SubscriptionAdmissionPausedBy,
  type SubscriptionConcurrencyPolicy,
  type SubscriptionEventContract,
  type SubscriptionRecord,
  type YamlTriggerSpec,
} from '@kb-labs/gateway-contracts';

export const SUBSCRIPTIONS_COLLECTION = 'event_subscriptions';

const UNSAFE_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const TOP_LEVEL_EVENT_FIELDS = new Set([
  'id',
  'type',
  'source',
  'subject',
  'occurredAt',
  'tenantId',
  'projectId',
  'correlationId',
  'causationId',
  'causationDepth',
]);
const SAFE_SUBSCRIPTION_TEMPLATE_FIELDS = new Set([
  'subscriptionId',
  'projectId',
  'tenantId',
  'workflowRef',
]);

const STANDALONE_TEMPLATE_RE = /^\$(?:\{([a-zA-Z0-9_.-]+)\}|(event\.[a-zA-Z0-9_.-]+|headers\.[a-zA-Z0-9_-]+))$/;
const INTERPOLATION_RE = /\$(?:\{([a-zA-Z0-9_.-]+)\}|(event\.[a-zA-Z0-9_.-]+|headers\.[a-zA-Z0-9_-]+))/g;

const COMPARED_SUBSCRIPTION_FIELDS = [
  'name',
  'description',
  'enabled',
  'source',
  'event',
  'match',
  'workflowRef',
  'grantId',
  'inputs',
  'idempotencyKeyTemplate',
  'concurrencyGroupTemplate',
  'concurrencyPolicy',
  'cooldownMs',
  'maxRunsPerWindow',
  'windowMs',
  'maxCausationDepth',
  'maxAttempts',
  'ttlMs',
  'trustedBranch',
] as const;

export class SubscriptionConflictError extends Error {
  readonly code = 'SUBSCRIPTION_CONFLICT' as const;
  readonly subscriptionId: string;
  readonly expectedRevision: number;
  readonly actualRevision?: number;

  constructor(subscriptionId: string, expectedRevision: number, actualRevision?: number) {
    super(
      actualRevision !== undefined
        ? `Subscription "${subscriptionId}" revision conflict: expected ${expectedRevision}, got ${actualRevision}`
        : `Subscription "${subscriptionId}" revision conflict: expected ${expectedRevision}`,
    );
    this.name = 'SubscriptionConflictError';
    this.subscriptionId = subscriptionId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export interface SubscriptionStoreOptions {
  readonly docs: IDocumentDatabase;
  readonly now?: () => number;
}

export interface CreateSubscriptionInput {
  readonly subscriptionId?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly name?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly source: string;
  readonly event: string;
  readonly match?: Record<string, unknown>;
  readonly workflowRef: string;
  readonly grantId: string;
  readonly inputs?: Record<string, string>;
  readonly inputMap?: Record<string, unknown>;
  readonly eventContract?: SubscriptionEventContract;
  readonly sourceUnavailable?: boolean;
  readonly schemaReviewRequired?: boolean;
  readonly schemaDiffSummary?: EventSchemaDiff;
  readonly permissionsUpdated?: boolean;
  readonly producerIdentity?: string;
  readonly idempotencyKeyTemplate?: string;
  readonly concurrencyGroupTemplate?: string;
  readonly concurrencyPolicy?: SubscriptionConcurrencyPolicy;
  readonly cooldownMs?: number;
  readonly maxRunsPerWindow?: number;
  readonly windowMs?: number;
  readonly maxCausationDepth?: number;
  readonly maxAttempts?: number;
  readonly ttlMs?: number;
  readonly trustedBranch?: string;
  readonly admissionPausedBy?: SubscriptionAdmissionPausedBy | null;
}

export interface UpdateSubscriptionPatch {
  readonly name?: string;
  readonly description?: string;
  readonly enabled?: boolean;
  readonly source?: string;
  readonly event?: string;
  readonly match?: Record<string, unknown>;
  readonly workflowRef?: string;
  readonly grantId?: string;
  readonly inputs?: Record<string, string>;
  readonly inputMap?: Record<string, unknown>;
  readonly eventContract?: SubscriptionEventContract;
  readonly sourceUnavailable?: boolean;
  readonly schemaReviewRequired?: boolean;
  readonly schemaDiffSummary?: EventSchemaDiff;
  readonly permissionsUpdated?: boolean;
  readonly producerIdentity?: string;
  readonly idempotencyKeyTemplate?: string;
  readonly concurrencyGroupTemplate?: string;
  readonly concurrencyPolicy?: SubscriptionConcurrencyPolicy;
  readonly cooldownMs?: number;
  readonly maxRunsPerWindow?: number;
  readonly windowMs?: number;
  readonly maxCausationDepth?: number;
  readonly maxAttempts?: number;
  readonly ttlMs?: number;
  readonly trustedBranch?: string;
  readonly admissionPausedBy?: SubscriptionAdmissionPausedBy | null;
}

export interface SubscriptionMatchResult {
  readonly matched: boolean;
  readonly reason?: string;
}

export interface RenderedSubscriptionTemplates {
  readonly inputs: Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly concurrencyGroup?: string;
}

export interface SubscriptionDryRunResult {
  readonly matched: boolean;
  readonly reason?: string;
  readonly renderedInputs: Record<string, unknown>;
  readonly idempotencyKey?: string;
  readonly concurrencyGroup?: string;
}

export type YamlTriggerDiffAction =
  | 'create'
  | 'update'
  | 'unchanged'
  | 'conflict'
  | 'paused_preserved'
  | 'grant_expansion_blocked';

export interface YamlTriggerDiffEntry {
  readonly subscriptionId: string;
  readonly action: YamlTriggerDiffAction;
  readonly spec: YamlTriggerSpec;
  readonly existing?: SubscriptionRecord;
  readonly expectedRevision?: number;
  readonly changedFields: string[];
  readonly reason?: string;
  readonly requestedGrantCapabilities?: string[];
  readonly hasPausedConflict?: boolean;
  readonly hasGrantExpansion?: boolean;
}

export interface YamlTriggerImportPlan {
  readonly trustedBranch: string;
  readonly entries: YamlTriggerDiffEntry[];
}

export interface ApplyYamlTriggerImportOptions {
  readonly store: SubscriptionStore;
  readonly projectId: string;
  readonly tenantId: string;
  readonly confirmPausedReenable?: boolean;
  readonly confirmGrantChanges?: boolean;
  readonly expectedRevisions?: Readonly<Record<string, number>>;
}

export interface ApplyYamlTriggerImportResult {
  readonly created: SubscriptionRecord[];
  readonly updated: SubscriptionRecord[];
  readonly skipped: Array<{ readonly subscriptionId: string; readonly reason: string }>;
}

interface SubscriptionDoc extends BaseDocument {
  subscriptionId: string;
  tenantId: string;
  projectId: string;
  name?: string;
  description?: string;
  enabled: boolean;
  source: string;
  event: string;
  match?: Record<string, unknown>;
  workflowRef: string;
  grantId: string;
  inputs?: Record<string, string>;
  inputMap?: Record<string, unknown>;
  eventContract?: SubscriptionEventContract;
  sourceUnavailable?: boolean;
  schemaReviewRequired?: boolean;
  schemaDiffSummary?: EventSchemaDiff;
  permissionsUpdated?: boolean;
  producerIdentity?: string;
  idempotencyKeyTemplate?: string;
  concurrencyGroupTemplate?: string;
  concurrencyPolicy?: SubscriptionConcurrencyPolicy;
  cooldownMs?: number;
  maxRunsPerWindow?: number;
  windowMs?: number;
  maxCausationDepth?: number;
  maxAttempts?: number;
  ttlMs?: number;
  trustedBranch?: string;
  admissionPausedBy?: SubscriptionAdmissionPausedBy | null;
  revision: number;
  recordCreatedAt: number;
  recordUpdatedAt: number;
  pausedAt?: number;
  resumedAt?: number;
  deletedAt?: number;
}

function assertNonEmpty(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${fieldName} must be a non-empty string`);
  }
  return value.trim();
}

function assertPositiveInt(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${fieldName} must be a positive integer`);
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) {
      return false;
    }
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) {
      return false;
    }
    return aKeys.every(
      (key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]),
    );
  }
  return false;
}

function readDotPath(target: unknown, path: string): unknown {
  const segments = path.split('.').filter(Boolean);
  let current: unknown = target;
  for (const segment of segments) {
    if (UNSAFE_PATH_SEGMENTS.has(segment)) {
      return undefined;
    }
    if (typeof current !== 'object' || current === null) {
      return undefined;
    }
    const record = current as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, segment)) {
      return undefined;
    }
    current = record[segment];
  }
  return current;
}

function lowerCaseHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

function resolveTemplateRef(
  rawPath: string,
  event: PlatformEvent,
  headers: Readonly<Record<string, string>>,
  sub: SubscriptionRecord,
): unknown {
  const path = rawPath.trim();
  if (path.startsWith('event.')) {
    return readDotPath(event, path.slice('event.'.length));
  }
  if (path.startsWith('headers.')) {
    return headers[path.slice('headers.'.length).toLowerCase()];
  }
  if (path.startsWith('subscription.')) {
    const field = path.slice('subscription.'.length);
    if (!SAFE_SUBSCRIPTION_TEMPLATE_FIELDS.has(field)) {
      return undefined;
    }
    return readDotPath(sub, field);
  }
  return undefined;
}

function interpolateString(
  template: string,
  event: PlatformEvent,
  headers: Readonly<Record<string, string>>,
  sub: SubscriptionRecord,
): string {
  return template.replace(INTERPOLATION_RE, (_match, braced?: string, bare?: string) => {
    const path = braced ?? bare;
    if (!path) {
      return '';
    }
    const value = resolveTemplateRef(path, event, headers, sub);
    if (value === undefined || value === null) {
      return '';
    }
    return typeof value === 'string' ? value : String(value);
  });
}

function docToRecord(doc: SubscriptionDoc): SubscriptionRecord {
  return {
    subscriptionId: doc.subscriptionId,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    ...(doc.name !== undefined ? { name: doc.name } : {}),
    ...(doc.description !== undefined ? { description: doc.description } : {}),
    enabled: doc.enabled,
    source: doc.source,
    event: doc.event,
    ...(doc.match !== undefined ? { match: doc.match } : {}),
    workflowRef: doc.workflowRef,
    grantId: doc.grantId,
    ...(doc.inputs !== undefined ? { inputs: doc.inputs } : {}),
    ...(doc.inputMap !== undefined
      ? { inputMap: doc.inputMap }
      : doc.inputs !== undefined
        ? { inputMap: doc.inputs }
        : {}),
    ...(doc.eventContract !== undefined ? { eventContract: doc.eventContract } : {}),
    ...(doc.sourceUnavailable !== undefined ? { sourceUnavailable: doc.sourceUnavailable } : {}),
    ...(doc.schemaReviewRequired !== undefined
      ? { schemaReviewRequired: doc.schemaReviewRequired }
      : {}),
    ...(doc.schemaDiffSummary !== undefined ? { schemaDiffSummary: doc.schemaDiffSummary } : {}),
    ...(doc.permissionsUpdated !== undefined ? { permissionsUpdated: doc.permissionsUpdated } : {}),
    ...(doc.producerIdentity !== undefined ? { producerIdentity: doc.producerIdentity } : {}),
    ...(doc.idempotencyKeyTemplate !== undefined
      ? { idempotencyKeyTemplate: doc.idempotencyKeyTemplate }
      : {}),
    ...(doc.concurrencyGroupTemplate !== undefined
      ? { concurrencyGroupTemplate: doc.concurrencyGroupTemplate }
      : {}),
    ...(doc.concurrencyPolicy !== undefined ? { concurrencyPolicy: doc.concurrencyPolicy } : {}),
    ...(doc.cooldownMs !== undefined ? { cooldownMs: doc.cooldownMs } : {}),
    ...(doc.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: doc.maxRunsPerWindow } : {}),
    ...(doc.windowMs !== undefined ? { windowMs: doc.windowMs } : {}),
    ...(doc.maxCausationDepth !== undefined ? { maxCausationDepth: doc.maxCausationDepth } : {}),
    ...(doc.maxAttempts !== undefined ? { maxAttempts: doc.maxAttempts } : {}),
    ...(doc.ttlMs !== undefined ? { ttlMs: doc.ttlMs } : {}),
    ...(doc.trustedBranch !== undefined ? { trustedBranch: doc.trustedBranch } : {}),
    ...(doc.admissionPausedBy !== undefined ? { admissionPausedBy: doc.admissionPausedBy } : {}),
    revision: doc.revision,
    createdAt: doc.recordCreatedAt,
    updatedAt: doc.recordUpdatedAt,
    ...(doc.pausedAt !== undefined ? { pausedAt: doc.pausedAt } : {}),
    ...(doc.resumedAt !== undefined ? { resumedAt: doc.resumedAt } : {}),
    ...(doc.deletedAt !== undefined ? { deletedAt: doc.deletedAt } : {}),
  };
}

function buildPatchFromSpec(
  spec: YamlTriggerSpec,
  options?: { readonly preservePaused?: boolean },
): UpdateSubscriptionPatch {
  return {
    ...(spec.name !== undefined ? { name: spec.name } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(options?.preservePaused
      ? { enabled: false }
      : spec.enabled !== undefined
        ? { enabled: spec.enabled }
        : {}),
    source: spec.source,
    event: spec.event,
    ...(spec.match !== undefined ? { match: spec.match } : {}),
    workflowRef: spec.workflowRef,
    grantId: spec.grantId,
    ...(spec.inputs !== undefined ? { inputs: spec.inputs } : {}),
    ...(spec.idempotencyKeyTemplate !== undefined
      ? { idempotencyKeyTemplate: spec.idempotencyKeyTemplate }
      : {}),
    ...(spec.concurrencyGroupTemplate !== undefined
      ? { concurrencyGroupTemplate: spec.concurrencyGroupTemplate }
      : {}),
    ...(spec.concurrencyPolicy !== undefined ? { concurrencyPolicy: spec.concurrencyPolicy } : {}),
    ...(spec.cooldownMs !== undefined ? { cooldownMs: spec.cooldownMs } : {}),
    ...(spec.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: spec.maxRunsPerWindow } : {}),
    ...(spec.windowMs !== undefined ? { windowMs: spec.windowMs } : {}),
    ...(spec.maxCausationDepth !== undefined ? { maxCausationDepth: spec.maxCausationDepth } : {}),
    ...(spec.maxAttempts !== undefined ? { maxAttempts: spec.maxAttempts } : {}),
    ...(spec.ttlMs !== undefined ? { ttlMs: spec.ttlMs } : {}),
    ...(spec.trustedBranch !== undefined ? { trustedBranch: spec.trustedBranch } : {}),
  };
}

/**
 * Evaluates whether a `PlatformEvent` matches a subscription's source, topic
 * pattern, and declarative dot-path `match` filter.
 */
export function evaluateSubscriptionMatch(
  event: PlatformEvent,
  sub: SubscriptionRecord,
): SubscriptionMatchResult {
  if (sub.deletedAt !== undefined) {
    return { matched: false, reason: 'subscription_deleted' };
  }
  if (sub.source !== '*' && event.source !== sub.source) {
    return { matched: false, reason: 'source_mismatch' };
  }
  if (!matchesTopicPattern(sub.event, event.type)) {
    return { matched: false, reason: 'event_mismatch' };
  }
  if (!sub.match) {
    return { matched: true };
  }

  for (const [path, expected] of Object.entries(sub.match)) {
    let actual: unknown;
    if (path.startsWith('event.')) {
      actual = readDotPath(event, path.slice('event.'.length));
    } else if (TOP_LEVEL_EVENT_FIELDS.has(path)) {
      actual = readDotPath(event, path);
    } else if (path.startsWith('data.')) {
      actual = readDotPath(event.data, path.slice('data.'.length));
    } else {
      actual = readDotPath(event.data, path);
    }
    if (!deepEqual(actual, expected)) {
      return { matched: false, reason: `match_failed:${path}` };
    }
  }
  return { matched: true };
}

/**
 * Renders subscription input, idempotency key, and concurrency group templates
 * using `$event.data.foo.bar`, `$headers.x-github-delivery`, and `${...}` syntax.
 */
export function renderSubscriptionTemplates(
  event: PlatformEvent,
  headers: Readonly<Record<string, string>>,
  sub: SubscriptionRecord,
): RenderedSubscriptionTemplates {
  const normalizedHeaders = lowerCaseHeaders(headers);
  const renderedInputs: Record<string, unknown> = {};

  const resolvedInputMap: Record<string, unknown> | undefined =
    sub.inputMap !== undefined ? sub.inputMap : sub.inputs;
  if (resolvedInputMap) {
    for (const [key, template] of Object.entries(resolvedInputMap)) {
      if (typeof template !== 'string') {
        renderedInputs[key] = template;
        continue;
      }
      const standalone = STANDALONE_TEMPLATE_RE.exec(template);
      if (standalone) {
        const refPath = standalone[1] ?? standalone[2];
        renderedInputs[key] = refPath
          ? resolveTemplateRef(refPath, event, normalizedHeaders, sub)
          : undefined;
      } else {
        renderedInputs[key] = interpolateString(template, event, normalizedHeaders, sub);
      }
    }
  }

  const idempotencyKey = sub.idempotencyKeyTemplate
    ? interpolateString(sub.idempotencyKeyTemplate, event, normalizedHeaders, sub)
    : undefined;
  const concurrencyGroup = sub.concurrencyGroupTemplate
    ? interpolateString(sub.concurrencyGroupTemplate, event, normalizedHeaders, sub)
    : undefined;

  return {
    inputs: renderedInputs,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(concurrencyGroup ? { concurrencyGroup } : {}),
  };
}

/**
 * Evaluates subscription match and template rendering without persisting any
 * inbox event, delivery row, or workflow run.
 */
export function dryRunSubscription(
  sub: SubscriptionRecord,
  sampleEvent: PlatformEvent,
  sampleHeaders: Readonly<Record<string, string>> = {},
): SubscriptionDryRunResult {
  const match = evaluateSubscriptionMatch(sampleEvent, sub);
  const rendered = renderSubscriptionTemplates(sampleEvent, sampleHeaders, sub);
  return {
    matched: match.matched,
    ...(match.reason !== undefined ? { reason: match.reason } : {}),
    renderedInputs: rendered.inputs,
    ...(rendered.idempotencyKey !== undefined ? { idempotencyKey: rendered.idempotencyKey } : {}),
    ...(rendered.concurrencyGroup !== undefined
      ? { concurrencyGroup: rendered.concurrencyGroup }
      : {}),
  };
}

/**
 * Computes a diff preview for importing `.kb/triggers/*.yaml` specs without
 * mutating DB state, silently re-enabling paused subscriptions, or widening
 * grant capabilities.
 */
export function planYamlTriggerImport(
  existing: readonly SubscriptionRecord[],
  yamlSpecs: readonly YamlTriggerSpec[],
  trustedBranch: string,
): YamlTriggerImportPlan {
  const normalizedTrustedBranch = assertNonEmpty(trustedBranch, 'trustedBranch');
  const existingById = new Map<string, SubscriptionRecord>();
  for (const record of existing) {
    if (record.deletedAt === undefined) {
      existingById.set(record.subscriptionId, record);
    }
  }

  const seenYamlIds = new Set<string>();
  const entries: YamlTriggerDiffEntry[] = [];

  for (const rawSpec of yamlSpecs) {
    const spec = YamlTriggerSpecSchema.parse(rawSpec);
    const current = existingById.get(spec.subscriptionId);

    if (seenYamlIds.has(spec.subscriptionId)) {
      entries.push({
        subscriptionId: spec.subscriptionId,
        action: 'conflict',
        spec,
        ...(current !== undefined ? { existing: current, expectedRevision: current.revision } : {}),
        changedFields: ['subscriptionId'],
        reason: 'duplicate_subscription_id_in_yaml',
      });
      continue;
    }
    seenYamlIds.add(spec.subscriptionId);

    if (spec.trustedBranch !== undefined && spec.trustedBranch !== normalizedTrustedBranch) {
      entries.push({
        subscriptionId: spec.subscriptionId,
        action: 'conflict',
        spec,
        ...(current !== undefined ? { existing: current, expectedRevision: current.revision } : {}),
        changedFields: ['trustedBranch'],
        reason: 'untrusted_branch',
      });
      continue;
    }

    if (!current) {
      entries.push({
        subscriptionId: spec.subscriptionId,
        action: 'create',
        spec,
        changedFields: Object.keys(spec),
      });
      continue;
    }

    const changedFields: string[] = [];
    for (const field of COMPARED_SUBSCRIPTION_FIELDS) {
      const nextValue = spec[field];
      if (nextValue === undefined) {
        continue;
      }
      if (!deepEqual(current[field], nextValue)) {
        changedFields.push(field);
      }
    }

    const hasPausedConflict = current.enabled === false && spec.enabled === true;
    const hasGrantExpansion =
      spec.grantId !== current.grantId ||
      (spec.grantCapabilities !== undefined && spec.grantCapabilities.length > 0);

    if (hasGrantExpansion) {
      entries.push({
        subscriptionId: spec.subscriptionId,
        action: 'grant_expansion_blocked',
        spec,
        existing: current,
        ...(current.revision !== undefined ? { expectedRevision: current.revision } : {}),
        changedFields:
          spec.grantCapabilities && spec.grantCapabilities.length > 0
            ? [...new Set([...changedFields, 'grantCapabilities'])]
            : changedFields,
        reason: 'grant_expansion_requires_confirmation',
        ...(spec.grantCapabilities !== undefined
          ? { requestedGrantCapabilities: [...spec.grantCapabilities] }
          : {}),
        hasGrantExpansion: true,
        ...(hasPausedConflict ? { hasPausedConflict: true } : {}),
      });
      continue;
    }

    if (hasPausedConflict) {
      entries.push({
        subscriptionId: spec.subscriptionId,
        action: 'paused_preserved',
        spec,
        existing: current,
        ...(current.revision !== undefined ? { expectedRevision: current.revision } : {}),
        changedFields,
        reason: 'paused_subscription_preserved',
        hasPausedConflict: true,
      });
      continue;
    }

    if (changedFields.length === 0) {
      entries.push({
        subscriptionId: spec.subscriptionId,
        action: 'unchanged',
        spec,
        existing: current,
        ...(current.revision !== undefined ? { expectedRevision: current.revision } : {}),
        changedFields: [],
      });
      continue;
    }

    entries.push({
      subscriptionId: spec.subscriptionId,
      action: 'update',
      spec,
      existing: current,
      ...(current.revision !== undefined ? { expectedRevision: current.revision } : {}),
      changedFields,
    });
  }

  return {
    trustedBranch: normalizedTrustedBranch,
    entries,
  };
}

/**
 * Applies a previously computed YAML trigger import plan using CAS revision
 * checks and explicit operator confirmation flags for paused re-enables and
 * grant expansions.
 */
export async function applyYamlTriggerImport(
  plan: YamlTriggerImportPlan,
  options: ApplyYamlTriggerImportOptions,
): Promise<ApplyYamlTriggerImportResult> {
  const {
    store,
    projectId,
    tenantId,
    confirmPausedReenable = false,
    confirmGrantChanges = false,
    expectedRevisions,
  } = options;

  const created: SubscriptionRecord[] = [];
  const updated: SubscriptionRecord[] = [];
  const skipped: Array<{ readonly subscriptionId: string; readonly reason: string }> = [];

  for (const entry of plan.entries) {
    if (entry.action === 'unchanged') {
      skipped.push({ subscriptionId: entry.subscriptionId, reason: 'unchanged' });
      continue;
    }

    if (entry.action === 'conflict') {
      skipped.push({
        subscriptionId: entry.subscriptionId,
        reason: entry.reason ?? 'conflict',
      });
      continue;
    }

    if (entry.action === 'create') {
      const record = await store.create({
        ...entry.spec,
        tenantId,
        projectId,
        trustedBranch: entry.spec.trustedBranch ?? plan.trustedBranch,
      });
      created.push(record);
      continue;
    }

    const expectedRevision = expectedRevisions?.[entry.subscriptionId] ?? entry.expectedRevision;
    if (expectedRevision === undefined) {
      throw new SubscriptionConflictError(entry.subscriptionId, 0, entry.existing?.revision);
    }

    // Fail closed with SUBSCRIPTION_CONFLICT before skipping when caller passes a stale CAS revision.
    const live = await store.getById(entry.subscriptionId);
    if (!live) {
      throw new Error(`Subscription "${entry.subscriptionId}" not found`);
    }
    if (live.revision !== expectedRevision) {
      throw new SubscriptionConflictError(entry.subscriptionId, expectedRevision, live.revision);
    }

    if (entry.hasGrantExpansion && !confirmGrantChanges) {
      skipped.push({
        subscriptionId: entry.subscriptionId,
        reason: 'grant_expansion_requires_confirmation',
      });
      continue;
    }

    const preservePaused = Boolean(entry.hasPausedConflict && !confirmPausedReenable);
    const nonEnabledChanges = entry.changedFields.filter((f) => f !== 'enabled');
    if (preservePaused && nonEnabledChanges.length === 0) {
      skipped.push({
        subscriptionId: entry.subscriptionId,
        reason: 'paused_subscription_preserved',
      });
      continue;
    }

    const patch = buildPatchFromSpec(entry.spec, { preservePaused });
    const next = await store.update(entry.subscriptionId, patch, { expectedRevision });
    updated.push(next);
  }

  return { created, updated, skipped };
}

export class SubscriptionStore {
  private readonly docs: IDocumentDatabase;
  private readonly now: () => number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: SubscriptionStoreOptions) {
    this.docs = options.docs;
    this.now = options.now ?? Date.now;
  }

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
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(SUBSCRIPTIONS_COLLECTION, {
        indexes: [
          { path: 'subscriptionId', unique: true },
          { path: 'tenantId' },
          { path: ['tenantId', 'projectId'] },
          { path: ['tenantId', 'enabled'] },
        ],
      });
    }
    await this.initialised;
  }

  async create(input: CreateSubscriptionInput): Promise<SubscriptionRecord> {
    await this.ensureSchema();
    const tenantId = assertNonEmpty(input.tenantId, 'tenantId');
    const projectId = assertNonEmpty(input.projectId, 'projectId');
    const source = assertNonEmpty(input.source, 'source');
    const event = assertNonEmpty(input.event, 'event');
    const workflowRef = assertNonEmpty(input.workflowRef, 'workflowRef');
    const grantId = assertNonEmpty(input.grantId, 'grantId');
    const subscriptionId = input.subscriptionId
      ? assertNonEmpty(input.subscriptionId, 'subscriptionId')
      : `sub_${randomUUID()}`;
    const enabled = input.enabled ?? true;
    const ts = this.now();

    const doc = await this.docs.insertOne<SubscriptionDoc>(SUBSCRIPTIONS_COLLECTION, {
      subscriptionId,
      tenantId,
      projectId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      enabled,
      source,
      event,
      ...(input.match !== undefined ? { match: input.match } : {}),
      workflowRef,
      grantId,
      ...(input.inputs !== undefined ? { inputs: input.inputs } : {}),
      ...(input.inputMap !== undefined
        ? { inputMap: input.inputMap }
        : input.inputs !== undefined
          ? { inputMap: input.inputs }
          : {}),
      ...(input.eventContract !== undefined ? { eventContract: input.eventContract } : {}),
      ...(input.sourceUnavailable !== undefined
        ? { sourceUnavailable: input.sourceUnavailable }
        : {}),
      ...(input.schemaReviewRequired !== undefined
        ? { schemaReviewRequired: input.schemaReviewRequired }
        : {}),
      ...(input.schemaDiffSummary !== undefined
        ? { schemaDiffSummary: input.schemaDiffSummary }
        : {}),
      ...(input.permissionsUpdated !== undefined
        ? { permissionsUpdated: input.permissionsUpdated }
        : {}),
      ...(input.producerIdentity !== undefined
        ? { producerIdentity: input.producerIdentity }
        : {}),
      ...(input.idempotencyKeyTemplate !== undefined
        ? { idempotencyKeyTemplate: input.idempotencyKeyTemplate }
        : {}),
      ...(input.concurrencyGroupTemplate !== undefined
        ? { concurrencyGroupTemplate: input.concurrencyGroupTemplate }
        : {}),
      ...(input.concurrencyPolicy !== undefined ? { concurrencyPolicy: input.concurrencyPolicy } : {}),
      ...(input.cooldownMs !== undefined ? { cooldownMs: input.cooldownMs } : {}),
      ...(input.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: input.maxRunsPerWindow } : {}),
      ...(input.windowMs !== undefined ? { windowMs: input.windowMs } : {}),
      ...(input.maxCausationDepth !== undefined ? { maxCausationDepth: input.maxCausationDepth } : {}),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
      ...(input.trustedBranch !== undefined ? { trustedBranch: input.trustedBranch } : {}),
      ...(input.admissionPausedBy !== undefined ? { admissionPausedBy: input.admissionPausedBy } : {}),
      revision: 1,
      recordCreatedAt: ts,
      recordUpdatedAt: ts,
      ...(!enabled ? { pausedAt: ts } : {}),
    });

    return docToRecord(doc);
  }

  async getById(
    subscriptionId: string,
    options?: { includeDeleted?: boolean },
  ): Promise<SubscriptionRecord | null> {
    await this.ensureSchema();
    const id = assertNonEmpty(subscriptionId, 'subscriptionId');
    const [doc] = await this.docs.find<SubscriptionDoc>(
      SUBSCRIPTIONS_COLLECTION,
      { subscriptionId: { $eq: id } },
      { limit: 1 },
    );
    if (!doc) {
      return null;
    }
    if (!options?.includeDeleted && doc.deletedAt !== undefined) {
      return null;
    }
    return docToRecord(doc);
  }

  async listByProject(
    tenantId: string,
    projectId: string,
    options?: { includeDeleted?: boolean },
  ): Promise<SubscriptionRecord[]> {
    await this.ensureSchema();
    const tenant = assertNonEmpty(tenantId, 'tenantId');
    const project = assertNonEmpty(projectId, 'projectId');
    const docs = await this.docs.find<SubscriptionDoc>(SUBSCRIPTIONS_COLLECTION, {
      tenantId: { $eq: tenant },
      projectId: { $eq: project },
    });
    return docs
      .filter((doc) => options?.includeDeleted || doc.deletedAt === undefined)
      .sort(
        (a, b) =>
          a.recordCreatedAt - b.recordCreatedAt ||
          a.subscriptionId.localeCompare(b.subscriptionId),
      )
      .map(docToRecord);
  }

  async listActiveByEvent(
    tenantId: string,
    eventType: string,
    options?: { source?: string; projectId?: string },
  ): Promise<SubscriptionRecord[]> {
    await this.ensureSchema();
    const tenant = assertNonEmpty(tenantId, 'tenantId');
    const normalizedEventType = assertNonEmpty(eventType, 'eventType');

    const docs = await this.docs.find<SubscriptionDoc>(SUBSCRIPTIONS_COLLECTION, {
      tenantId: { $eq: tenant },
      enabled: { $eq: true },
      deletedAt: { $exists: false },
    });

    return docs
      .filter((doc) => {
        if (options?.projectId !== undefined && doc.projectId !== options.projectId) {
          return false;
        }
        if (
          options?.source !== undefined &&
          doc.source !== '*' &&
          doc.source !== options.source
        ) {
          return false;
        }
        return matchesTopicPattern(doc.event, normalizedEventType);
      })
      .sort(
        (a, b) =>
          a.recordCreatedAt - b.recordCreatedAt ||
          a.subscriptionId.localeCompare(b.subscriptionId),
      )
      .map(docToRecord);
  }

  async update(
    subscriptionId: string,
    patch: UpdateSubscriptionPatch,
    options: { expectedRevision: number },
  ): Promise<SubscriptionRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(subscriptionId, 'subscriptionId');
    const expectedRevision = assertPositiveInt(options.expectedRevision, 'expectedRevision');

    return this.withLock(async () => {
      const existing = await this.getById(id);
      if (!existing) {
        throw new Error(`Subscription "${id}" not found`);
      }
      if (existing.revision !== expectedRevision) {
        throw new SubscriptionConflictError(id, expectedRevision, existing.revision);
      }

      const ts = this.now();
      const setPayload: Record<string, unknown> = {
        recordUpdatedAt: ts,
      };
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined) {
          setPayload[key] = value;
        }
      }
      if (patch.enabled === false && existing.enabled) {
        setPayload.pausedAt = ts;
      } else if (patch.enabled === true && !existing.enabled) {
        setPayload.resumedAt = ts;
      }

      const updated = await this.docs.updateOne<SubscriptionDoc>(
        SUBSCRIPTIONS_COLLECTION,
        {
          subscriptionId: { $eq: id },
          deletedAt: { $exists: false },
          revision: { $eq: expectedRevision },
        },
        {
          $set: setPayload as Partial<SubscriptionDoc>,
          $inc: { revision: 1 },
        },
      );
      if (!updated) {
        const latest = await this.getById(id);
        if (!latest) {
          throw new Error(`Subscription "${id}" not found`);
        }
        throw new SubscriptionConflictError(id, expectedRevision, latest.revision);
      }
      return docToRecord(updated);
    });
  }

  async setEnabled(
    subscriptionId: string,
    enabled: boolean,
    options?: { expectedRevision?: number },
  ): Promise<SubscriptionRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(subscriptionId, 'subscriptionId');

    return this.withLock(async () => {
      const existing = await this.getById(id);
      if (!existing) {
        throw new Error(`Subscription "${id}" not found`);
      }
      const expectedRevision = options?.expectedRevision;
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new SubscriptionConflictError(id, expectedRevision, existing.revision);
      }

      const ts = this.now();
      const updated = await this.docs.updateOne<SubscriptionDoc>(
        SUBSCRIPTIONS_COLLECTION,
        {
          subscriptionId: { $eq: id },
          deletedAt: { $exists: false },
          ...(expectedRevision !== undefined ? { revision: { $eq: expectedRevision } } : {}),
        },
        {
          $set: {
            enabled,
            recordUpdatedAt: ts,
            ...(enabled ? { resumedAt: ts } : { pausedAt: ts }),
          },
          $inc: { revision: 1 },
        },
      );
      if (!updated) {
        const latest = await this.getById(id);
        if (!latest) {
          throw new Error(`Subscription "${id}" not found`);
        }
        throw new SubscriptionConflictError(id, expectedRevision ?? existing.revision ?? 0, latest.revision);
      }
      return docToRecord(updated);
    });
  }

  async setAdmissionPaused(
    subscriptionId: string,
    pausedBy: SubscriptionAdmissionPausedBy | null,
    options?: { expectedRevision?: number },
  ): Promise<SubscriptionRecord> {
    await this.ensureSchema();
    const id = assertNonEmpty(subscriptionId, 'subscriptionId');

    return this.withLock(async () => {
      const existing = await this.getById(id);
      if (!existing) {
        throw new Error(`Subscription "${id}" not found`);
      }
      const expectedRevision = options?.expectedRevision;
      if (expectedRevision !== undefined && existing.revision !== expectedRevision) {
        throw new SubscriptionConflictError(id, expectedRevision, existing.revision);
      }

      const ts = this.now();
      const updated = await this.docs.updateOne<SubscriptionDoc>(
        SUBSCRIPTIONS_COLLECTION,
        {
          subscriptionId: { $eq: id },
          deletedAt: { $exists: false },
          ...(expectedRevision !== undefined ? { revision: { $eq: expectedRevision } } : {}),
        },
        {
          $set: {
            admissionPausedBy: pausedBy,
            recordUpdatedAt: ts,
            ...(pausedBy === null ? { resumedAt: ts } : { pausedAt: ts }),
          },
          $inc: { revision: 1 },
        },
      );
      if (!updated) {
        const latest = await this.getById(id);
        if (!latest) {
          throw new Error(`Subscription "${id}" not found`);
        }
        throw new SubscriptionConflictError(id, expectedRevision ?? existing.revision ?? 0, latest.revision);
      }
      return docToRecord(updated);
    });
  }

  async delete(subscriptionId: string): Promise<boolean> {
    await this.ensureSchema();
    const id = assertNonEmpty(subscriptionId, 'subscriptionId');
    const ts = this.now();
    const updated = await this.docs.updateOne<SubscriptionDoc>(
      SUBSCRIPTIONS_COLLECTION,
      { subscriptionId: { $eq: id }, deletedAt: { $exists: false } },
      {
        $set: {
          enabled: false,
          deletedAt: ts,
          recordUpdatedAt: ts,
        },
        $inc: { revision: 1 },
      },
    );
    return updated !== null;
  }
}
