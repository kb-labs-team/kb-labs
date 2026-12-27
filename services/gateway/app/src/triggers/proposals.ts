/**
 * @module @kb-labs/gateway-app/triggers/proposals
 *
 * Agent-proposed trigger changes (`kb_trigger_propose`, ADR-0071 / S-448.3).
 *
 * Proposals are persisted in `async_trigger_proposals` with `operatorOnly: true`
 * and never mutate triggers or grants until an interactive human operator
 * (`browser-session`) explicitly approves them.
 */

import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PERMISSIONS, permissionSetAllows } from '@kb-labs/core-contracts';
import { createErrorEnvelope, type ILogger } from '@kb-labs/core-platform';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import { sendAuthError } from '../auth/error-response.js';
import type {
  IAutomationGrantUpserter,
  ISubscriptionStore,
} from './routes.js';
import type { TriggerSubscription } from './dispatcher.js';

export const TRIGGER_PROPOSALS_COLLECTION = 'async_trigger_proposals';

export type TriggerProposalOperation = 'create' | 'update' | 'enable' | 'disable' | 'delete';
export type TriggerProposalStatus = 'pending' | 'approving' | 'approved' | 'rejected';

const VALID_OPERATIONS = new Set<TriggerProposalOperation>([
  'create',
  'update',
  'enable',
  'disable',
  'delete',
]);

const VALID_STATUSES = new Set<TriggerProposalStatus>([
  'pending',
  'approved',
  'rejected',
]);

const FORBIDDEN_APPROVAL_SOURCES = new Set<string>([
  'api-token',
  'platform-app',
  'host-runner',
  'cli-session',
  'proxy-session',
  'recovery-session',
  'automation',
]);

const DEFAULT_WORKFLOW_PERMISSIONS = ['workflows:write'] as const;

export interface TriggerProposalRecord {
  readonly proposalId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly operation: TriggerProposalOperation;
  readonly name?: string;
  readonly triggerId?: string;
  readonly baseRevision?: number;
  readonly source?: string;
  readonly event?: string;
  readonly connectionId?: string;
  readonly workflowRef?: string;
  readonly filter?: Record<string, unknown>;
  readonly inputMapping?: Record<string, unknown>;
  readonly derivedPermissions: string[];
  readonly requiredPermissions: string[];
  readonly reason: string;
  readonly operatorOnly: true;
  readonly status: TriggerProposalStatus;
  readonly revision: number;
  readonly proposedBy: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly approvedBy?: string;
  readonly approvedAt?: number;
  readonly createdSubscriptionId?: string;
  readonly rejectedBy?: string;
  readonly rejectedAt?: number;
  readonly rejectionReason?: string;
}

export interface CreateTriggerProposalInput {
  readonly proposalId?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly operation: TriggerProposalOperation;
  readonly name?: string;
  readonly triggerId?: string;
  readonly baseRevision?: number;
  readonly source?: string;
  readonly event?: string;
  readonly connectionId?: string;
  readonly workflowRef?: string;
  readonly filter?: Record<string, unknown>;
  readonly inputMapping?: Record<string, unknown>;
  readonly derivedPermissions?: readonly string[];
  readonly reason: string;
  readonly proposedBy: string;
}

interface TriggerProposalDoc extends BaseDocument {
  proposalId: string;
  tenantId: string;
  projectId: string;
  operation: TriggerProposalOperation;
  name?: string;
  triggerId?: string;
  baseRevision?: number;
  source?: string;
  event?: string;
  connectionId?: string;
  workflowRef?: string;
  filter?: Record<string, unknown>;
  inputMapping?: Record<string, unknown>;
  derivedPermissions: string[];
  requiredPermissions: string[];
  reason: string;
  operatorOnly: true;
  status: TriggerProposalStatus;
  revision: number;
  proposedBy: string;
  recordCreatedAt: number;
  recordUpdatedAt: number;
  approvedBy?: string;
  approvedAt?: number;
  createdSubscriptionId?: string;
  rejectedBy?: string;
  rejectedAt?: number;
  rejectionReason?: string;
}

export interface TriggerProposalStoreOptions {
  readonly docs: IDocumentDatabase;
  readonly now?: () => number;
}

