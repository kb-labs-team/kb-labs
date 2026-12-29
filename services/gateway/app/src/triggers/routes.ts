/**
 * @module @kb-labs/gateway-app/triggers/routes
 *
 * REST API routes for ADR-0071 Triggers (`Subscription`) and Deliveries
 * lifecycle management, operator-confirmed `.kb/triggers/*.yaml` import, FinOps
 * `admission.pause`, dry-run test evaluation, and audited replay.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import {
  YamlTriggerSpecSchema,
  type AuthContext,
  type DeliveryRecord,
  type DeliveryStatus,
  type EventSchemaDiff,
  type PlatformEvent,
  type SubscriptionConcurrencyPolicy,
  type SubscriptionEventContract,
  type SubscriptionRecord,
  type YamlTriggerSpec,
} from '@kb-labs/gateway-contracts';
import {
  applyYamlTriggerImport,
  computeEventSchemaDigest,
  diffPluginEventSchemas,
  planYamlTriggerImport,
  SubscriptionConflictError,
  type CorrelationRollupStore,
  type SubscriptionStore,
} from '@kb-labs/gateway-core';
import { sendAuthError } from '../auth/error-response.js';
import {
  resolveAuthorizedPluginEventDeclaration,
  validatePayloadAgainstJsonSchema,
  type ProjectEventManifest,
} from '../events/catalog.js';
import {
  computeTriggerConcurrencyGroup,
  computeTriggerIdempotencyKey,
  evaluateEventMatch,
  renderTriggerInputs,
  type AdmissionPausedBy,
  type IEventInboxForTriggers,
  type ISubscriptionReader,
  type TriggerSubscription,
} from './dispatcher.js';

export interface CreateSubscriptionInput {
  readonly subscriptionId?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly enabled?: boolean;
  readonly name?: string;
  readonly description?: string;
  readonly source: string;
  readonly event: string;
  readonly match?: Record<string, unknown>;
  readonly workflowRef: string;
  readonly grantId: string;
  readonly concurrencyPolicy?: SubscriptionConcurrencyPolicy;
  readonly cooldownMs?: number;
  readonly maxRunsPerWindow?: number;
  readonly windowMs?: number;
  readonly maxCausationDepth?: number;
  readonly maxAttempts?: number;
  readonly ttlMs?: number;
  readonly idempotencyKeyTemplate?: string;
  readonly concurrencyGroupTemplate?: string;
  readonly inputMap?: Record<string, unknown>;
  readonly eventContract?: SubscriptionEventContract;
  readonly sourceUnavailable?: boolean;
  readonly schemaReviewRequired?: boolean;
  readonly schemaDiffSummary?: EventSchemaDiff;
  readonly permissionsUpdated?: boolean;
  readonly producerIdentity?: string;
  readonly trustedRef?: string;
  readonly sourceRef?: string;
  readonly pausedAt?: number;
  readonly resumedAt?: number;
  readonly admissionPausedBy?: AdmissionPausedBy;
  readonly createdBy?: string;
  readonly updatedBy?: string;
}

export interface UpdateSubscriptionInput {
  readonly enabled?: boolean;
  readonly name?: string;
  readonly description?: string;
  readonly source?: string;
  readonly event?: string;
  readonly match?: Record<string, unknown>;
  readonly workflowRef?: string;
  readonly grantId?: string;
  readonly concurrencyPolicy?: SubscriptionConcurrencyPolicy;
  readonly cooldownMs?: number;
  readonly maxRunsPerWindow?: number;
  readonly windowMs?: number;
  readonly maxCausationDepth?: number;
  readonly maxAttempts?: number;
  readonly ttlMs?: number;
  readonly idempotencyKeyTemplate?: string;
  readonly concurrencyGroupTemplate?: string;
  readonly inputMap?: Record<string, unknown>;
  readonly eventContract?: SubscriptionEventContract;
  readonly sourceUnavailable?: boolean;
  readonly schemaReviewRequired?: boolean;
  readonly schemaDiffSummary?: EventSchemaDiff;
  readonly permissionsUpdated?: boolean;
  readonly producerIdentity?: string;
  readonly trustedRef?: string;
  readonly sourceRef?: string;
  readonly pausedAt?: number;
  readonly resumedAt?: number;
  readonly admissionPausedBy?: AdmissionPausedBy;
  readonly updatedAt?: number;
  readonly updatedBy?: string;
}

export interface ISubscriptionStore extends ISubscriptionReader {
  create(input: CreateSubscriptionInput): Promise<TriggerSubscription>;
  update(
    subscriptionId: string,
    patch: UpdateSubscriptionInput,
    options?: { expectedRevision?: number },
  ): Promise<TriggerSubscription>;
  softDelete(
    subscriptionId: string,
    options?: { now?: number },
  ): Promise<TriggerSubscription | null>;
}

export interface UpsertAutomationGrantParams {
  readonly grantId?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly automationId: string;
  readonly trigger: 'cron' | 'webhook' | 'event';
  readonly allowedPluginIds: readonly string[];
  readonly allowedPermissions: readonly string[];
  readonly shell?: {
    readonly allow: readonly string[];
    readonly runtime?: 'sandbox';
  };
  readonly configuredByUserId: string;
}

export interface AutomationGrantSummary {
  readonly grantId: string;
  readonly projectId?: string;
  readonly automationId?: string;
  readonly trigger?: 'cron' | 'webhook' | 'event';
  readonly allowedPluginIds: readonly string[];
  readonly allowedPermissions: readonly string[];
  readonly shell?: {
    readonly allow: readonly string[];
    readonly runtime?: 'sandbox';
  };
  readonly configuredByUserId?: string;
  readonly revision?: number;
}

export interface RestoreAutomationGrantSnapshot {
  readonly projectId: string;
  readonly automationId: string;
  readonly trigger: 'cron' | 'webhook' | 'event';
  readonly allowedPluginIds: readonly string[];
  readonly allowedPermissions: readonly string[];
  readonly shell?: {
    readonly allow: readonly string[];
    readonly runtime?: 'sandbox';
  };
  readonly configuredByUserId: string;
}

export interface IAutomationGrantUpserter {
  upsertGrant(input: UpsertAutomationGrantParams): Promise<AutomationGrantSummary>;
  createGrantOnly?(input: UpsertAutomationGrantParams): Promise<AutomationGrantSummary>;
  updateGrantIfRevision?(
    tenantId: string,
    grantId: string,
    expectedRevision: number,
    input: UpsertAutomationGrantParams,
  ): Promise<AutomationGrantSummary | null>;
  getGrant?(tenantId: string, grantId: string): Promise<AutomationGrantSummary | null>;
  deleteGrant?(tenantId: string, grantId: string): Promise<unknown>;
  deleteGrantIfRevision?(
    tenantId: string,
    grantId: string,
    expectedRevision: number,
  ): Promise<boolean>;
  restoreGrantIfRevision?(
    tenantId: string,
    grantId: string,
    expectedRevision: number,
    snapshot: RestoreAutomationGrantSnapshot,
  ): Promise<boolean>;
}

export interface TriggerAuditEntry {
  readonly tenantId: string;
  readonly action: string;
  readonly actorId?: string;
  readonly targetId?: string;
  readonly outcome: 'allow' | 'deny';
  readonly code?: string;
  readonly details?: Record<string, unknown>;
}

export interface ITriggerAuditLog {
  append(entry: TriggerAuditEntry): Promise<unknown>;
}

export interface RegisterTriggerRoutesOptions {
  readonly subscriptions: ISubscriptionStore;
  readonly subscriptionStore?: SubscriptionStore;
  readonly eventInbox: IEventInboxForTriggers;
  readonly automationGrants?: IAutomationGrantUpserter;
  readonly auditLog?: ITriggerAuditLog;
  readonly correlationRollup?: CorrelationRollupStore;
  readonly projectEventManifests?: (
    projectId: string,
    tenantId: string,
  ) => Promise<readonly ProjectEventManifest[]> | readonly ProjectEventManifest[];
  readonly resolveAllowedProjectIds?: (
    auth: AuthContext,
    correlationId: string,
  ) => Promise<readonly string[]> | readonly string[];
  readonly securedMode?: boolean;
  readonly trustedBranches?: readonly string[];
  readonly logger?: ILogger;
  readonly now?: () => number;
}

interface ImportTriggerItem {
  subscriptionId?: string;
  expectedRevision?: number;
  name?: string;
  description?: string;
  source: string;
  event: string;
  match?: Record<string, unknown>;
  workflowRef: string;
  enabled?: boolean;
  grantId?: string;
  requestedPermissions?: string[];
  requestedPluginIds?: string[];
  concurrencyPolicy?: SubscriptionConcurrencyPolicy;
  cooldownMs?: number;
  maxRunsPerWindow?: number;
  windowMs?: number;
  maxCausationDepth?: number;
  maxAttempts?: number;
  ttlMs?: number;
  idempotencyKeyTemplate?: string;
  concurrencyGroupTemplate?: string;
  inputMap?: Record<string, string>;
}

const FORBIDDEN_MUTATION_SOURCES = new Set<string>([
  'api-token',
  'platform-app',
  'host-runner',
  'cli-session',
  'proxy-session',
  'recovery-session',
  'automation',
]);

const VALID_CONCURRENCY_POLICIES = new Set<SubscriptionConcurrencyPolicy>([
  'skip',
  'queue',
  'cancel-in-progress',
]);

const VALID_DELIVERY_STATUSES = new Set<DeliveryStatus>([
  'pending',
  'admitted',
  'retry',
  'dead_letter',
  'suppressed',
  'rejected',
  'expired',
]);

const REPLAYABLE_DELIVERY_STATUSES = new Set<DeliveryStatus>([
  'dead_letter',
  'expired',
  'rejected',
]);

function isDuplicateSubscriptionError(err: unknown): boolean {
  if (isRevisionConflictError(err)) {
    return true;
  }
  if (!(err instanceof Error)) {
    return false;
  }
  return /unique index violation|UNIQUE constraint failed|already exists/i.test(err.message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      return undefined;
    }
    items.push(item);
  }
  return items;
}

function asStringMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string') {
      return undefined;
    }
    out[k] = v;
  }
  return out;
}

function asConcurrencyPolicy(value: unknown): SubscriptionConcurrencyPolicy | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  return VALID_CONCURRENCY_POLICIES.has(value as SubscriptionConcurrencyPolicy)
    ? (value as SubscriptionConcurrencyPolicy)
    : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function isRevisionConflictError(err: unknown): boolean {
  if (err instanceof SubscriptionConflictError) {
    return true;
  }
  if (!isRecord(err)) {
    return false;
  }
  return (
    err.statusCode === 409
    || err.code === 'REVISION_CONFLICT'
    || err.code === 'SUBSCRIPTION_CONFLICT'
    || err.code === 'AUTOMATION_GRANT_CONFLICT'
  );
}

function parseYamlScalar(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') {
    return true;
  }
  if (trimmed === 'false') {
    return false;
  }
  if (trimmed === 'null') {
    return null;
  }
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return Number(trimmed);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) {
      return [];
    }
    return inner.split(',').map((part) => parseYamlScalar(part));
  }
  return trimmed;
}

/**
 * Parses trigger import content supplied as either JSON or a simple YAML trigger
 * definition (`triggers: [...]`, top-level list `- ...`, or single mapping).
 */
