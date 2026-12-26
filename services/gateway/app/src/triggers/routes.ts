/**
 * @module @kb-labs/gateway-app/triggers/routes
 *
 * REST API routes for ADR-0069 Triggers (`Subscription`) and Deliveries
 * lifecycle management, operator-confirmed `.kb/triggers/*.yaml` import, FinOps
 * `admission.pause`, dry-run test evaluation, and audited replay.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import type { ILogger } from '@kb-labs/core-platform';
import type {
  AuthContext,
  DeliveryStatus,
  PlatformEvent,
  SubscriptionConcurrencyPolicy,
} from '@kb-labs/gateway-contracts';
import { sendAuthError } from '../auth/error-response.js';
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
  readonly inputMap?: Record<string, string>;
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
  readonly inputMap?: Record<string, string>;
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
  readonly allowedPluginIds: readonly string[];
  readonly allowedPermissions: readonly string[];
}

export interface IAutomationGrantUpserter {
  upsertGrant(input: UpsertAutomationGrantParams): Promise<AutomationGrantSummary>;
  getGrant?(tenantId: string, grantId: string): Promise<AutomationGrantSummary | null>;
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
  readonly eventInbox: IEventInboxForTriggers;
  readonly automationGrants?: IAutomationGrantUpserter;
  readonly auditLog?: ITriggerAuditLog;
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
  if (!isRecord(err)) {
    return false;
  }
  return err.statusCode === 409 || err.code === 'REVISION_CONFLICT';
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
    error: {
      code: 'KB_CONFLICT',
      message,
    },
  });
}

function sendNotFound(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(404).send({
    ok: false,
    error: {
      code: 'KB_NOT_FOUND',
      message,
    },
  });
}

function sendBadRequest(reply: FastifyReply, message: string): FastifyReply {
  return reply.code(400).send({
    ok: false,
    error: {
      code: 'KB_BAD_REQUEST',
      message,
    },
  });
}

export function registerTriggerRoutes(
  app: FastifyInstance,
  options: RegisterTriggerRoutesOptions,
): void {
  const { subscriptions, eventInbox, automationGrants, auditLog } = options;
  const securedMode = options.securedMode ?? false;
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
      Querystring: { includeDeleted?: string };
    }>(`${prefix}/triggers`, async (request, reply) => {
      const { projectId } = request.params;
      const auth = requireAuth(request, reply, projectId);
      if (!auth) {
        return;
      }
      const includeDeleted = request.query.includeDeleted === 'true';
      const triggers = await subscriptions.list({
        tenantId: auth.namespaceId,
        projectId,
        includeDeleted,
      });
      return reply.code(200).send({ ok: true, triggers });
    });

    // ── POST .../triggers/:subscriptionId/enable|disable ───────────────────

    app.post<{ Params: { projectId: string; subscriptionId: string } }>(
      `${prefix}/triggers/:subscriptionId/enable`,
      setTriggerEnabled(true),
    );
    app.post<{ Params: { projectId: string; subscriptionId: string } }>(
      `${prefix}/triggers/:subscriptionId/disable`,
      setTriggerEnabled(false),
    );

    // ── POST .../triggers ──────────────────────────────────────────────────

    app.post<{ Params: { projectId: string } }>(
      `${prefix}/triggers`,
    async (request, reply) => {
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

      const subscriptionId = asNonEmptyString(body.subscriptionId);
      let grantId = asNonEmptyString(body.grantId);
      let grant: AutomationGrantSummary | undefined;

      if (isRecord(body.derivedGrant)) {
        if (!automationGrants) {
          return sendBadRequest(reply, 'derivedGrant requires automationGrants store.');
        }
        const allowedPluginIds = asStringArray(body.derivedGrant.allowedPluginIds) ?? [];
        const allowedPermissions = asStringArray(body.derivedGrant.allowedPermissions) ?? [];
        const shellRaw = isRecord(body.derivedGrant.shell) ? body.derivedGrant.shell : undefined;
        const shellAllow = shellRaw ? asStringArray(shellRaw.allow) : undefined;
        grant = await automationGrants.upsertGrant({
          ...(grantId ? { grantId } : {}),
          tenantId: auth.namespaceId,
          projectId,
          automationId: subscriptionId ?? workflowRef,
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
        });
        grantId = grant.grantId;
      }

      if (!grantId) {
        return sendBadRequest(reply, 'grantId or derivedGrant is required.');
      }

      const trigger = await subscriptions.create({
        ...(subscriptionId ? { subscriptionId } : {}),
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
        ...(asStringMap(body.inputMap) ? { inputMap: asStringMap(body.inputMap) } : {}),
        ...(asNonEmptyString(body.trustedRef) ? { trustedRef: asNonEmptyString(body.trustedRef) } : {}),
        ...(asNonEmptyString(body.sourceRef) ? { sourceRef: asNonEmptyString(body.sourceRef) } : {}),
        createdBy: auth.userId,
        updatedBy: auth.userId,
      });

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
    async (request, reply) => {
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
        ...(asNonEmptyString(body.grantId) ? { grantId: asNonEmptyString(body.grantId) } : {}),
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
        ...(asStringMap(body.inputMap) ? { inputMap: asStringMap(body.inputMap) } : {}),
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
        return reply.code(200).send({ ok: true, trigger: updated });
      } catch (err) {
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
    async (request, reply) => {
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
    async (request, reply) => {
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
    async (request, reply) => {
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

      if (!isRecord(request.body) || !isRecord(request.body.event)) {
        return sendBadRequest(reply, 'Request body must include an event object.');
      }
      const rawEvent = request.body.event;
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
      const inputs = renderTriggerInputs(subscription.inputMap, event, subscription);
      const idempotencyKey = computeTriggerIdempotencyKey(subscription, event, {
        deliveryId: 'dlv_dry_run',
      });
      const concurrencyGroup = computeTriggerConcurrencyGroup(subscription, event);

      return reply.code(200).send({
        ok: true,
        matched,
        inputs,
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
    async (request, reply) => {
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
    async (request, reply) => {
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

  // ── GET /api/v1/projects/:projectId/deliveries ────────────────────────────

  app.get<{
    Params: { projectId: string };
    Querystring: {
      subscriptionId?: string;
      eventId?: string;
      status?: string;
      limit?: string;
    };
  }>(`${prefix}/deliveries`, async (request, reply) => {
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

    const deliveries = await eventInbox.listDeliveries({
      tenantId: auth.namespaceId,
      projectId,
      ...(request.query.subscriptionId ? { subscriptionId: request.query.subscriptionId } : {}),
      ...(request.query.eventId ? { eventId: request.query.eventId } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return reply.code(200).send({ ok: true, deliveries });
  });

  // ── POST /api/v1/projects/:projectId/deliveries/:deliveryId/replay ────────

  app.post<{ Params: { projectId: string; deliveryId: string } }>(
    `${prefix}/deliveries/:deliveryId/replay`,
    async (request, reply) => {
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

      if (eventInbox.listDeliveries) {
        const matches = await eventInbox.listDeliveries({
          tenantId: auth.namespaceId,
          projectId,
        });
        const original = matches.find((d) => d.deliveryId === deliveryId);
        if (!original) {
          return sendNotFound(reply, `Delivery "${deliveryId}" not found.`);
        }
      }

      const ts = now();
      let replayed;
      try {
        replayed = await eventInbox.replayDelivery(deliveryId, auth.userId, ts);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes('not found')) {
          return sendNotFound(reply, message);
        }
        return sendConflict(reply, message);
      }

      if (auditLog) {
        await auditLog.append({
          tenantId: auth.namespaceId,
          action: 'trigger.delivery.replay',
          actorId: auth.userId,
          targetId: deliveryId,
          outcome: 'allow',
          details: {
            projectId,
            subscriptionId: replayed.subscriptionId,
            eventId: replayed.eventId,
            replayedDeliveryId: replayed.deliveryId,
          },
        });
      }

      return reply.code(202).send({ ok: true, delivery: replayed });
    },
  );
  }
}