function docToRecord(doc: TriggerProposalDoc): TriggerProposalRecord {
  return {
    proposalId: doc.proposalId,
    tenantId: doc.tenantId,
    projectId: doc.projectId,
    operation: doc.operation,
    ...(doc.name !== undefined ? { name: doc.name } : {}),
    ...(doc.triggerId !== undefined ? { triggerId: doc.triggerId } : {}),
    ...(doc.baseRevision !== undefined ? { baseRevision: doc.baseRevision } : {}),
    ...(doc.source !== undefined ? { source: doc.source } : {}),
    ...(doc.event !== undefined ? { event: doc.event } : {}),
    ...(doc.connectionId !== undefined ? { connectionId: doc.connectionId } : {}),
    ...(doc.workflowRef !== undefined ? { workflowRef: doc.workflowRef } : {}),
    ...(doc.filter !== undefined ? { filter: doc.filter } : {}),
    ...(doc.inputMapping !== undefined ? { inputMapping: doc.inputMapping } : {}),
    derivedPermissions: [...doc.derivedPermissions],
    requiredPermissions: [...doc.requiredPermissions],
    reason: doc.reason,
    operatorOnly: true,
    status: doc.status,
    revision: doc.revision,
    proposedBy: doc.proposedBy,
    createdAt: doc.recordCreatedAt,
    updatedAt: doc.recordUpdatedAt,
    ...(doc.approvedBy !== undefined ? { approvedBy: doc.approvedBy } : {}),
    ...(doc.approvedAt !== undefined ? { approvedAt: doc.approvedAt } : {}),
    ...(doc.createdSubscriptionId !== undefined
      ? { createdSubscriptionId: doc.createdSubscriptionId }
      : {}),
    ...(doc.rejectedBy !== undefined ? { rejectedBy: doc.rejectedBy } : {}),
    ...(doc.rejectedAt !== undefined ? { rejectedAt: doc.rejectedAt } : {}),
    ...(doc.rejectionReason !== undefined ? { rejectionReason: doc.rejectionReason } : {}),
  };
}

function deriveRequiredPermissions(input: {
  readonly operation: TriggerProposalOperation;
  readonly connectionId?: string;
  readonly source?: string;
  readonly derivedPermissions?: readonly string[];
}): string[] {
  const perms = new Set<string>();
  if (input.operation === 'create' || input.operation === 'update' || input.operation === 'enable') {
    for (const def of DEFAULT_WORKFLOW_PERMISSIONS) {
      perms.add(def);
    }
  }
  for (const perm of input.derivedPermissions ?? []) {
    const trimmed = perm.trim();
    if (trimmed.length > 0) {
      perms.add(trimmed);
    }
  }
  return [...perms];
}

export class TriggerProposalStore {
  private readonly docs: IDocumentDatabase;
  private readonly now: () => number;
  private initialised: Promise<void> | null = null;
  private lockChain: Promise<void> = Promise.resolve();