function parseTriggerImportContent(content: string): unknown[] | null {
  const trimmed = content.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed;
      }
      if (isRecord(parsed) && Array.isArray(parsed.triggers)) {
        return parsed.triggers;
      }
      if (isRecord(parsed)) {
        return [parsed];
      }
      return null;
    } catch {
      return null;
    }
  }

  const lines = trimmed.split(/\r?\n/);
  const items: Array<Record<string, unknown>> = [];
  let current: Record<string, unknown> | null = null;
  let currentNestedKey: string | null = null;
  let itemBaseIndent = -1;
  let sawListItem = false;

  const ensureCurrent = (): Record<string, unknown> => {
    if (!current) {
      current = {};
      items.push(current);
    }
    return current;
  };

  for (const rawLine of lines) {
    const withoutComment = rawLine.trimStart().startsWith('#') ? '' : rawLine;
    if (!withoutComment.trim()) {
      continue;
    }
    const indent = withoutComment.length - withoutComment.trimStart().length;
    const text = withoutComment.trim();

    if (text === 'triggers:' && !sawListItem) {
      continue;
    }

    if (text.startsWith('- ')) {
      const rest = text.slice(2).trim();
      const colonIdx = rest.indexOf(':');
      if (colonIdx > 0 && (itemBaseIndent === -1 || indent <= itemBaseIndent)) {
        sawListItem = true;
        itemBaseIndent = indent;
        current = {};
        items.push(current);
        currentNestedKey = null;
        const key = rest.slice(0, colonIdx).trim();
        const val = rest.slice(colonIdx + 1).trim();
        if (val === '') {
          current[key] = {};
          currentNestedKey = key;
        } else {
          current[key] = parseYamlScalar(val);
        }
        continue;
      }
      if (current && currentNestedKey) {
        const existing = current[currentNestedKey];
        if (Array.isArray(existing)) {
          existing.push(parseYamlScalar(rest));
        } else {
          current[currentNestedKey] = [parseYamlScalar(rest)];
        }
        continue;
      }
      return null;
    }

    const colonIdx = text.indexOf(':');
    if (colonIdx <= 0) {
      return null;
    }
    const key = text.slice(0, colonIdx).trim();
    const val = text.slice(colonIdx + 1).trim();

    if (current && currentNestedKey && indent > itemBaseIndent + 2) {
      const target = current[currentNestedKey];
      if (isRecord(target)) {
        target[key] = parseYamlScalar(val);
        continue;
      }
    }

    if (current && itemBaseIndent >= 0 && indent <= itemBaseIndent) {
      currentNestedKey = null;
    }

    const obj = ensureCurrent();
    if (val === '') {
      obj[key] = {};
      currentNestedKey = key;
    } else {
      obj[key] = parseYamlScalar(val);
      currentNestedKey = null;
    }
  }

  return items.length > 0 ? items : null;
}

function computeImportRevision(existing: readonly TriggerSubscription[]): string {
  const snapshot = existing
    .filter((sub) => sub.deletedAt === undefined)
    .map((sub) => [sub.subscriptionId, sub.revision ?? 1, sub.enabled ? 1 : 0] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  const hash = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 16);
  return `rev_${hash}`;
}

function toSubscriptionRecord(sub: TriggerSubscription): SubscriptionRecord {
  return {
    subscriptionId: sub.subscriptionId,
    tenantId: sub.tenantId,
    projectId: sub.projectId,
    ...(sub.name !== undefined ? { name: sub.name } : {}),
    ...(sub.description !== undefined ? { description: sub.description } : {}),
    enabled: sub.enabled,
    source: sub.source,
    event: sub.event,
    ...(sub.match !== undefined ? { match: sub.match } : {}),
    workflowRef: sub.workflowRef,
    grantId: sub.grantId,
    ...(sub.inputMap !== undefined ? { inputMap: sub.inputMap } : sub.inputs !== undefined ? { inputs: sub.inputs } : {}),
    ...(sub.idempotencyKeyTemplate !== undefined ? { idempotencyKeyTemplate: sub.idempotencyKeyTemplate } : {}),
    ...(sub.concurrencyGroupTemplate !== undefined ? { concurrencyGroupTemplate: sub.concurrencyGroupTemplate } : {}),
    ...(sub.concurrencyPolicy !== undefined ? { concurrencyPolicy: sub.concurrencyPolicy } : {}),
    ...(sub.cooldownMs !== undefined ? { cooldownMs: sub.cooldownMs } : {}),
    ...(sub.maxRunsPerWindow !== undefined ? { maxRunsPerWindow: sub.maxRunsPerWindow } : {}),
    ...(sub.windowMs !== undefined ? { windowMs: sub.windowMs } : {}),
    ...(sub.maxCausationDepth !== undefined ? { maxCausationDepth: sub.maxCausationDepth } : {}),
    ...(sub.maxAttempts !== undefined ? { maxAttempts: sub.maxAttempts } : {}),
    ...(sub.ttlMs !== undefined ? { ttlMs: sub.ttlMs } : {}),
    ...(sub.trustedBranch !== undefined ? { trustedBranch: sub.trustedBranch } : sub.trustedRef !== undefined ? { trustedBranch: normalizeBranchRef(sub.trustedRef) } : {}),
    ...(sub.admissionPausedBy !== undefined ? { admissionPausedBy: sub.admissionPausedBy } : {}),
    ...(sub.pausedAt !== undefined ? { pausedAt: sub.pausedAt } : {}),
    ...(sub.resumedAt !== undefined ? { resumedAt: sub.resumedAt } : {}),
    ...(sub.deletedAt !== undefined ? { deletedAt: sub.deletedAt } : {}),
    ...(sub.revision !== undefined ? { revision: sub.revision } : {}),
  };
}