  constructor(options: TriggerProposalStoreOptions) {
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
      this.initialised = this.docs.ensureCollection(TRIGGER_PROPOSALS_COLLECTION, {
        indexes: [
          { path: 'proposalId', unique: true },
          { path: ['tenantId', 'projectId'] },
          { path: ['tenantId', 'projectId', 'status'] },
        ],
      });
    }
    await this.initialised;
  }

  async create(input: CreateTriggerProposalInput): Promise<TriggerProposalRecord> {
    await this.ensureSchema();
    const ts = this.now();
    const proposalId = input.proposalId?.trim() || `tprop_${randomUUID()}`;
    const derivedPermissions = (input.derivedPermissions ?? [])
      .map((p) => p.trim())
      .filter((p) => p.length > 0);
    const requiredPermissions = deriveRequiredPermissions({
      operation: input.operation,
      connectionId: input.connectionId,
      source: input.source,
      derivedPermissions,
    });

    const doc = await this.docs.insertOne<TriggerProposalDoc>(TRIGGER_PROPOSALS_COLLECTION, {
      proposalId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      operation: input.operation,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.triggerId !== undefined ? { triggerId: input.triggerId } : {}),
      ...(input.baseRevision !== undefined ? { baseRevision: input.baseRevision } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.event !== undefined ? { event: input.event } : {}),
      ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}),
      ...(input.workflowRef !== undefined ? { workflowRef: input.workflowRef } : {}),
      ...(input.filter !== undefined ? { filter: input.filter } : {}),
      ...(input.inputMapping !== undefined ? { inputMapping: input.inputMapping } : {}),
      derivedPermissions,
      requiredPermissions,
      reason: input.reason,
      operatorOnly: true,
      status: 'pending',
      revision: 1,
      proposedBy: input.proposedBy,
      recordCreatedAt: ts,
      recordUpdatedAt: ts,
    });

    return docToRecord(doc);
  }

  async getById(
    tenantId: string,
    projectId: string,
    proposalId: string,
  ): Promise<TriggerProposalRecord | null> {
    await this.ensureSchema();
    const [doc] = await this.docs.find<TriggerProposalDoc>(
      TRIGGER_PROPOSALS_COLLECTION,
      {
        proposalId: { $eq: proposalId },
        tenantId: { $eq: tenantId },
        projectId: { $eq: projectId },
      },
      { limit: 1 },
    );
    return doc ? docToRecord(doc) : null;
  }

  async list(filter: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly status?: TriggerProposalStatus;
  }): Promise<TriggerProposalRecord[]> {
    await this.ensureSchema();
    const docs = await this.docs.find<TriggerProposalDoc>(TRIGGER_PROPOSALS_COLLECTION, {
      tenantId: { $eq: filter.tenantId },
      projectId: { $eq: filter.projectId },
      ...(filter.status ? { status: { $eq: filter.status } } : {}),
    });
    return docs
      .sort((a, b) => b.recordCreatedAt - a.recordCreatedAt || a.proposalId.localeCompare(b.proposalId))
      .map(docToRecord);
  }

  async claimForApproval(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly proposalId: string;
    readonly expectedRevision: number;
  }): Promise<TriggerProposalRecord | null> {
    await this.ensureSchema();
    const ts = this.now();
    const updated = await this.docs.updateOne<TriggerProposalDoc>(
      TRIGGER_PROPOSALS_COLLECTION,
      {
        proposalId: { $eq: input.proposalId },
        tenantId: { $eq: input.tenantId },
        projectId: { $eq: input.projectId },
        status: { $eq: 'pending' },
        revision: { $eq: input.expectedRevision },
      },
      {
        $set: {
          status: 'approving',
          recordUpdatedAt: ts,
        },
        $inc: { revision: 1 },
      },
    );
    return updated ? docToRecord(updated) : null;
  }

  async finalizeApproved(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly proposalId: string;
    readonly expectedRevision: number;
    readonly approvedBy: string;
    readonly createdSubscriptionId?: string;
  }): Promise<TriggerProposalRecord | null> {
    await this.ensureSchema();
    const ts = this.now();
    const updated = await this.docs.updateOne<TriggerProposalDoc>(
      TRIGGER_PROPOSALS_COLLECTION,
      {
        proposalId: { $eq: input.proposalId },
        tenantId: { $eq: input.tenantId },
        projectId: { $eq: input.projectId },
        status: { $eq: 'approving' },
        revision: { $eq: input.expectedRevision },
      },
      {
        $set: {
          status: 'approved',
          approvedBy: input.approvedBy,
          approvedAt: ts,
          recordUpdatedAt: ts,
          ...(input.createdSubscriptionId !== undefined
            ? { createdSubscriptionId: input.createdSubscriptionId }
            : {}),
        },
      },
    );
    return updated ? docToRecord(updated) : null;
  }

  async revertApprovalClaim(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly proposalId: string;
    readonly expectedRevision: number;
  }): Promise<TriggerProposalRecord | null> {
    await this.ensureSchema();
    const ts = this.now();
    const updated = await this.docs.updateOne<TriggerProposalDoc>(
      TRIGGER_PROPOSALS_COLLECTION,
      {
        proposalId: { $eq: input.proposalId },
        tenantId: { $eq: input.tenantId },
        projectId: { $eq: input.projectId },
        status: { $eq: 'approving' },
        revision: { $eq: input.expectedRevision },
      },
      {
        $set: {
          status: 'pending',
          recordUpdatedAt: ts,
        },
        $inc: { revision: 1 },
      },
    );
    return updated ? docToRecord(updated) : null;
  }

  async markApproved(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly proposalId: string;
    readonly expectedRevision: number;
    readonly approvedBy: string;
    readonly createdSubscriptionId?: string;
  }): Promise<TriggerProposalRecord | null> {
    await this.ensureSchema();
    const ts = this.now();
    const updated = await this.docs.updateOne<TriggerProposalDoc>(
      TRIGGER_PROPOSALS_COLLECTION,
      {
        proposalId: { $eq: input.proposalId },
        tenantId: { $eq: input.tenantId },
        projectId: { $eq: input.projectId },
        status: { $eq: 'pending' },
        revision: { $eq: input.expectedRevision },
      },
      {
        $set: {
          status: 'approved',
          approvedBy: input.approvedBy,
          approvedAt: ts,
          recordUpdatedAt: ts,
          ...(input.createdSubscriptionId !== undefined
            ? { createdSubscriptionId: input.createdSubscriptionId }
            : {}),
        },
        $inc: { revision: 1 },
      },
    );
    return updated ? docToRecord(updated) : null;
  }

  async markRejected(input: {
    readonly tenantId: string;
    readonly projectId: string;
    readonly proposalId: string;
    readonly expectedRevision: number;
    readonly rejectedBy: string;
    readonly reason?: string;
  }): Promise<TriggerProposalRecord | null> {
    await this.ensureSchema();
    const ts = this.now();
    const updated = await this.docs.updateOne<TriggerProposalDoc>(
      TRIGGER_PROPOSALS_COLLECTION,
      {
        proposalId: { $eq: input.proposalId },
        tenantId: { $eq: input.tenantId },
        projectId: { $eq: input.projectId },
        status: { $eq: 'pending' },
        revision: { $eq: input.expectedRevision },
      },
      {
        $set: {
          status: 'rejected',
          rejectedBy: input.rejectedBy,
          rejectedAt: ts,
          recordUpdatedAt: ts,
          ...(input.reason !== undefined ? { rejectionReason: input.reason } : {}),
        },
        $inc: { revision: 1 },
      },
    );
    return updated ? docToRecord(updated) : null;
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.withLock(fn);
  }
}

export interface RegisterTriggerProposalRoutesOptions {
  readonly proposals: TriggerProposalStore;
  readonly subscriptions: ISubscriptionStore;
  readonly automationGrants?: IAutomationGrantUpserter;
  readonly securedMode?: boolean;
  readonly logger?: ILogger;
  readonly now?: () => number;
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
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      return undefined;
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      out.push(trimmed);
    }
  }
  return out;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function toStringMap(value: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = typeof v === 'string' ? v : JSON.stringify(v);
  }
  return out;
}

function isRevisionConflictError(err: unknown): boolean {
  if (!isRecord(err)) {
    return false;
  }
  return (
    err.statusCode === 409
    || err.code === 'REVISION_CONFLICT'
    || err.code === 'SUBSCRIPTION_CONFLICT'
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

function hasOperatorWritePermission(auth: AuthContext): boolean {
  return (
    permissionSetAllows(auth.permissions, PERMISSIONS.WORKFLOWS_WRITE)
    || permissionSetAllows(auth.permissions, PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE)
  );
}

function hasNonHumanBearerPrefix(request: FastifyRequest): boolean {
  const authHeader = request.headers.authorization;
  if (typeof authHeader !== 'string') {
    return false;
  }
  const trimmed = authHeader.trim();
  const match = /^Bearer\s+(\S+)/i.exec(trimmed);
  if (!match) {
    return false;
  }
  const token = match[1] ?? '';
  return token.startsWith('kbl_pat_') || token.startsWith('kbl_app_');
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

function sendProposalError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  message: string,
): FastifyReply {
  const error = statusCode === 400
    ? createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        message,
        hint: 'Check the proposal request fields and retry.',
      })
    : statusCode === 403
      ? createErrorEnvelope('KB_AUTH_FORBIDDEN', {
          details: { permission: 'trigger-proposals:approve' },
          message,
          hint: 'Sign in as an interactive human operator in Studio and retry.',
        })
      : statusCode === 404
        ? createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message,
            hint: 'Verify the proposal or trigger identifier and project scope, then retry.',
          })
        : createErrorEnvelope('KB_RUNTIME_WORKFLOW_CONFLICT', {
            message,
            hint: 'Reload the proposal and target trigger to get the latest revision, then retry.',
          });
  return reply.code(statusCode).send({
    ok: false,
    code,
    error,
  });
}