function parseYamlTriggerSpecs(raw: unknown[]): { ok: true; specs: YamlTriggerSpec[] } | { ok: false; message: string } {
  const specs: YamlTriggerSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const parsed = YamlTriggerSpecSchema.safeParse(raw[i]);
    if (!parsed.success) {
      return {
        ok: false,
        message: `Invalid trigger spec at index ${i}: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'root'} ${issue.message}`).join('; ')}`,
      };
    }
    specs.push(parsed.data);
  }
  return { ok: true, specs };
}

function normalizeBranchRef(ref: string): string {
  const trimmed = ref.trim();
  if (trimmed.startsWith('refs/heads/')) {
    return trimmed.slice('refs/heads/'.length);
  }
  return trimmed;
}

function isTrustedBranchRef(sourceRef: string, trustedBranches: ReadonlySet<string>): boolean {
  const raw = sourceRef.trim();
  if (
    raw.startsWith('refs/pull/') ||
    raw.startsWith('pull/') ||
    raw.startsWith('pr/')
  ) {
    return false;
  }
  return trustedBranches.has(normalizeBranchRef(raw));
}

function hasOperatorWritePermission(auth: AuthContext): boolean {
  return (
    permissionSetAllows(auth.permissions, PERMISSIONS.WORKFLOWS_WRITE) ||
    permissionSetAllows(auth.permissions, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE)
  );
}

function isProjectAllowed(auth: AuthContext, projectId: string): boolean {
  if (auth.projectId !== undefined && auth.projectId !== projectId) {
    return false;
  }
  if (auth.patAllowedProjectIds !== undefined && !auth.patAllowedProjectIds.includes(projectId)) {
    return false;
  }
  return true;
}

function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  projectId: string,
): AuthContext | null {
  const auth = request.authContext;
  if (!auth) {
    void sendAuthError(reply, 401, undefined, 'Authentication required.', 'KB_AUTH_REQUIRED');
    return null;
  }
  if (!isProjectAllowed(auth, projectId)) {
    void sendAuthError(
      reply,
      403,
      undefined,
      `Principal is not authorized for project "${projectId}".`,
      'KB_AUTH_FORBIDDEN',
    );
    return null;
  }
  return auth;
}

function requireOperatorMutation(
  request: FastifyRequest,
  reply: FastifyReply,
  projectId: string,
  securedMode: boolean,
  action: string,
): AuthContext | null {
  const auth = requireAuth(request, reply, projectId);
  if (!auth) {
    return null;
  }

  if (securedMode) {
    if (auth.source !== 'browser-session') {
      void sendAuthError(
        reply,
        403,
        action,
        `Credential source "${auth.source ?? 'unknown'}" cannot ${action}; browser-session is required.`,
        'KB_AUTH_FORBIDDEN',
      );
      return null;
    }
  } else if (auth.source && FORBIDDEN_MUTATION_SOURCES.has(auth.source)) {
    void sendAuthError(
      reply,
      403,
      action,
      `Credential source "${auth.source}" cannot ${action}.`,
      'KB_AUTH_FORBIDDEN',
    );
    return null;
  }

  if (!hasOperatorWritePermission(auth)) {
    void sendAuthError(
      reply,
      403,
      action,
      `Missing required permission to ${action}.`,
      'KB_AUTH_FORBIDDEN',
    );
    return null;
  }

  return auth;
}

function requirePauseAdmission(
  request: FastifyRequest,
  reply: FastifyReply,
  projectId: string,
  securedMode: boolean,
): { auth: AuthContext; kind: 'operator' | 'finops' } | null {
  const auth = requireAuth(request, reply, projectId);
  if (!auth) {
    return null;
  }

  const isOperatorSource =
    auth.source === 'browser-session' || (!securedMode && auth.source === 'local-studio');
  if (isOperatorSource && hasOperatorWritePermission(auth)) {
    return { auth, kind: 'operator' };
  }

  // Narrowly delegated automation principal carrying explicit `admission.pause` (no wildcard).
  const isAutomation = auth.source === 'automation' || Boolean(auth.automationId);
  if (
    isAutomation &&
    auth.permissions.includes('admission.pause') &&
    (!auth.projectId || auth.projectId === projectId)
  ) {
    return { auth, kind: 'finops' };
  }

  void sendAuthError(
    reply,
    403,
    'admission.pause',
    `Credential source "${auth.source ?? 'unknown'}" lacks permission to pause admission.`,
    'KB_AUTH_FORBIDDEN',
  );
  return null;
}

function parseImportItems(raw: unknown): ImportTriggerItem[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const items: ImportTriggerItem[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) {
      return null;
    }
    const source = asNonEmptyString(entry.source);
    const event = asNonEmptyString(entry.event);
    const workflowRef = asNonEmptyString(entry.workflowRef);
    if (!source || !event || !workflowRef) {
      return null;
    }
    items.push({
      ...(asNonEmptyString(entry.subscriptionId) !== undefined
        ? { subscriptionId: asNonEmptyString(entry.subscriptionId) }
        : {}),
      ...(asPositiveInt(entry.expectedRevision) !== undefined
        ? { expectedRevision: asPositiveInt(entry.expectedRevision) }
        : {}),
      ...(asNonEmptyString(entry.name) !== undefined ? { name: asNonEmptyString(entry.name) } : {}),
      ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
      source,
      event,
      ...(isRecord(entry.match) ? { match: entry.match } : {}),
      workflowRef,
      ...(typeof entry.enabled === 'boolean' ? { enabled: entry.enabled } : {}),
      ...(asNonEmptyString(entry.grantId) !== undefined
        ? { grantId: asNonEmptyString(entry.grantId) }
        : {}),
      ...(asStringArray(entry.requestedPermissions) !== undefined
        ? { requestedPermissions: asStringArray(entry.requestedPermissions) }
        : {}),
      ...(asStringArray(entry.requestedPluginIds) !== undefined
        ? { requestedPluginIds: asStringArray(entry.requestedPluginIds) }
        : {}),
      ...(asConcurrencyPolicy(entry.concurrencyPolicy) !== undefined
        ? { concurrencyPolicy: asConcurrencyPolicy(entry.concurrencyPolicy) }
        : {}),
      ...(asNonNegativeNumber(entry.cooldownMs) !== undefined
        ? { cooldownMs: asNonNegativeNumber(entry.cooldownMs) }
        : {}),
      ...(asPositiveInt(entry.maxRunsPerWindow) !== undefined
        ? { maxRunsPerWindow: asPositiveInt(entry.maxRunsPerWindow) }
        : {}),
      ...(asPositiveInt(entry.windowMs) !== undefined
        ? { windowMs: asPositiveInt(entry.windowMs) }
        : {}),
      ...(asPositiveInt(entry.maxCausationDepth) !== undefined
        ? { maxCausationDepth: asPositiveInt(entry.maxCausationDepth) }
        : {}),
      ...(asPositiveInt(entry.maxAttempts) !== undefined
        ? { maxAttempts: asPositiveInt(entry.maxAttempts) }
        : {}),
      ...(asPositiveInt(entry.ttlMs) !== undefined ? { ttlMs: asPositiveInt(entry.ttlMs) } : {}),
      ...(asNonEmptyString(entry.idempotencyKeyTemplate) !== undefined
        ? { idempotencyKeyTemplate: asNonEmptyString(entry.idempotencyKeyTemplate) }
        : {}),
      ...(asNonEmptyString(entry.concurrencyGroupTemplate) !== undefined
        ? { concurrencyGroupTemplate: asNonEmptyString(entry.concurrencyGroupTemplate) }
        : {}),
      ...(asStringMap(entry.inputMap) !== undefined
        ? { inputMap: asStringMap(entry.inputMap) }
        : {}),
    });
  }
  return items;
}

function sendConflict(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(409).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_WORKFLOW_CONFLICT', {
      message,
      hint: 'Refresh the current trigger or delivery state and retry.',
    }),
  });
}

function sendNotFound(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(404).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
      message,
      hint: 'Verify the trigger or delivery identifier and project scope, then retry.',
    }),
  });
}

function sendBadRequest(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(400).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      message,
      hint: 'Check the request fields and retry.',
    }),
  });
}

function sendNotImplemented(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(501).send({
    ok: false,
    error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED', {
      message,
      hint: 'Configure an automation grants store that supports insert-only createGrantOnly.',
    }),
  });
}

export function registerTriggerRoutes(
  app: FastifyInstance,
  options: RegisterTriggerRoutesOptions,
): void {
  const { subscriptions, subscriptionStore, eventInbox, automationGrants, auditLog, correlationRollup, resolveAllowedProjectIds } = options;
  const securedMode = options.securedMode ?? false;
  const defaultTrustedBranch = normalizeBranchRef(options.trustedBranches?.[0] ?? 'master');
  const trustedBranches = new Set(
    (options.trustedBranches ?? ['master']).map((b) => normalizeBranchRef(b)),
  );
  const now = options.now ?? Date.now;

  const routePrefixes = [
    '/api/v1/projects/:projectId',
    '/api/v1/projects/:projectId/workflow',
  ] as const;

  const setTriggerEnabled =
    (enabled: boolean) =>
    async (
      request: FastifyRequest<{ Params: { projectId: string; subscriptionId: string } }>,
      reply: FastifyReply,
    ) => {
      const { projectId, subscriptionId } = request.params;
      const action = enabled ? 'enable triggers' : 'disable triggers';
      const auth = requireOperatorMutation(request, reply, projectId, securedMode, action);
      if (!auth) {
        return;
      }

      const existing = await subscriptions.getById(subscriptionId);
      if (
        !existing ||
        existing.deletedAt !== undefined ||
        existing.tenantId !== auth.namespaceId ||
        existing.projectId !== projectId
      ) {
        return sendNotFound(reply, `Trigger "${subscriptionId}" not found.`);
      }

      const ts = now();
      let pausedAt = existing.pausedAt;
      let resumedAt = existing.resumedAt;
      if (!enabled && existing.enabled) {
        pausedAt = ts;
      } else if (enabled && !existing.enabled) {
        resumedAt = ts;
        if (pausedAt === undefined || pausedAt === null) {
          pausedAt = existing.updatedAt ?? ts;
        }
      }

      const updated = await subscriptions.update(subscriptionId, {
        enabled,
        ...(pausedAt !== undefined ? { pausedAt } : {}),
        ...(resumedAt !== undefined ? { resumedAt } : {}),
        updatedAt: ts,
        updatedBy: auth.userId,
      });

      return reply.code(200).send({
        ok: true,
        trigger: updated,
        id: updated.subscriptionId,
        enabled: updated.enabled,
      });
    };

  for (const prefix of routePrefixes) {
    // ── GET .../triggers ────────────────────────────────────────────────────

    app.get<{
      Params: { projectId: string };
      Querystring: { includeDeleted?: string; enabled?: string };
    }>(`${prefix}/triggers`, { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId } = request.params;
      const auth = requireAuth(request, reply, projectId);
      if (!auth) {
        return;
      }
      const includeDeleted = request.query.includeDeleted === 'true';
      const rawEnabled = request.query.enabled;
      let enabledFilter: boolean | undefined;
      if (rawEnabled !== undefined) {
        if (rawEnabled !== 'true' && rawEnabled !== 'false') {
          return sendBadRequest(reply, `Invalid enabled filter "${rawEnabled}". Expected "true" or "false".`);
        }
        enabledFilter = rawEnabled === 'true';
      }
      const allTriggers = await subscriptions.list({
        tenantId: auth.namespaceId,
        projectId,
        includeDeleted,
      });
      const triggers = enabledFilter === undefined
        ? allTriggers
        : allTriggers.filter((trigger) => trigger.enabled === enabledFilter);
      return reply.code(200).send({ ok: true, triggers });
    });

    // ── POST .../triggers/:subscriptionId/enable|disable ───────────────────

    app.post<{ Params: { projectId: string; subscriptionId: string } }>(
      `${prefix}/triggers/:subscriptionId/enable`,
      { config: { authScope: 'project' } }, setTriggerEnabled(true),
    );
    app.post<{ Params: { projectId: string; subscriptionId: string } }>(
      `${prefix}/triggers/:subscriptionId/disable`,
      { config: { authScope: 'project' } }, setTriggerEnabled(false),
    );

    // ── POST .../triggers ──────────────────────────────────────────────────

    app.post<{ Params: { projectId: string } }>(
      `${prefix}/triggers`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId } = request.params;
      const auth = requireOperatorMutation(request, reply, projectId, securedMode, 'create triggers');
      if (!auth) {
        return;
      }

      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      const body = request.body;
      const source = asNonEmptyString(body.source);
      const event = asNonEmptyString(body.event);
      const workflowRef = asNonEmptyString(body.workflowRef);
      if (!source || !event || !workflowRef) {
        return sendBadRequest(reply, 'source, event, and workflowRef are required.');
      }

      const requestedSubscriptionId = asNonEmptyString(body.subscriptionId);
      if (requestedSubscriptionId && (await subscriptions.getById(requestedSubscriptionId))) {
        return sendConflict(reply, `Trigger "${requestedSubscriptionId}" already exists.`);
      }
      const subscriptionId = requestedSubscriptionId ?? `sub_${randomUUID()}`;
      const requestedGrantId = asNonEmptyString(body.grantId);
      let grantId = requestedGrantId;
      let grant: AutomationGrantSummary | undefined;
      let createdNewGrant = false;

      if (isRecord(body.derivedGrant)) {
        if (!automationGrants) {
          return sendBadRequest(reply, 'derivedGrant requires automationGrants store.');
        }
        if (!automationGrants.createGrantOnly) {
          return sendNotImplemented(
            reply,
            'automationGrants.createGrantOnly is required to create derived grants on POST.',
          );
        }
        const targetGrantId = requestedGrantId ?? `grant_${randomUUID()}`;
        const allowedPluginIds = asStringArray(body.derivedGrant.allowedPluginIds) ?? [];
        const allowedPermissions = asStringArray(body.derivedGrant.allowedPermissions) ?? [];
        const shellRaw = isRecord(body.derivedGrant.shell) ? body.derivedGrant.shell : undefined;
        const shellAllow = shellRaw ? asStringArray(shellRaw.allow) : undefined;
        const grantInput: UpsertAutomationGrantParams = {
          grantId: targetGrantId,
          tenantId: auth.namespaceId,
          projectId,
          automationId: subscriptionId,
          trigger: 'event',
          allowedPluginIds,
          allowedPermissions,
          ...(shellAllow
            ? {
                shell: {
                  allow: shellAllow,
                  runtime: 'sandbox' as const,
                },
              }
            : {}),
          configuredByUserId: auth.userId,
        };
        try {
          grant = await automationGrants.createGrantOnly(grantInput);
        } catch (err) {
          if (isDuplicateSubscriptionError(err)) {
            return sendConflict(reply, err instanceof Error ? err.message : 'Trigger grant conflict');
          }
          throw err;
        }
        createdNewGrant = true;
        grantId = grant.grantId;
      }

      if (!grantId) {
        return sendBadRequest(reply, 'grantId or derivedGrant is required.');
      }

      let trigger: TriggerSubscription;
      try {
        trigger = await subscriptions.create({
          subscriptionId,
          tenantId: auth.namespaceId,
          projectId,
          enabled: typeof body.enabled === 'boolean' ? body.enabled : true,
          ...(asNonEmptyString(body.name) ? { name: asNonEmptyString(body.name) } : {}),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          source,
          event,
          ...(isRecord(body.match) ? { match: body.match } : {}),
          workflowRef,
          grantId,
          ...(asConcurrencyPolicy(body.concurrencyPolicy)
            ? { concurrencyPolicy: asConcurrencyPolicy(body.concurrencyPolicy) }
            : {}),
          ...(asNonNegativeNumber(body.cooldownMs) !== undefined
            ? { cooldownMs: asNonNegativeNumber(body.cooldownMs) }
            : {}),
          ...(asPositiveInt(body.maxRunsPerWindow) !== undefined
            ? { maxRunsPerWindow: asPositiveInt(body.maxRunsPerWindow) }
            : {}),
          ...(asPositiveInt(body.windowMs) !== undefined
            ? { windowMs: asPositiveInt(body.windowMs) }
            : {}),
          ...(asPositiveInt(body.maxCausationDepth) !== undefined
            ? { maxCausationDepth: asPositiveInt(body.maxCausationDepth) }
            : {}),
          ...(asPositiveInt(body.maxAttempts) !== undefined
            ? { maxAttempts: asPositiveInt(body.maxAttempts) }
            : {}),
          ...(asPositiveInt(body.ttlMs) !== undefined ? { ttlMs: asPositiveInt(body.ttlMs) } : {}),
          ...(asNonEmptyString(body.idempotencyKeyTemplate)
            ? { idempotencyKeyTemplate: asNonEmptyString(body.idempotencyKeyTemplate) }
            : {}),
          ...(asNonEmptyString(body.concurrencyGroupTemplate)
            ? { concurrencyGroupTemplate: asNonEmptyString(body.concurrencyGroupTemplate) }
            : {}),
          ...(isRecord(body.inputMap) ? { inputMap: body.inputMap } : {}),
          ...(isRecord(body.eventContract) &&
          typeof body.eventContract.version === 'number' &&
          typeof body.eventContract.schemaDigest === 'string' &&
          typeof body.eventContract.producerIdentity === 'string'
            ? {
                eventContract: {
                  version: body.eventContract.version,
                  schemaDigest: body.eventContract.schemaDigest,
                  producerIdentity: body.eventContract.producerIdentity,
                },
              }
            : {}),
          ...(asNonEmptyString(body.producerIdentity)
            ? { producerIdentity: asNonEmptyString(body.producerIdentity) }
            : {}),
          ...(asNonEmptyString(body.trustedRef) ? { trustedRef: asNonEmptyString(body.trustedRef) } : {}),
          ...(asNonEmptyString(body.sourceRef) ? { sourceRef: asNonEmptyString(body.sourceRef) } : {}),
          createdBy: auth.userId,
          updatedBy: auth.userId,
        });
      } catch (err) {
        if (grant && createdNewGrant && automationGrants) {
          try {
            if (automationGrants.deleteGrantIfRevision && grant.revision !== undefined) {
              await automationGrants.deleteGrantIfRevision(
                auth.namespaceId,
                grant.grantId,
                grant.revision,
              );
            } else if (automationGrants.deleteGrant) {
              await automationGrants.deleteGrant(auth.namespaceId, grant.grantId);
            }
          } catch (cleanupErr) {
            options.logger?.warn('Failed to roll back automation grant after trigger creation error', {
              subscriptionId,
              grantId: grant.grantId,
              error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
            });
          }
        }
        if (isDuplicateSubscriptionError(err)) {
          return sendConflict(reply, err instanceof Error ? err.message : 'Trigger conflict');
        }
        throw err;
      }

      return reply.code(201).send({
        ok: true,
        trigger,
        ...(grant ? { grant } : {}),
      });
    },
  );

  // ── PATCH /api/v1/projects/:projectId/triggers/:subscriptionId ────────────

  app.patch<{ Params: { projectId: string; subscriptionId: string } }>(
    `${prefix}/triggers/:subscriptionId`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, subscriptionId } = request.params;
      const auth = requireOperatorMutation(request, reply, projectId, securedMode, 'update triggers');
      if (!auth) {
        return;
      }

      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      const existing = await subscriptions.getById(subscriptionId);
      if (
        !existing ||
        existing.deletedAt !== undefined ||
        existing.tenantId !== auth.namespaceId ||
        existing.projectId !== projectId
      ) {
        return sendNotFound(reply, `Trigger "${subscriptionId}" not found.`);
      }

      const body = request.body;
      const expectedRevision = asPositiveInt(body.expectedRevision);
      if (
        expectedRevision !== undefined &&
        existing.revision !== undefined &&
        existing.revision !== expectedRevision
      ) {
        return sendConflict(
          reply,
          `Revision conflict for trigger "${subscriptionId}": expected ${expectedRevision}, found ${existing.revision}.`,
        );
      }

      const ts = now();
      let updatedGrant: AutomationGrantSummary | undefined;
      let previousGrant: AutomationGrantSummary | null = null;
      let createdNewGrant = false;
      if (isRecord(body.derivedGrant)) {
        if (!automationGrants) {
          return sendBadRequest(reply, 'derivedGrant requires automationGrants store.');
        }
        const targetGrantId = asNonEmptyString(body.grantId) ?? existing.grantId;
        previousGrant = automationGrants.getGrant
          ? await automationGrants.getGrant(auth.namespaceId, targetGrantId)
          : null;
        const allowedPluginIds = asStringArray(body.derivedGrant.allowedPluginIds) ?? [];
        const allowedPermissions = asStringArray(body.derivedGrant.allowedPermissions) ?? [];
        const hasExplicitShell = Object.prototype.hasOwnProperty.call(body.derivedGrant, 'shell');
        const shellRaw = isRecord(body.derivedGrant.shell) ? body.derivedGrant.shell : undefined;
        const shellAllow = shellRaw ? asStringArray(shellRaw.allow) : undefined;
        const nextShell =
          shellAllow !== undefined
            ? { allow: shellAllow, runtime: 'sandbox' as const }
            : hasExplicitShell && body.derivedGrant.shell === null
              ? undefined
              : previousGrant?.shell;
        const grantInput: UpsertAutomationGrantParams = {
          grantId: targetGrantId,
          tenantId: auth.namespaceId,
          projectId,
          automationId: subscriptionId,
          trigger: 'event',
          allowedPluginIds,
          allowedPermissions,
          ...(nextShell ? { shell: nextShell } : {}),
          configuredByUserId: auth.userId,
        };
        if (previousGrant) {
          if (previousGrant.revision !== undefined && automationGrants.updateGrantIfRevision) {
            const fenced = await automationGrants.updateGrantIfRevision(
              auth.namespaceId,
              targetGrantId,
              previousGrant.revision,
              grantInput,
            );
            if (!fenced) {
              return sendConflict(
                reply,
                `Revision conflict for trigger grant "${targetGrantId}": expected revision ${previousGrant.revision}.`,
              );
            }
            updatedGrant = fenced;
          } else {
            updatedGrant = await automationGrants.upsertGrant(grantInput);
          }
        } else {
          if (!automationGrants.createGrantOnly) {
            return sendNotImplemented(
              reply,
              'automationGrants.createGrantOnly is required to create derived grants on PATCH.',
            );
          }
          try {
            updatedGrant = await automationGrants.createGrantOnly(grantInput);
          } catch (err) {
            if (isDuplicateSubscriptionError(err)) {
              return sendConflict(
                reply,
                err instanceof Error ? err.message : `Trigger grant conflict for "${targetGrantId}".`,
              );
            }
            throw err;
          }
          createdNewGrant = true;
        }
      }

      const patch: UpdateSubscriptionInput = {
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(asNonEmptyString(body.name) ? { name: asNonEmptyString(body.name) } : {}),
        ...(typeof body.description === 'string' ? { description: body.description } : {}),
        ...(asNonEmptyString(body.source) ? { source: asNonEmptyString(body.source) } : {}),
        ...(asNonEmptyString(body.event) ? { event: asNonEmptyString(body.event) } : {}),
        ...(isRecord(body.match) ? { match: body.match } : {}),
        ...(asNonEmptyString(body.workflowRef)
          ? { workflowRef: asNonEmptyString(body.workflowRef) }
          : {}),
        ...(updatedGrant
          ? { grantId: updatedGrant.grantId }
          : asNonEmptyString(body.grantId)
            ? { grantId: asNonEmptyString(body.grantId) }
            : {}),
        ...(asConcurrencyPolicy(body.concurrencyPolicy)
          ? { concurrencyPolicy: asConcurrencyPolicy(body.concurrencyPolicy) }
          : {}),
        ...(asNonNegativeNumber(body.cooldownMs) !== undefined
          ? { cooldownMs: asNonNegativeNumber(body.cooldownMs) }
          : {}),
        ...(asPositiveInt(body.maxRunsPerWindow) !== undefined
          ? { maxRunsPerWindow: asPositiveInt(body.maxRunsPerWindow) }
          : {}),
        ...(asPositiveInt(body.windowMs) !== undefined
          ? { windowMs: asPositiveInt(body.windowMs) }
          : {}),
        ...(asPositiveInt(body.maxCausationDepth) !== undefined
          ? { maxCausationDepth: asPositiveInt(body.maxCausationDepth) }
          : {}),
        ...(asPositiveInt(body.maxAttempts) !== undefined
          ? { maxAttempts: asPositiveInt(body.maxAttempts) }
          : {}),
        ...(asPositiveInt(body.ttlMs) !== undefined ? { ttlMs: asPositiveInt(body.ttlMs) } : {}),
        ...(asNonEmptyString(body.idempotencyKeyTemplate)
          ? { idempotencyKeyTemplate: asNonEmptyString(body.idempotencyKeyTemplate) }
          : {}),
        ...(asNonEmptyString(body.concurrencyGroupTemplate)
          ? { concurrencyGroupTemplate: asNonEmptyString(body.concurrencyGroupTemplate) }
          : {}),
        ...(isRecord(body.inputMap) ? { inputMap: body.inputMap } : {}),
        ...(isRecord(body.eventContract) &&
        typeof body.eventContract.version === 'number' &&
        typeof body.eventContract.schemaDigest === 'string' &&
        typeof body.eventContract.producerIdentity === 'string'
          ? {
              eventContract: {
                version: body.eventContract.version,
                schemaDigest: body.eventContract.schemaDigest,
                producerIdentity: body.eventContract.producerIdentity,
              },
            }
          : {}),
        ...(typeof body.sourceUnavailable === 'boolean'
          ? { sourceUnavailable: body.sourceUnavailable }
          : {}),
        ...(typeof body.schemaReviewRequired === 'boolean'
          ? { schemaReviewRequired: body.schemaReviewRequired }
          : {}),
        ...(typeof body.permissionsUpdated === 'boolean'
          ? { permissionsUpdated: body.permissionsUpdated }
          : {}),
        ...(asNonEmptyString(body.producerIdentity)
          ? { producerIdentity: asNonEmptyString(body.producerIdentity) }
          : {}),
        ...(asNonEmptyString(body.trustedRef) ? { trustedRef: asNonEmptyString(body.trustedRef) } : {}),
        ...(asNonEmptyString(body.sourceRef) ? { sourceRef: asNonEmptyString(body.sourceRef) } : {}),
        updatedAt: ts,
        updatedBy: auth.userId,
      };

      let pausedAt = existing.pausedAt;
      let resumedAt = existing.resumedAt;
      if (body.enabled === false && existing.enabled) {
        pausedAt = ts;
      } else if (body.enabled === true && !existing.enabled) {
        resumedAt = ts;
        if (pausedAt === undefined || pausedAt === null) {
          pausedAt = existing.updatedAt ?? ts;
        }
      }

      try {
        const updated = await subscriptions.update(
          subscriptionId,
          {
            ...patch,
            ...(pausedAt !== undefined ? { pausedAt } : {}),
            ...(resumedAt !== undefined ? { resumedAt } : {}),
          },
          expectedRevision !== undefined ? { expectedRevision } : undefined,
        );
        return reply.code(200).send({
          ok: true,
          trigger: updated,
          ...(updatedGrant ? { grant: updatedGrant } : {}),
        });
      } catch (err) {
        if (updatedGrant && automationGrants) {
          try {
            if (previousGrant) {
              const snapshot: RestoreAutomationGrantSnapshot = {
                projectId: previousGrant.projectId ?? projectId,
                automationId: previousGrant.automationId ?? subscriptionId,
                trigger: previousGrant.trigger ?? 'event',
                allowedPluginIds: previousGrant.allowedPluginIds,
                allowedPermissions: previousGrant.allowedPermissions,
                ...(previousGrant.shell !== undefined
                  ? {
                      shell: {
                        allow: previousGrant.shell.allow,
                        ...(previousGrant.shell.runtime !== undefined
                          ? { runtime: previousGrant.shell.runtime }
                          : {}),
                      },
                    }
                  : {}),
                configuredByUserId: previousGrant.configuredByUserId ?? auth.userId,
              };
              if (automationGrants.restoreGrantIfRevision && updatedGrant.revision !== undefined) {
                const restored = await automationGrants.restoreGrantIfRevision(
                  auth.namespaceId,
                  updatedGrant.grantId,
                  updatedGrant.revision,
                  snapshot,
                );
                if (!restored) {
                  options.logger?.warn(
                    'Skipped automation grant rollback because a concurrent update changed its revision',
                    {
                      subscriptionId,
                      grantId: updatedGrant.grantId,
                      expectedRevision: updatedGrant.revision,
                    },
                  );
                }
              } else {
                await automationGrants.upsertGrant({
                  grantId: previousGrant.grantId,
                  tenantId: auth.namespaceId,
                  ...snapshot,
                });
              }
            } else if (createdNewGrant) {
              if (automationGrants.deleteGrantIfRevision && updatedGrant.revision !== undefined) {
                await automationGrants.deleteGrantIfRevision(
                  auth.namespaceId,
                  updatedGrant.grantId,
                  updatedGrant.revision,
                );
              } else if (automationGrants.deleteGrant) {
                await automationGrants.deleteGrant(auth.namespaceId, updatedGrant.grantId);
              }
            }
          } catch (rollbackErr) {
            options.logger?.warn('Failed to roll back automation grant after trigger update error', {
              subscriptionId,
              grantId: updatedGrant.grantId,
              error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
            });
          }
        }
        if (isRevisionConflictError(err)) {
          return sendConflict(reply, err instanceof Error ? err.message : 'Revision conflict');
        }
        throw err;
      }
    },
  );

  // ── POST /api/v1/projects/:projectId/triggers/:subscriptionId/pause-admission

  app.post<{ Params: { projectId: string; subscriptionId: string } }>(
    `${prefix}/triggers/:subscriptionId/pause-admission`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, subscriptionId } = request.params;
      const caller = requirePauseAdmission(request, reply, projectId, securedMode);
      if (!caller) {
        return;
      }

      const existing = await subscriptions.getById(subscriptionId);
      if (
        !existing ||
        existing.deletedAt !== undefined ||
        existing.tenantId !== caller.auth.namespaceId ||
        existing.projectId !== projectId
      ) {
        return sendNotFound(reply, `Trigger "${subscriptionId}" not found.`);
      }

      const body = isRecord(request.body) ? request.body : {};
      const rawPausedBy =
        body.pausedBy !== undefined ? body.pausedBy : body.admissionPausedBy;

      let nextPausedBy: AdmissionPausedBy;
      if (rawPausedBy === undefined) {
        nextPausedBy = caller.kind === 'finops' ? 'finops' : 'operator';
      } else if (rawPausedBy === 'finops' || rawPausedBy === 'operator' || rawPausedBy === null) {
        nextPausedBy = rawPausedBy;
      } else {
        return sendBadRequest(reply, 'pausedBy must be "finops", "operator", or null.');
      }

      // FinOps guard automation may ONLY pause admission with 'finops'; only operator may resume.
      if (caller.kind === 'finops' && nextPausedBy !== 'finops') {
        return sendAuthError(
          reply,
          403,
          'admission.pause',
          'Delegated admission.pause principal may only set admissionPausedBy to "finops".',
          'KB_AUTH_FORBIDDEN',
        );
      }

      const updated = await subscriptions.update(subscriptionId, {
        admissionPausedBy: nextPausedBy,
        updatedAt: now(),
        updatedBy: caller.auth.userId,
      });
      return reply.code(200).send({ ok: true, trigger: updated });
    },
  );

  // ── DELETE /api/v1/projects/:projectId/triggers/:subscriptionId ───────────

  app.delete<{ Params: { projectId: string; subscriptionId: string } }>(
    `${prefix}/triggers/:subscriptionId`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, subscriptionId } = request.params;
      const auth = requireOperatorMutation(request, reply, projectId, securedMode, 'delete triggers');
      if (!auth) {
        return;
      }

      const existing = await subscriptions.getById(subscriptionId);
      if (
        !existing ||
        existing.deletedAt !== undefined ||
        existing.tenantId !== auth.namespaceId ||
        existing.projectId !== projectId
      ) {
        return sendNotFound(reply, `Trigger "${subscriptionId}" not found.`);
      }

      const ts = now();
      const deleted = await subscriptions.softDelete(subscriptionId, { now: ts });
      let expiredDeliveries = 0;
      if (eventInbox.expirePendingDeliveriesForSubscription) {
        const result = await eventInbox.expirePendingDeliveriesForSubscription(
          projectId,
          subscriptionId,
          'subscription_deleted',
          ts,
        );
        expiredDeliveries = Array.isArray(result) ? result.length : result;
      }

      return reply.code(200).send({
        ok: true,
        trigger: deleted,
        expiredDeliveries,
      });
    },
  );

  // ── POST /api/v1/projects/:projectId/triggers/:subscriptionId/test ────────

  app.post<{ Params: { projectId: string; subscriptionId: string } }>(
    `${prefix}/triggers/:subscriptionId/test`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, subscriptionId } = request.params;
      const auth = requireOperatorMutation(request, reply, projectId, securedMode, 'test triggers');
      if (!auth) {
        return;
      }

      const subscription = await subscriptions.getById(subscriptionId);
      if (
        !subscription ||
        subscription.deletedAt !== undefined ||
        subscription.tenantId !== auth.namespaceId ||
        subscription.projectId !== projectId
      ) {
        return sendNotFound(reply, `Trigger "${subscriptionId}" not found.`);
      }

      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      let rawEvent: Record<string, unknown>;
      if (isRecord(request.body.event)) {
        rawEvent = request.body.event;
      } else if ('payload' in request.body) {
        const rawPayload = request.body.payload;
        if (isRecord(rawPayload) && typeof rawPayload.type === 'string' && isRecord(rawPayload.data)) {
          rawEvent = rawPayload;
        } else {
          rawEvent = {
            data: isRecord(rawPayload) ? rawPayload : { value: rawPayload },
          };
        }
      } else {
        return sendBadRequest(reply, 'Request body must include an event or payload object.');
      }

      const event: PlatformEvent = {
        id: asNonEmptyString(rawEvent.id) ?? 'evt_dry_run',
        type: asNonEmptyString(rawEvent.type) ?? subscription.event,
        source: asNonEmptyString(rawEvent.source) ?? subscription.source,
        occurredAt: asNonEmptyString(rawEvent.occurredAt) ?? new Date(now()).toISOString(),
        tenantId: asNonEmptyString(rawEvent.tenantId) ?? auth.namespaceId,
        projectId: asNonEmptyString(rawEvent.projectId) ?? projectId,
        data: isRecord(rawEvent.data) ? rawEvent.data : {},
        ...(asNonEmptyString(rawEvent.subject) ? { subject: asNonEmptyString(rawEvent.subject) } : {}),
        ...(asNonEmptyString(rawEvent.correlationId)
          ? { correlationId: asNonEmptyString(rawEvent.correlationId) }
          : {}),
        ...(asNonEmptyString(rawEvent.causationId)
          ? { causationId: asNonEmptyString(rawEvent.causationId) }
          : {}),
      };

      const matched = evaluateEventMatch(subscription, event);
      const renderedInputs = renderTriggerInputs(subscription.inputMap ?? subscription.inputs, event, subscription);
      const idempotencyKey = computeTriggerIdempotencyKey(subscription, event, {
        deliveryId: 'dlv_dry_run',
      });
      const concurrencyGroup = computeTriggerConcurrencyGroup(subscription, event);

      let schemaValid = true;
      const diagnostics: string[] = [];
      let reason: string | undefined;

      if (subscription.source.startsWith('plugin:') && options.projectEventManifests) {
        const pluginId = subscription.source.slice('plugin:'.length);
        const manifests = await options.projectEventManifests(projectId, auth.namespaceId);
        const manifest = manifests.find((m) => m.id === pluginId);
        const targetVersion =
          subscription.eventContract?.version ??
          (typeof rawEvent.schemaVersion === 'number' ? rawEvent.schemaVersion : 1);
        const resolved = manifest
          ? resolveAuthorizedPluginEventDeclaration(manifest, event.type, targetVersion)
          : null;
        if (resolved) {
          const schemaCheck = validatePayloadAgainstJsonSchema(event.data, resolved.schema);
          if (!schemaCheck.valid) {
            schemaValid = false;
            reason = schemaCheck.code;
            for (const issue of schemaCheck.issues) {
              diagnostics.push(`${issue.path}: ${issue.message}`);
            }
          }
        }
      }

      if (!matched && !reason) {
        reason = 'event_match_failed';
        diagnostics.push('Sample event did not satisfy subscription source, event type, or match filter.');
      }

      const grant = automationGrants?.getGrant
        ? await automationGrants.getGrant(auth.namespaceId, subscription.grantId)
        : null;
      const requiredPermissions = grant ? [...grant.allowedPermissions] : [];

      return reply.code(200).send({
        ok: true,
        dryRun: true,
        schemaValid,
        matched,
        ...(reason !== undefined ? { reason } : {}),
        inputs: renderedInputs,
        mappedInputs: renderedInputs,
        renderedInputs,
        diagnostics,
        requiredPermissions,
        idempotencyKey,
        ...(concurrencyGroup !== undefined ? { concurrencyGroup } : {}),
        runsCreated: 0,
      });
    },
  );

  // ── POST /api/v1/projects/:projectId/triggers/import/preview ──────────────

  async function evaluateImportPlan(
    tenantId: string,
    projectId: string,
    items: ImportTriggerItem[],
  ) {
    const plan: Array<{
      item: ImportTriggerItem;
      existing: TriggerSubscription | null;
      action: 'create' | 'update' | 'conflict';
      wouldReenablePaused: boolean;
      preservedPausedState: boolean;
      widensGrant: boolean;
      requiresGrantConfirmation: boolean;
      revisionConflict: boolean;
      addedPermissions: string[];
    }> = [];

    for (const item of items) {
      const existing = item.subscriptionId
        ? await subscriptions.getById(item.subscriptionId)
        : null;
      const matchedExisting =
        existing &&
        existing.deletedAt === undefined &&
        existing.tenantId === tenantId &&
        existing.projectId === projectId
          ? existing
          : null;

      const revisionConflict = Boolean(
        matchedExisting &&
          item.expectedRevision !== undefined &&
          matchedExisting.revision !== undefined &&
          matchedExisting.revision !== item.expectedRevision,
      );
      const wouldReenablePaused = Boolean(
        matchedExisting && !matchedExisting.enabled && item.enabled === true,
      );

      let addedPermissions: string[] = [];
      const grantIdToCheck = item.grantId ?? matchedExisting?.grantId;
      if (grantIdToCheck && item.requestedPermissions && automationGrants?.getGrant) {
        const existingGrant = await automationGrants.getGrant(tenantId, grantIdToCheck);
        if (existingGrant) {
          const currentSet = new Set(existingGrant.allowedPermissions);
          addedPermissions = item.requestedPermissions.filter((p) => !currentSet.has(p));
        }
      }

      const widensGrant = addedPermissions.length > 0;
      const action = revisionConflict
        ? 'conflict'
        : matchedExisting
          ? 'update'
          : 'create';

      plan.push({
        item,
        existing: matchedExisting,
        action,
        wouldReenablePaused,
        preservedPausedState: wouldReenablePaused,
        widensGrant,
        requiresGrantConfirmation: widensGrant,
        revisionConflict,
        addedPermissions,
      });
    }

    return plan;
  }

  app.post<{ Params: { projectId: string } }>(
    `${prefix}/triggers/import/preview`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId } = request.params;
      const auth = requireOperatorMutation(
        request,
        reply,
        projectId,
        securedMode,
        'preview trigger import',
      );
      if (!auth) {
        return;
      }

      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      const sourceRef = asNonEmptyString(request.body.sourceRef);
      if (!sourceRef) {
        return sendBadRequest(reply, 'sourceRef is required.');
      }
      if (!isTrustedBranchRef(sourceRef, trustedBranches)) {
        return sendAuthError(
          reply,
          403,
          'triggers.import',
          `Untrusted import branch "${sourceRef}". Only trusted branches are allowed.`,
          'KB_AUTH_FORBIDDEN',
        );
      }

      const items = parseImportItems(request.body.triggers);
      if (!items) {
        return sendBadRequest(reply, 'triggers must be a valid array of trigger definitions.');
      }

      const plan = await evaluateImportPlan(auth.namespaceId, projectId, items);
      return reply.code(200).send({
        ok: true,
        sourceRef,
        hasConflicts: plan.some((p) => p.revisionConflict),
        items: plan.map((p) => ({
          subscriptionId: p.item.subscriptionId ?? p.existing?.subscriptionId,
          action: p.action,
          wouldReenablePaused: p.wouldReenablePaused,
          preservedPausedState: p.preservedPausedState,
          widensGrant: p.widensGrant,
          requiresGrantConfirmation: p.requiresGrantConfirmation,
          revisionConflict: p.revisionConflict,
          addedPermissions: p.addedPermissions,
        })),
      });
    },
  );

  // ── POST /api/v1/projects/:projectId/triggers/import/apply ────────────────

  app.post<{ Params: { projectId: string } }>(
    `${prefix}/triggers/import/apply`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId } = request.params;
      const auth = requireOperatorMutation(
        request,
        reply,
        projectId,
        securedMode,
        'apply trigger import',
      );
      if (!auth) {
        return;
      }

      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      const sourceRef = asNonEmptyString(request.body.sourceRef);
      if (!sourceRef) {
        return sendBadRequest(reply, 'sourceRef is required.');
      }
      if (!isTrustedBranchRef(sourceRef, trustedBranches)) {
        return sendAuthError(
          reply,
          403,
          'triggers.import',
          `Untrusted import branch "${sourceRef}". Only trusted branches are allowed.`,
          'KB_AUTH_FORBIDDEN',
        );
      }

      const items = parseImportItems(request.body.triggers);
      if (!items) {
        return sendBadRequest(reply, 'triggers must be a valid array of trigger definitions.');
      }

      const confirmReenablePaused = request.body.confirmReenablePaused === true;
      const confirmGrantWidening = request.body.confirmGrantWidening === true;

      // Check all CAS revisions up front so a conflict leaves DB completely unchanged.
      const plan = await evaluateImportPlan(auth.namespaceId, projectId, items);
      const conflict = plan.find((p) => p.revisionConflict);
      if (conflict) {
        return sendConflict(
          reply,
          `Stale revision for trigger "${conflict.item.subscriptionId}".`,
        );
      }

      const applied: TriggerSubscription[] = [];
      const skipped: Array<{ subscriptionId?: string; reason: string }> = [];
      const ts = now();

      for (const entry of plan) {
        const { item, existing, wouldReenablePaused, widensGrant } = entry;
        let grantId = item.grantId ?? existing?.grantId;

        if (widensGrant && confirmGrantWidening && automationGrants && grantId) {
          const currentGrant = automationGrants.getGrant
            ? await automationGrants.getGrant(auth.namespaceId, grantId)
            : null;
          const mergedPerms = Array.from(
            new Set([
              ...(currentGrant?.allowedPermissions ?? []),
              ...(item.requestedPermissions ?? []),
            ]),
          );
          const mergedPlugins = Array.from(
            new Set([
              ...(currentGrant?.allowedPluginIds ?? []),
              ...(item.requestedPluginIds ?? []),
            ]),
          );
          const upserted = await automationGrants.upsertGrant({
            grantId,
            tenantId: auth.namespaceId,
            projectId,
            automationId: item.subscriptionId ?? existing?.subscriptionId ?? item.workflowRef,
            trigger: 'event',
            allowedPluginIds: mergedPlugins,
            allowedPermissions: mergedPerms,
            configuredByUserId: auth.userId,
          });
          grantId = upserted.grantId;
        }

        if (!grantId) {
          skipped.push({
            ...(item.subscriptionId ? { subscriptionId: item.subscriptionId } : {}),
            reason: 'missing_grant_id',
          });
          continue;
        }

        if (existing) {
          const nextEnabled =
            wouldReenablePaused && !confirmReenablePaused
              ? false
              : (item.enabled ?? existing.enabled);

          try {
            const updated = await subscriptions.update(
              existing.subscriptionId,
              {
                source: item.source,
                event: item.event,
                workflowRef: item.workflowRef,
                grantId,
                enabled: nextEnabled,
                ...(item.name !== undefined ? { name: item.name } : {}),
                ...(item.description !== undefined ? { description: item.description } : {}),
                ...(item.match !== undefined ? { match: item.match } : {}),
                ...(item.concurrencyPolicy !== undefined
                  ? { concurrencyPolicy: item.concurrencyPolicy }
                  : {}),
                ...(item.cooldownMs !== undefined ? { cooldownMs: item.cooldownMs } : {}),
                ...(item.maxRunsPerWindow !== undefined
                  ? { maxRunsPerWindow: item.maxRunsPerWindow }
                  : {}),
                ...(item.windowMs !== undefined ? { windowMs: item.windowMs } : {}),
                ...(item.maxCausationDepth !== undefined
                  ? { maxCausationDepth: item.maxCausationDepth }
                  : {}),
                ...(item.maxAttempts !== undefined ? { maxAttempts: item.maxAttempts } : {}),
                ...(item.ttlMs !== undefined ? { ttlMs: item.ttlMs } : {}),
                ...(item.idempotencyKeyTemplate !== undefined
                  ? { idempotencyKeyTemplate: item.idempotencyKeyTemplate }
                  : {}),
                ...(item.concurrencyGroupTemplate !== undefined
                  ? { concurrencyGroupTemplate: item.concurrencyGroupTemplate }
                  : {}),
                ...(item.inputMap !== undefined ? { inputMap: item.inputMap } : {}),
                ...(nextEnabled && !existing.enabled ? { resumedAt: ts } : {}),
                trustedRef: sourceRef,
                updatedAt: ts,
                updatedBy: auth.userId,
              },
              item.expectedRevision !== undefined
                ? { expectedRevision: item.expectedRevision }
                : undefined,
            );
            applied.push(updated);
          } catch (err) {
            if (isRevisionConflictError(err)) {
              return sendConflict(reply, err instanceof Error ? err.message : 'Revision conflict');
            }
            throw err;
          }
        } else {
          const created = await subscriptions.create({
            ...(item.subscriptionId ? { subscriptionId: item.subscriptionId } : {}),
            tenantId: auth.namespaceId,
            projectId,
            source: item.source,
            event: item.event,
            workflowRef: item.workflowRef,
            grantId,
            enabled: item.enabled ?? true,
            ...(item.name !== undefined ? { name: item.name } : {}),
            ...(item.description !== undefined ? { description: item.description } : {}),
            ...(item.match !== undefined ? { match: item.match } : {}),
            ...(item.concurrencyPolicy !== undefined
              ? { concurrencyPolicy: item.concurrencyPolicy }
              : {}),
            ...(item.cooldownMs !== undefined ? { cooldownMs: item.cooldownMs } : {}),
            ...(item.maxRunsPerWindow !== undefined
              ? { maxRunsPerWindow: item.maxRunsPerWindow }
              : {}),
            ...(item.windowMs !== undefined ? { windowMs: item.windowMs } : {}),
            ...(item.maxCausationDepth !== undefined
              ? { maxCausationDepth: item.maxCausationDepth }
              : {}),
            ...(item.maxAttempts !== undefined ? { maxAttempts: item.maxAttempts } : {}),
            ...(item.ttlMs !== undefined ? { ttlMs: item.ttlMs } : {}),
            ...(item.idempotencyKeyTemplate !== undefined
              ? { idempotencyKeyTemplate: item.idempotencyKeyTemplate }
              : {}),
            ...(item.concurrencyGroupTemplate !== undefined
              ? { concurrencyGroupTemplate: item.concurrencyGroupTemplate }
              : {}),
            ...(item.inputMap !== undefined ? { inputMap: item.inputMap } : {}),
            trustedRef: sourceRef,
            createdBy: auth.userId,
            updatedBy: auth.userId,
          });
          applied.push(created);
        }
      }

      return reply.code(200).send({ ok: true, sourceRef, applied, skipped });
    },
  );

  // ── POST /api/v1/projects/:projectId/triggers/import (unified CLI route) ─

  app.post<{ Params: { projectId: string } }>(
    `${prefix}/triggers/import`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId } = request.params;
      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      const body = request.body;
      const isApply = body.apply === true;
      const auth = requireOperatorMutation(
        request,
        reply,
        projectId,
        securedMode,
        isApply ? 'apply trigger import' : 'preview trigger import',
      );
      if (!auth) {
        return;
      }

      const sourceRef =
        asNonEmptyString(body.sourceRef)
        ?? asNonEmptyString(body.ref)
        ?? defaultTrustedBranch;
      if (!isTrustedBranchRef(sourceRef, trustedBranches)) {
        return sendAuthError(
          reply,
          403,
          'triggers.import',
          `Untrusted import branch "${sourceRef}". Only trusted branches are allowed.`,
          'KB_AUTH_FORBIDDEN',
        );
      }

      let rawItems: unknown[] | null = null;
      if (Array.isArray(body.triggers)) {
        rawItems = body.triggers;
      } else if (typeof body.content === 'string') {
        rawItems = parseTriggerImportContent(body.content);
      }
      if (!rawItems) {
        return sendBadRequest(
          reply,
          'Provide either a triggers array or valid YAML/JSON content.',
        );
      }

      const parsedSpecs = parseYamlTriggerSpecs(rawItems);
      if (!parsedSpecs.ok) {
        return sendBadRequest(reply, parsedSpecs.message);
      }

      const existingSubs = await subscriptions.list({
        tenantId: auth.namespaceId,
        projectId,
        includeDeleted: false,
      });
      const currentRevision = computeImportRevision(existingSubs);
      const plan = planYamlTriggerImport(
        existingSubs.map(toSubscriptionRecord),
        parsedSpecs.specs,
        normalizeBranchRef(sourceRef),
      );
      const changes = plan.entries.map((entry) => ({
        id: entry.subscriptionId,
        action: entry.action,
        ...(entry.reason ? { reason: entry.reason } : {}),
      }));
      const warnings = plan.entries
        .filter((entry) => entry.action === 'paused_preserved' || entry.action === 'grant_expansion_blocked' || entry.action === 'conflict')
        .map((entry) => `${entry.subscriptionId}: ${entry.reason ?? entry.action}`);

      if (!isApply) {
        return reply.code(200).send({
          ok: true,
          mode: 'preview',
          revision: currentRevision,
          sourceRef,
          changes,
          warnings,
          hasConflicts: plan.entries.some((entry) => entry.action === 'conflict'),
          items: plan.entries.map((entry) => ({
            subscriptionId: entry.subscriptionId,
            action: entry.action,
            reason: entry.reason,
            expectedRevision: entry.expectedRevision,
            changedFields: entry.changedFields,
            preservedPausedState: Boolean(entry.hasPausedConflict),
            requiresGrantConfirmation: Boolean(entry.hasGrantExpansion),
          })),
        });
      }

      const expectedRevision = asNonEmptyString(body.expectedRevision);
      if (!expectedRevision) {
        return sendBadRequest(reply, 'expectedRevision is required when apply is true.');
      }
      if (expectedRevision !== currentRevision) {
        return sendConflict(
          reply,
          `Trigger import revision conflict: expected "${expectedRevision}", current is "${currentRevision}".`,
        );
      }

      const confirmPausedReenable =
        body.confirmPausedReenable === true || body.confirmReenablePaused === true;
      const confirmGrantChanges =
        body.confirmGrantChanges === true || body.confirmGrantWidening === true;

      try {
        let createdRecords: TriggerSubscription[] = [];
        let updatedRecords: TriggerSubscription[] = [];
        let skippedRecords: Array<{ readonly subscriptionId: string; readonly reason: string }> = [];

        if (subscriptionStore) {
          const result = await applyYamlTriggerImport(plan, {
            store: subscriptionStore,
            tenantId: auth.namespaceId,
            projectId,
            confirmPausedReenable,
            confirmGrantChanges,
          });
          createdRecords = result.created;
          updatedRecords = result.updated;
          skippedRecords = result.skipped;
        } else {
          const ts = now();
          for (const entry of plan.entries) {
            if (entry.action === 'unchanged') {
              skippedRecords.push({ subscriptionId: entry.subscriptionId, reason: 'unchanged' });
              continue;
            }
            if (entry.action === 'conflict') {
              skippedRecords.push({
                subscriptionId: entry.subscriptionId,
                reason: entry.reason ?? 'conflict',
              });
              continue;
            }
            if (entry.action === 'create') {
              const created = await subscriptions.create({
                subscriptionId: entry.spec.subscriptionId,
                tenantId: auth.namespaceId,
                projectId,
                source: entry.spec.source,
                event: entry.spec.event,
                workflowRef: entry.spec.workflowRef,
                grantId: entry.spec.grantId,
                enabled: entry.spec.enabled ?? true,
                ...(entry.spec.name !== undefined ? { name: entry.spec.name } : {}),
                ...(entry.spec.description !== undefined ? { description: entry.spec.description } : {}),
                ...(entry.spec.match !== undefined ? { match: entry.spec.match } : {}),
                ...(entry.spec.inputs !== undefined ? { inputMap: entry.spec.inputs } : {}),
                ...(entry.spec.concurrencyPolicy !== undefined
                  ? { concurrencyPolicy: entry.spec.concurrencyPolicy }
                  : {}),
                ...(entry.spec.cooldownMs !== undefined ? { cooldownMs: entry.spec.cooldownMs } : {}),
                ...(entry.spec.maxRunsPerWindow !== undefined
                  ? { maxRunsPerWindow: entry.spec.maxRunsPerWindow }
                  : {}),
                ...(entry.spec.windowMs !== undefined ? { windowMs: entry.spec.windowMs } : {}),
                ...(entry.spec.maxCausationDepth !== undefined
                  ? { maxCausationDepth: entry.spec.maxCausationDepth }
                  : {}),
                ...(entry.spec.maxAttempts !== undefined ? { maxAttempts: entry.spec.maxAttempts } : {}),
                ...(entry.spec.ttlMs !== undefined ? { ttlMs: entry.spec.ttlMs } : {}),
                ...(entry.spec.idempotencyKeyTemplate !== undefined
                  ? { idempotencyKeyTemplate: entry.spec.idempotencyKeyTemplate }
                  : {}),
                ...(entry.spec.concurrencyGroupTemplate !== undefined
                  ? { concurrencyGroupTemplate: entry.spec.concurrencyGroupTemplate }
                  : {}),
                trustedRef: sourceRef,
                createdBy: auth.userId,
                updatedBy: auth.userId,
              });
              createdRecords.push(created);
              continue;
            }
            if (entry.hasGrantExpansion && !confirmGrantChanges) {
              skippedRecords.push({
                subscriptionId: entry.subscriptionId,
                reason: 'grant_expansion_requires_confirmation',
              });
              continue;
            }
            const preservePaused = Boolean(entry.hasPausedConflict && !confirmPausedReenable);
            const nonEnabledChanges = entry.changedFields.filter((f) => f !== 'enabled');
            if (preservePaused && nonEnabledChanges.length === 0) {
              skippedRecords.push({
                subscriptionId: entry.subscriptionId,
                reason: 'paused_subscription_preserved',
              });
              continue;
            }
            const nextEnabled = preservePaused
              ? false
              : (entry.spec.enabled ?? entry.existing?.enabled ?? true);
            const updated = await subscriptions.update(
              entry.subscriptionId,
              {
                source: entry.spec.source,
                event: entry.spec.event,
                workflowRef: entry.spec.workflowRef,
                grantId: entry.spec.grantId,
                enabled: nextEnabled,
                ...(entry.spec.name !== undefined ? { name: entry.spec.name } : {}),
                ...(entry.spec.description !== undefined ? { description: entry.spec.description } : {}),
                ...(entry.spec.match !== undefined ? { match: entry.spec.match } : {}),
                ...(entry.spec.inputs !== undefined ? { inputMap: entry.spec.inputs } : {}),
                ...(entry.spec.concurrencyPolicy !== undefined
                  ? { concurrencyPolicy: entry.spec.concurrencyPolicy }
                  : {}),
                ...(entry.spec.cooldownMs !== undefined ? { cooldownMs: entry.spec.cooldownMs } : {}),
                ...(entry.spec.maxRunsPerWindow !== undefined
                  ? { maxRunsPerWindow: entry.spec.maxRunsPerWindow }
                  : {}),
                ...(entry.spec.windowMs !== undefined ? { windowMs: entry.spec.windowMs } : {}),
                ...(entry.spec.maxCausationDepth !== undefined
                  ? { maxCausationDepth: entry.spec.maxCausationDepth }
                  : {}),
                ...(entry.spec.maxAttempts !== undefined ? { maxAttempts: entry.spec.maxAttempts } : {}),
                ...(entry.spec.ttlMs !== undefined ? { ttlMs: entry.spec.ttlMs } : {}),
                ...(entry.spec.idempotencyKeyTemplate !== undefined
                  ? { idempotencyKeyTemplate: entry.spec.idempotencyKeyTemplate }
                  : {}),
                ...(entry.spec.concurrencyGroupTemplate !== undefined
                  ? { concurrencyGroupTemplate: entry.spec.concurrencyGroupTemplate }
                  : {}),
                trustedRef: sourceRef,
                updatedAt: ts,
                updatedBy: auth.userId,
              },
              entry.expectedRevision !== undefined
                ? { expectedRevision: entry.expectedRevision }
                : undefined,
            );
            updatedRecords.push(updated);
          }
        }

        const refreshedSubs = await subscriptions.list({
          tenantId: auth.namespaceId,
          projectId,
          includeDeleted: false,
        });
        const nextRevision = computeImportRevision(refreshedSubs);
        const keptPaused = plan.entries
          .filter((entry) => entry.hasPausedConflict && !confirmPausedReenable)
          .map((entry) => entry.subscriptionId);

        return reply.code(200).send({
          ok: true,
          mode: 'apply',
          revision: nextRevision,
          sourceRef,
          applied: createdRecords.length + updatedRecords.length,
          created: createdRecords,
          updated: updatedRecords,
          skipped: skippedRecords,
          keptPaused,
          warnings,
        });
      } catch (err) {
        if (isRevisionConflictError(err)) {
          return sendConflict(reply, err instanceof Error ? err.message : 'Revision conflict');
        }
        throw err;
      }
    },
  );

  // ── GET /api/v1/projects/:projectId/deliveries ────────────────────────────

  app.get<{
    Params: { projectId: string };
    Querystring: {
      subscriptionId?: string;
      triggerId?: string;
      eventId?: string;
      status?: string;
      limit?: string;
    };
  }>(`${prefix}/deliveries`, { config: { authScope: 'project' } }, async (request, reply) => {
    const { projectId } = request.params;
    const auth = requireAuth(request, reply, projectId);
    if (!auth) {
      return;
    }

    if (!eventInbox.listDeliveries) {
      return sendBadRequest(reply, 'Delivery listing is not configured.');
    }

    const rawStatus = request.query.status;
    let statusFilter: DeliveryStatus | undefined;
    if (rawStatus !== undefined) {
      if (!VALID_DELIVERY_STATUSES.has(rawStatus as DeliveryStatus)) {
        return sendBadRequest(reply, `Invalid delivery status "${rawStatus}".`);
      }
      statusFilter = rawStatus as DeliveryStatus;
    }
    const rawLimit = request.query.limit ? Number(request.query.limit) : undefined;
    const limit =
      rawLimit !== undefined && Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, 500)
        : undefined;

    const subscriptionId = request.query.subscriptionId ?? request.query.triggerId;
    const deliveries = await eventInbox.listDeliveries({
      tenantId: auth.namespaceId,
      projectId,
      ...(subscriptionId ? { subscriptionId } : {}),
      ...(request.query.eventId ? { eventId: request.query.eventId } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return reply.code(200).send({ ok: true, deliveries });
  });

  // ── POST /api/v1/projects/:projectId/deliveries/:deliveryId/replay ────────

  app.post<{ Params: { projectId: string; deliveryId: string } }>(
    `${prefix}/deliveries/:deliveryId/replay`,
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, deliveryId } = request.params;
      const auth = requireOperatorMutation(
        request,
        reply,
        projectId,
        securedMode,
        'replay deliveries',
      );
      if (!auth) {
        return;
      }

      if (!eventInbox.replayDelivery) {
        return sendBadRequest(reply, 'Delivery replay is not configured.');
      }

      let original: DeliveryRecord | undefined;
      if (eventInbox.listDeliveries) {
        const matches = await eventInbox.listDeliveries({
          tenantId: auth.namespaceId,
          projectId,
        });
        original = matches.find((d) => d.deliveryId === deliveryId);
        if (!original) {
          return sendNotFound(reply, `Delivery "${deliveryId}" not found.`);
        }
        if (!REPLAYABLE_DELIVERY_STATUSES.has(original.status)) {
          return sendConflict(
            reply,
            `Delivery "${deliveryId}" in status "${original.status}" cannot be replayed (allowed: dead_letter, expired, rejected)`,
          );
        }
      }

      // Fail-closed: persist the audit record BEFORE mutating the inbox so an
      // audit write failure never leaves an unaudited replay delivery behind.
      if (auditLog) {
        await auditLog.append({
          tenantId: auth.namespaceId,
          action: 'trigger.delivery.replay',
          actorId: auth.userId,
          targetId: deliveryId,
          outcome: 'allow',
          details: {
            projectId,
            ...(original
              ? {
                  subscriptionId: original.subscriptionId,
                  eventId: original.eventId,
                  originalStatus: original.status,
                }
              : {}),
          },
        });
      }

      const ts = now();
      let replayed;
      try {
        replayed = await eventInbox.replayDelivery(deliveryId, auth.userId, ts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (auditLog) {
          try {
            await auditLog.append({
              tenantId: auth.namespaceId,
              action: 'trigger.delivery.replay',
              actorId: auth.userId,
              targetId: deliveryId,
              outcome: 'deny',
              code: message.includes('not found')
                ? 'KB_RUNTIME_RESOURCE_NOT_FOUND'
                : 'KB_RUNTIME_WORKFLOW_CONFLICT',
              details: {
                projectId,
                reason: message,
                compensating: true,
                ...(original
                  ? { subscriptionId: original.subscriptionId, eventId: original.eventId }
                  : {}),
              },
            });
          } catch (auditErr) {
            options.logger?.warn('Failed to append compensating replay failure audit entry', {
              deliveryId,
              error: auditErr instanceof Error ? auditErr.message : String(auditErr),
            });
          }
        }
        if (message.includes('not found')) {
          return sendNotFound(reply, message);
        }
        return sendConflict(reply, message);
      }

      return reply.code(202).send({ ok: true, delivery: replayed });
    },
  );

  // ── GET /api/v1/projects/:projectId/correlations ──────────────────────────

  app.get<{
    Params: { projectId: string };
    Querystring: { limit?: string };
  }>(`${prefix}/correlations`, { config: { authScope: 'project' } }, async (request, reply) => {
    const { projectId } = request.params;
    const auth = requireAuth(request, reply, projectId);
    if (!auth) {
      return;
    }
    if (!correlationRollup) {
      return reply.code(503).send({
        ok: false,
        error: {
          code: 'KB_SERVICE_UNAVAILABLE',
          message: 'Correlation rollup store is not configured.',
        },
      });
    }

    const rawLimit = request.query.limit ? Number(request.query.limit) : undefined;
    const limit =
      rawLimit !== undefined && Number.isInteger(rawLimit) && rawLimit > 0
        ? Math.min(rawLimit, 100)
        : undefined;

    const correlations = await correlationRollup.listRollups({
      tenantId: auth.namespaceId,
      allowedProjectIds: new Set([projectId]),
      ...(limit !== undefined ? { limit } : {}),
    });
    return reply.code(200).send({ ok: true, correlations });
  });
  }

  // ── RBAC-filtered correlation rollup routes (ADR-0071 / S-444.5) ──────────

  app.get<{
    Params: { projectId: string; correlationId: string };
  }>('/api/v1/projects/:projectId/correlations/:correlationId/rollup', { config: { authScope: 'project' } }, async (request, reply) => {
    const { projectId, correlationId } = request.params;
    const auth = requireAuth(request, reply, projectId);
    if (!auth) {
      return;
    }
    if (!correlationRollup) {
      return reply.code(503).send({
        ok: false,
        error: {
          code: 'KB_SERVICE_UNAVAILABLE',
          message: 'Correlation rollup store is not configured.',
        },
      });
    }
    const rollup = await correlationRollup.getRollup({
      tenantId: auth.namespaceId,
      correlationId,
      allowedProjectIds: new Set([projectId]),
    });
    return reply.code(200).send({ ok: true, rollup });
  });

  app.get<{
    Params: { correlationId: string };
    Querystring: { projectIds?: string };
  }>('/api/v1/correlations/:correlationId/rollup', { config: { authScope: 'project' } }, async (request, reply) => {
    const auth = request.authContext;
    if (!auth) {
      void sendAuthError(reply, 401, undefined, 'Authentication required.', 'KB_AUTH_REQUIRED');
      return;
    }
    if (!correlationRollup) {
      return reply.code(503).send({
        ok: false,
        error: {
          code: 'KB_SERVICE_UNAVAILABLE',
          message: 'Correlation rollup store is not configured.',
        },
      });
    }

    const { correlationId } = request.params;
    let allowedProjectIds: Set<string>;
    if (resolveAllowedProjectIds) {
      allowedProjectIds = new Set(await resolveAllowedProjectIds(auth, correlationId));
    } else if (auth.patAllowedProjectIds !== undefined) {
      allowedProjectIds = new Set(
        auth.projectId !== undefined
          ? auth.patAllowedProjectIds.filter((pid) => pid === auth.projectId)
          : auth.patAllowedProjectIds,
      );
    } else if (auth.projectId !== undefined) {
      allowedProjectIds = new Set([auth.projectId]);
    } else {
      allowedProjectIds = new Set<string>();
    }

    // Optional query parameter can narrow — never widen — the caller's authorized set.
    if (typeof request.query.projectIds === 'string' && request.query.projectIds.trim().length > 0) {
      const requested = new Set(
        request.query.projectIds
          .split(',')
          .map((pid) => pid.trim())
          .filter((pid) => pid.length > 0),
      );
      allowedProjectIds = new Set(
        [...allowedProjectIds].filter((pid) => requested.has(pid)),
      );
    }

    const rollup = await correlationRollup.getRollup({
      tenantId: auth.namespaceId,
      correlationId,
      allowedProjectIds,
    });
    return reply.code(200).send({ ok: true, rollup });
  });

  // ── GET /api/v1/projects/:projectId/plugins/:pluginId/dependent-triggers ──

  app.get<{
    Params: { projectId: string; pluginId: string };
  }>(
    '/api/v1/projects/:projectId/plugins/:pluginId/dependent-triggers',
    { config: { authScope: 'project' } },
    async (request, reply) => {
      const { projectId, pluginId } = request.params;
      const auth = requireAuth(request, reply, projectId);
      if (!auth) {
        return;
      }

      const targetSource = `plugin:${pluginId}`;
      const subs = await subscriptions.list({
        tenantId: auth.namespaceId,
        projectId,
        includeDeleted: false,
      });
      const dependent = subs.filter((sub) => sub.source === targetSource);

      return reply.code(200).send({
        ok: true,
        data: {
          pluginId,
          count: dependent.length,
          triggers: dependent.map((sub) => ({
            subscriptionId: sub.subscriptionId,
            ...(sub.name !== undefined ? { name: sub.name } : {}),
            event: sub.event,
            workflowRef: sub.workflowRef,
            enabled: sub.enabled,
            sourceUnavailable: Boolean(sub.sourceUnavailable),
            schemaReviewRequired: Boolean(sub.schemaReviewRequired),
          })),
        },
      });
    },
  );

  // ── POST /api/v1/projects/:projectId/plugins/:pluginId/source-lifecycle ───

  app.post<{
    Params: { projectId: string; pluginId: string };
  }>(
    '/api/v1/projects/:projectId/plugins/:pluginId/source-lifecycle',
    { config: { authScope: 'project' } },
    async (request, reply) => {
      const { projectId, pluginId } = request.params;
      const auth = requireOperatorMutation(
        request,
        reply,
        projectId,
        securedMode,
        'manage plugin event source lifecycle',
      );
      if (!auth) {
        return;
      }

      if (!isRecord(request.body)) {
        return sendBadRequest(reply, 'Request body must be a JSON object.');
      }
      const action = request.body.action;
      if (action !== 'disable' && action !== 'uninstall' && action !== 'upgrade') {
        return sendBadRequest(reply, 'action must be "disable", "uninstall", or "upgrade".');
      }

      const targetSource = `plugin:${pluginId}`;
      const subs = await subscriptions.list({
        tenantId: auth.namespaceId,
        projectId,
        includeDeleted: false,
      });
      const matching = subs.filter((sub) => sub.source === targetSource);
      const ts = now();

      if (action === 'disable' || action === 'uninstall') {
        const affectedSubscriptionIds: string[] = [];
        let expiredDeliveries = 0;

        for (const sub of matching) {
          await subscriptions.update(sub.subscriptionId, {
            sourceUnavailable: true,
            enabled: false,
            pausedAt: ts,
            updatedAt: ts,
            updatedBy: auth.userId,
          });
          affectedSubscriptionIds.push(sub.subscriptionId);

          if (eventInbox.expirePendingDeliveriesForSubscription) {
            const expired = await eventInbox.expirePendingDeliveriesForSubscription(
              projectId,
              sub.subscriptionId,
              'source_unavailable',
              ts,
            );
            expiredDeliveries += Array.isArray(expired) ? expired.length : expired;
          }
        }

        return reply.code(200).send({
          ok: true,
          data: {
            pluginId,
            action,
            affectedSubscriptionIds,
            expiredDeliveries,
          },
        });
      }

      // action === 'upgrade'
      const oldSchemas = isRecord(request.body.oldSchemas) ? request.body.oldSchemas : {};
      const newSchemas = isRecord(request.body.newSchemas) ? request.body.newSchemas : {};
      const compatibleUpdated: string[] = [];
      const reviewRequired: Array<{ subscriptionId: string; diff: EventSchemaDiff }> = [];

      for (const sub of matching) {
        const version = sub.eventContract?.version ?? 1;
        const versionedKey = `${sub.event}@${version}`;
        const rawOld = oldSchemas[versionedKey] ?? oldSchemas[sub.event];
        const rawNew = newSchemas[versionedKey] ?? newSchemas[sub.event];
        if (!isRecord(rawOld) || !isRecord(rawNew)) {
          continue;
        }

        const diff = diffPluginEventSchemas(rawOld, rawNew);
        if (diff.compatible) {
          const nextDigest = computeEventSchemaDigest(rawNew);
          await subscriptions.update(sub.subscriptionId, {
            eventContract: {
              version,
              schemaDigest: nextDigest,
              producerIdentity: sub.producerIdentity ?? targetSource,
            },
            schemaReviewRequired: false,
            updatedAt: ts,
            updatedBy: auth.userId,
          });
          compatibleUpdated.push(sub.subscriptionId);
        } else {
          await subscriptions.update(sub.subscriptionId, {
            schemaReviewRequired: true,
            schemaDiffSummary: diff,
            enabled: false,
            pausedAt: ts,
            updatedAt: ts,
            updatedBy: auth.userId,
          });
          reviewRequired.push({ subscriptionId: sub.subscriptionId, diff });
        }
      }

      return reply.code(200).send({
        ok: true,
        data: {
          pluginId,
          action,
          compatibleUpdated,
          reviewRequired,
        },
      });
    },
  );
}