function requireOperatorApproval(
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

  if (hasNonHumanBearerPrefix(request)) {
    void sendProposalError(
      reply,
      403,
      'OPERATOR_APPROVAL_REQUIRED',
      `Non-interactive bearer credentials cannot ${action}; interactive browser-session approval is required.`,
    );
    return null;
  }

  if (securedMode) {
    if (auth.source !== 'browser-session') {
      void sendProposalError(
        reply,
        403,
        'OPERATOR_APPROVAL_REQUIRED',
        `Credential source "${auth.source ?? 'unknown'}" cannot ${action}; interactive browser-session approval is required.`,
      );
      return null;
    }
  } else if (auth.source && FORBIDDEN_APPROVAL_SOURCES.has(auth.source)) {
    void sendProposalError(
      reply,
      403,
      'OPERATOR_APPROVAL_REQUIRED',
      `Credential source "${auth.source}" cannot ${action}; interactive operator approval is required.`,
    );
    return null;
  }

  if (!hasOperatorWritePermission(auth)) {
    void sendProposalError(
      reply,
      403,
      'OPERATOR_APPROVAL_REQUIRED',
      `Missing operator permission to ${action}.`,
    );
    return null;
  }

  return auth;
}

export function registerTriggerProposalRoutes(
  app: FastifyInstance,
  options: RegisterTriggerProposalRoutesOptions,
): void {
  const { proposals, subscriptions, automationGrants } = options;
  const securedMode = options.securedMode ?? false;
  const now = options.now ?? Date.now;

  // ── POST /api/v1/projects/:projectId/trigger-proposals ──────────────────

  app.post<{ Params: { projectId: string } }>(
    '/api/v1/projects/:projectId/trigger-proposals',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId } = request.params;
      const auth = requireAuth(request, reply, projectId);
      if (!auth) {
        return;
      }

      if (!isRecord(request.body)) {
        return sendProposalError(reply, 400, 'KB_BAD_REQUEST', 'Request body must be a JSON object.');
      }

      const body = request.body;
      const rawOp = asNonEmptyString(body.operation);
      if (!rawOp || !VALID_OPERATIONS.has(rawOp as TriggerProposalOperation)) {
        return sendProposalError(
          reply,
          400,
          'KB_BAD_REQUEST',
          'operation must be one of create, update, enable, disable, delete.',
        );
      }
      const operation = rawOp as TriggerProposalOperation;

      const reason = asNonEmptyString(body.reason);
      if (!reason) {
        return sendProposalError(reply, 400, 'KB_BAD_REQUEST', 'reason is required.');
      }

      const name = asNonEmptyString(body.name);
      const triggerId = asNonEmptyString(body.triggerId);
      const connectionId = asNonEmptyString(body.connectionId);
      const explicitSource = asNonEmptyString(body.source);
      const source = explicitSource ?? (connectionId ? `conn:${connectionId}` : undefined);
      const event = asNonEmptyString(body.event);
      const workflowRef = asNonEmptyString(body.workflowRef);
      const filter = isRecord(body.filter) ? body.filter : undefined;
      const inputMapping = isRecord(body.inputMapping) ? body.inputMapping : undefined;
      const derivedPermissions = asStringArray(body.derivedPermissions);

      if (body.derivedPermissions !== undefined && !derivedPermissions) {
        return sendProposalError(
          reply,
          400,
          'KB_BAD_REQUEST',
          'derivedPermissions must be an array of strings.',
        );
      }

      if (operation === 'create') {
        if (!source || !event || !workflowRef) {
          return sendProposalError(
            reply,
            400,
            'KB_BAD_REQUEST',
            'create proposals require source (or connectionId), event, and workflowRef.',
          );
        }
      } else if (!triggerId) {
        return sendProposalError(
          reply,
          400,
          'KB_BAD_REQUEST',
          `${operation} proposals require triggerId.`,
        );
      }

      let baseRevision: number | undefined;
      if (triggerId) {
        const existing = await subscriptions.getById(triggerId);
        if (
          existing
          && existing.deletedAt === undefined
          && existing.tenantId === auth.namespaceId
          && existing.projectId === projectId
          && existing.revision !== undefined
        ) {
          baseRevision = existing.revision;
        }
      }

      const proposal = await proposals.create({
        tenantId: auth.namespaceId,
        projectId,
        operation,
        ...(name ? { name } : {}),
        ...(triggerId ? { triggerId } : {}),
        ...(baseRevision !== undefined ? { baseRevision } : {}),
        ...(source ? { source } : {}),
        ...(event ? { event } : {}),
        ...(connectionId ? { connectionId } : {}),
        ...(workflowRef ? { workflowRef } : {}),
        ...(filter ? { filter } : {}),
        ...(inputMapping ? { inputMapping } : {}),
        ...(derivedPermissions ? { derivedPermissions } : {}),
        reason,
        proposedBy: auth.userId,
      });

      return reply.code(201).send({ ok: true, proposal });
    },
  );

  // ── GET /api/v1/projects/:projectId/trigger-proposals ───────────────────

  app.get<{
    Params: { projectId: string };
    Querystring: { status?: string };
  }>('/api/v1/projects/:projectId/trigger-proposals', { config: { authScope: 'project' } }, async (request, reply) => {
    const { projectId } = request.params;
    const auth = requireAuth(request, reply, projectId);
    if (!auth) {
      return;
    }

    const rawStatus = request.query.status;
    let statusFilter: TriggerProposalStatus | undefined;
    if (rawStatus !== undefined) {
      if (!VALID_STATUSES.has(rawStatus as TriggerProposalStatus)) {
        return sendProposalError(
          reply,
          400,
          'KB_BAD_REQUEST',
          `Invalid status "${rawStatus}". Expected pending, approved, or rejected.`,
        );
      }
      statusFilter = rawStatus as TriggerProposalStatus;
    }

    const items = await proposals.list({
      tenantId: auth.namespaceId,
      projectId,
      ...(statusFilter ? { status: statusFilter } : {}),
    });

    return reply.code(200).send({ ok: true, proposals: items });
  });

  // ── POST /api/v1/projects/:projectId/trigger-proposals/:proposalId/approve

  app.post<{ Params: { projectId: string; proposalId: string } }>(
    '/api/v1/projects/:projectId/trigger-proposals/:proposalId/approve',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, proposalId } = request.params;
      const auth = requireOperatorApproval(
        request,
        reply,
        projectId,
        securedMode,
        'approve trigger proposals',
      );
      if (!auth) {
        return;
      }

      const body = isRecord(request.body) ? request.body : {};
      const expectedRevision = body.expectedRevision !== undefined
        ? asPositiveInt(body.expectedRevision)
        : undefined;
      if (body.expectedRevision !== undefined && expectedRevision === undefined) {
        return sendProposalError(
          reply,
          400,
          'KB_BAD_REQUEST',
          'expectedRevision must be a positive integer.',
        );
      }

      return proposals.runExclusive(async () => {
        const proposal = await proposals.getById(auth.namespaceId, projectId, proposalId);
        if (!proposal) {
          return sendProposalError(
            reply,
            404,
            'KB_NOT_FOUND',
            `Trigger proposal "${proposalId}" not found.`,
          );
        }

        // Idempotent double-approve: never create a duplicate subscription.
        if (proposal.status === 'approved') {
          return reply.code(200).send({
            ok: true,
            proposal,
            alreadyApproved: true,
          });
        }

        if (proposal.status === 'rejected') {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Trigger proposal "${proposalId}" has already been rejected.`,
          );
        }

        if (proposal.status === 'approving') {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Trigger proposal "${proposalId}" is currently being approved.`,
          );
        }

        if (expectedRevision !== undefined && proposal.revision !== expectedRevision) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Proposal revision conflict: expected ${expectedRevision}, found ${proposal.revision}.`,
          );
        }

        // Durable cross-instance CAS claim: transition pending -> approving before mutating target state.
        const claimed = await proposals.claimForApproval({
          tenantId: auth.namespaceId,
          projectId,
          proposalId,
          expectedRevision: proposal.revision,
        });
        if (!claimed) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Proposal "${proposalId}" was concurrently claimed or modified.`,
          );
        }

        const revertClaim = async () => {
          try {
            await proposals.revertApprovalClaim({
              tenantId: auth.namespaceId,
              projectId,
              proposalId,
              expectedRevision: claimed.revision,
            });
          } catch (revertErr) {
            options.logger?.warn('Failed to revert proposal approval claim', {
              proposalId,
              error: revertErr instanceof Error ? revertErr.message : String(revertErr),
            });
          }
        };

        const ts = now();
        let appliedSubscription: TriggerSubscription | null = null;
        let createdGrantId: string | undefined;

        try {
          if (proposal.operation === 'create') {
            const source =
              proposal.source
              ?? (proposal.connectionId ? `conn:${proposal.connectionId}` : undefined);
            if (!source || !proposal.event || !proposal.workflowRef) {
              await revertClaim();
              return sendProposalError(
                reply,
                400,
                'KB_BAD_REQUEST',
                'Create proposal is missing source, event, or workflowRef.',
              );
            }

            const subscriptionId = proposal.triggerId ?? `sub_${randomUUID()}`;
            let grantId = `grant_${proposal.proposalId}`;
            if (automationGrants) {
              const grant = await automationGrants.upsertGrant({
                grantId,
                tenantId: auth.namespaceId,
                projectId,
                automationId: subscriptionId,
                trigger: 'event',
                allowedPluginIds: [],
                allowedPermissions: proposal.requiredPermissions,
                configuredByUserId: auth.userId,
              });
              grantId = grant.grantId;
              createdGrantId = grant.grantId;
            }

            appliedSubscription = await subscriptions.create({
              subscriptionId,
              tenantId: auth.namespaceId,
              projectId,
              enabled: true,
              ...(proposal.name ? { name: proposal.name } : {}),
              source,
              event: proposal.event,
              ...(proposal.filter ? { match: proposal.filter } : {}),
              workflowRef: proposal.workflowRef,
              grantId,
              ...(proposal.inputMapping ? { inputMap: toStringMap(proposal.inputMapping) } : {}),
              createdBy: auth.userId,
              updatedBy: auth.userId,
            });
          } else {
            const triggerId = proposal.triggerId;
            if (!triggerId) {
              await revertClaim();
              return sendProposalError(
                reply,
                400,
                'KB_BAD_REQUEST',
                `Proposal operation "${proposal.operation}" requires triggerId.`,
              );
            }
            const existing = await subscriptions.getById(triggerId);
            if (
              !existing
              || existing.deletedAt !== undefined
              || existing.tenantId !== auth.namespaceId
              || existing.projectId !== projectId
            ) {
              await revertClaim();
              return sendProposalError(
                reply,
                404,
                'KB_NOT_FOUND',
                `Target trigger "${triggerId}" not found.`,
              );
            }

            if (
              proposal.baseRevision !== undefined
              && existing.revision !== undefined
              && existing.revision !== proposal.baseRevision
            ) {
              await revertClaim();
              return sendProposalError(
                reply,
                409,
                'PROPOSAL_REVISION_CONFLICT',
                `Target trigger "${triggerId}" changed from revision ${proposal.baseRevision} to ${existing.revision}.`,
              );
            }

            const casOptions = proposal.baseRevision !== undefined
              ? { expectedRevision: proposal.baseRevision }
              : undefined;

            if (proposal.operation === 'update') {
              appliedSubscription = await subscriptions.update(
                triggerId,
                {
                  ...(proposal.name ? { name: proposal.name } : {}),
                  ...(proposal.source ? { source: proposal.source } : {}),
                  ...(proposal.event ? { event: proposal.event } : {}),
                  ...(proposal.workflowRef ? { workflowRef: proposal.workflowRef } : {}),
                  ...(proposal.filter ? { match: proposal.filter } : {}),
                  ...(proposal.inputMapping ? { inputMap: toStringMap(proposal.inputMapping) } : {}),
                  updatedAt: ts,
                  updatedBy: auth.userId,
                },
                casOptions,
              );
            } else if (proposal.operation === 'enable') {
              appliedSubscription = await subscriptions.update(
                triggerId,
                {
                  enabled: true,
                  resumedAt: ts,
                  updatedAt: ts,
                  updatedBy: auth.userId,
                },
                casOptions,
              );
            } else if (proposal.operation === 'disable') {
              appliedSubscription = await subscriptions.update(
                triggerId,
                {
                  enabled: false,
                  pausedAt: ts,
                  updatedAt: ts,
                  updatedBy: auth.userId,
                },
                casOptions,
              );
            } else if (proposal.operation === 'delete') {
              appliedSubscription = await subscriptions.softDelete(triggerId, { now: ts });
            }
          }
        } catch (err) {
          if (createdGrantId && automationGrants?.deleteGrant) {
            try {
              await automationGrants.deleteGrant(auth.namespaceId, createdGrantId);
            } catch (cleanupErr) {
              options.logger?.warn('Failed to roll back automation grant after proposal approval error', {
                proposalId,
                grantId: createdGrantId,
                error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
              });
            }
          }
          await revertClaim();
          if (isRevisionConflictError(err)) {
            return sendProposalError(
              reply,
              409,
              'PROPOSAL_REVISION_CONFLICT',
              err instanceof Error ? err.message : 'Proposal target revision conflict.',
            );
          }
          throw err;
        }

        const approved = await proposals.finalizeApproved({
          tenantId: auth.namespaceId,
          projectId,
          proposalId,
          expectedRevision: claimed.revision,
          approvedBy: auth.userId,
          ...(appliedSubscription ? { createdSubscriptionId: appliedSubscription.subscriptionId } : {}),
        });

        if (!approved) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Proposal "${proposalId}" was concurrently modified.`,
          );
        }

        return reply.code(200).send({
          ok: true,
          proposal: approved,
          ...(appliedSubscription ? { subscription: appliedSubscription } : {}),
          alreadyApproved: false,
        });
      });
    },
  );

  // ── POST /api/v1/projects/:projectId/trigger-proposals/:proposalId/reject

  app.post<{ Params: { projectId: string; proposalId: string } }>(
    '/api/v1/projects/:projectId/trigger-proposals/:proposalId/reject',
    { config: { authScope: 'project' } }, async (request, reply) => {
      const { projectId, proposalId } = request.params;
      const auth = requireOperatorApproval(
        request,
        reply,
        projectId,
        securedMode,
        'reject trigger proposals',
      );
      if (!auth) {
        return;
      }

      const body = isRecord(request.body) ? request.body : {};
      const reason = asNonEmptyString(body.reason);
      const expectedRevision = body.expectedRevision !== undefined
        ? asPositiveInt(body.expectedRevision)
        : undefined;
      if (body.expectedRevision !== undefined && expectedRevision === undefined) {
        return sendProposalError(
          reply,
          400,
          'KB_BAD_REQUEST',
          'expectedRevision must be a positive integer.',
        );
      }

      return proposals.runExclusive(async () => {
        const proposal = await proposals.getById(auth.namespaceId, projectId, proposalId);
        if (!proposal) {
          return sendProposalError(
            reply,
            404,
            'KB_NOT_FOUND',
            `Trigger proposal "${proposalId}" not found.`,
          );
        }

        if (proposal.status !== 'pending') {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Trigger proposal "${proposalId}" is already ${proposal.status}.`,
          );
        }

        if (expectedRevision !== undefined && proposal.revision !== expectedRevision) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Proposal revision conflict: expected ${expectedRevision}, found ${proposal.revision}.`,
          );
        }

        const rejected = await proposals.markRejected({
          tenantId: auth.namespaceId,
          projectId,
          proposalId,
          expectedRevision: proposal.revision,
          rejectedBy: auth.userId,
          ...(reason ? { reason } : {}),
        });

        if (!rejected) {
          return sendProposalError(
            reply,
            409,
            'PROPOSAL_REVISION_CONFLICT',
            `Proposal "${proposalId}" was concurrently modified.`,
          );
        }

        return reply.code(200).send({ ok: true, proposal: rejected });
      });
    },
  );
}
