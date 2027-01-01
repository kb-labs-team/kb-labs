/**
 * @module @kb-labs/gateway-app/platform/audit-logs-routes
 *
 * Unified platform-wide actor-attributed logs and audit trail API (S-474).
 * Reads directly from the single `logs` collection in `IDocumentDatabase` with
 * deterministic `(timestamp DESC, logId DESC)` cursor pagination, mandatory
 * server-side tenant/project scoping, and `audit:read` / `logs:read` checks.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  type AuthenticatedPrincipal,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope } from '@kb-labs/core-platform';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
} from '@kb-labs/core-platform/adapters';
import type { IPolicyDecisionPoint } from '@kb-labs/gateway-auth';
import { sendAuthError } from '../auth/error-response.js';
import { authContextToPrincipal } from '../auth/session-assurance.js';

const LOGS_COLLECTION = 'logs';
const ALLOWED_ORIGINS = new Set(['platform', 'plugin']);
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const DEFAULT_EXPORT_LIMIT = 10_000;
const MAX_EXPORT_LIMIT = 50_000;

interface LogDoc extends BaseDocument {
  logId: string;
  timestamp: number;
  expiresAt?: number;
  level: string;
  message: string;
  source: string;
  fields: Record<string, unknown>;
}

interface CursorPayload {
  timestamp: number;
  logId: string;
}

export interface AuditLogsRouteDeps {
  readonly docs?: IDocumentDatabase;
  readonly pdp?: IPolicyDecisionPoint;
  readonly authEnabled: boolean;
}

function encodeCursor(doc: { timestamp: number; logId: string }): string {
  return Buffer.from(
    JSON.stringify({ timestamp: doc.timestamp, logId: doc.logId } satisfies CursorPayload),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw: string): CursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      'timestamp' in parsed &&
      'logId' in parsed &&
      typeof (parsed as CursorPayload).timestamp === 'number' &&
      Number.isFinite((parsed as CursorPayload).timestamp) &&
      typeof (parsed as CursorPayload).logId === 'string' &&
      (parsed as CursorPayload).logId.length > 0
    ) {
      return {
        timestamp: (parsed as CursorPayload).timestamp,
        logId: (parsed as CursorPayload).logId,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function flattenLogDoc(doc: LogDoc): Record<string, unknown> {
  const f = doc.fields ?? {};
  const eventId = typeof f.eventId === 'string' ? f.eventId : doc.logId;
  return {
    id: doc.logId,
    eventId,
    time: new Date(doc.timestamp).toISOString(),
    timestamp: doc.timestamp,
    ...(doc.expiresAt !== undefined ? { expiresAt: doc.expiresAt } : {}),
    level: doc.level,
    msg: typeof doc.message === 'string' ? doc.message : (typeof f.event === 'string' ? f.event : ''),
    source: doc.source,
    ...(f.origin !== undefined ? { origin: f.origin } : {}),
    ...(f.event !== undefined ? { event: f.event } : {}),
    ...(f.outcome !== undefined ? { outcome: f.outcome } : {}),
    ...(f.actorId !== undefined ? { actorId: f.actorId } : {}),
    ...(f.actorType !== undefined ? { actorType: f.actorType } : {}),
    ...(f.actorLabel !== undefined ? { actorLabel: f.actorLabel } : {}),
    ...(f.executorType !== undefined ? { executorType: f.executorType } : {}),
    ...(f.executorId !== undefined ? { executorId: f.executorId } : {}),
    ...(f.credentialId !== undefined ? { credentialId: f.credentialId } : {}),
    ...(f.targetType !== undefined ? { targetType: f.targetType } : {}),
    ...(f.targetId !== undefined ? { targetId: f.targetId } : {}),
    ...(f.targetLabel !== undefined ? { targetLabel: f.targetLabel } : {}),
    ...(f.tenantId !== undefined ? { tenantId: f.tenantId } : {}),
    ...(f.projectId !== undefined ? { projectId: f.projectId } : {}),
    ...(f.pluginId !== undefined ? { pluginId: f.pluginId } : {}),
    ...(f.errorCode !== undefined ? { errorCode: f.errorCode } : {}),
    ...(f.requestId !== undefined ? { requestId: f.requestId } : {}),
    ...(f.traceId !== undefined ? { traceId: f.traceId } : {}),
    ...(f.executionId !== undefined ? { executionId: f.executionId } : {}),
    ...(f.runId !== undefined ? { runId: f.runId } : {}),
    ...(f.details !== undefined ? { details: f.details } : {}),
    fields: f,
  };
}

function buildPatternClause(fieldPath: string, raw: string): DocumentFilter<LogDoc> | null {
  const parts = raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    return null;
  }
  const hasPrefix = parts.some((p) => p.endsWith('*'));
  if (!hasPrefix) {
    return parts.length === 1
      ? ({ [fieldPath]: { $eq: parts[0] } } as DocumentFilter<LogDoc>)
      : ({ [fieldPath]: { $in: parts } } as DocumentFilter<LogDoc>);
  }
  const clauses = parts.map((part) =>
    part.endsWith('*')
      ? ({ [fieldPath]: { $startsWith: part.slice(0, -1) } } as DocumentFilter<LogDoc>)
      : ({ [fieldPath]: { $eq: part } } as DocumentFilter<LogDoc>),
  );
  return clauses.length === 1 ? clauses[0]! : { $or: clauses };
}

interface AdminLogsQueryParams {
  origin?: string;
  eventId?: string;
  actorId?: string;
  actorType?: string;
  event?: string;
  outcome?: string;
  targetId?: string;
  targetType?: string;
  projectId?: string;
  plugin?: string;
  service?: string;
  level?: string;
  requestId?: string;
  traceId?: string;
  from?: string;
  to?: string;
  search?: string;
  limit?: string;
  cursor?: string;
}

function parseTimestamp(raw: string | undefined): number | undefined {
  if (!raw) {
    return undefined;
  }
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && asNum > 0) {
    return asNum;
  }
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function buildQueryFilter(
  params: AdminLogsQueryParams,
  tenantId: string | undefined,
  cursor: CursorPayload | null,
): DocumentFilter<LogDoc> {
  const clauses: DocumentFilter<LogDoc>[] = [];

  if (tenantId) {
    clauses.push({ 'fields.tenantId': { $eq: tenantId } } as DocumentFilter<LogDoc>);
  }
  if (params.origin === 'platform' || params.origin === 'plugin') {
    clauses.push({ 'fields.origin': { $eq: params.origin } } as DocumentFilter<LogDoc>);
  }
  if (params.eventId) {
    clauses.push({
      $or: [
        { logId: { $eq: params.eventId } },
        { 'fields.eventId': { $eq: params.eventId } } as DocumentFilter<LogDoc>,
      ],
    });
  }
  if (params.actorId) {
    clauses.push({ 'fields.actorId': { $eq: params.actorId } } as DocumentFilter<LogDoc>);
  }
  if (params.actorType) {
    clauses.push({ 'fields.actorType': { $eq: params.actorType } } as DocumentFilter<LogDoc>);
  }
  if (params.event) {
    const clause = buildPatternClause('fields.event', params.event);
    if (clause) {
      clauses.push(clause);
    }
  }
  if (params.outcome) {
    const clause = buildPatternClause('fields.outcome', params.outcome);
    if (clause) {
      clauses.push(clause);
    }
  }
  if (params.targetId) {
    clauses.push({ 'fields.targetId': { $eq: params.targetId } } as DocumentFilter<LogDoc>);
  }
  if (params.targetType) {
    clauses.push({ 'fields.targetType': { $eq: params.targetType } } as DocumentFilter<LogDoc>);
  }
  if (params.projectId) {
    clauses.push({ 'fields.projectId': { $eq: params.projectId } } as DocumentFilter<LogDoc>);
  }
  if (params.plugin) {
    clauses.push({ 'fields.pluginId': { $eq: params.plugin } } as DocumentFilter<LogDoc>);
  }
  if (params.service) {
    clauses.push({ source: { $eq: params.service } });
  }
  if (params.level) {
    const levels = params.level
      .split(',')
      .map((l) => l.trim().toLowerCase())
      .filter(Boolean);
    if (levels.length === 1) {
      clauses.push({ level: { $eq: levels[0] } });
    } else if (levels.length > 1) {
      clauses.push({ level: { $in: levels } });
    }
  }
  if (params.requestId) {
    clauses.push({ 'fields.requestId': { $eq: params.requestId } } as DocumentFilter<LogDoc>);
  }
  if (params.traceId) {
    clauses.push({ 'fields.traceId': { $eq: params.traceId } } as DocumentFilter<LogDoc>);
  }
  const fromTs = parseTimestamp(params.from);
  if (fromTs !== undefined) {
    clauses.push({ timestamp: { $gte: fromTs } });
  }
  const toTs = parseTimestamp(params.to);
  if (toTs !== undefined) {
    clauses.push({ timestamp: { $lte: toTs } });
  }
  if (params.search && params.search.trim()) {
    const term = params.search.trim();
    clauses.push({
      $or: [
        { message: { $contains: term } },
        { logId: { $eq: term } },
        { 'fields.targetId': { $eq: term } } as DocumentFilter<LogDoc>,
      ],
    });
  }
  if (cursor) {
    clauses.push({
      $or: [
        { timestamp: { $lt: cursor.timestamp } },
        {
          $and: [
            { timestamp: { $eq: cursor.timestamp } },
            { logId: { $lt: cursor.logId } },
          ],
        },
      ],
    });
  }

  if (clauses.length === 0) {
    return {};
  }
  if (clauses.length === 1) {
    return clauses[0]!;
  }
  return { $and: clauses };
}

async function hasPermission(
  deps: AuditLogsRouteDeps,
  principal: AuthenticatedPrincipal | null,
  permission: typeof PERMISSIONS.AUDIT_READ | typeof PERMISSIONS.LOGS_READ,
  projectId?: string,
): Promise<boolean> {
  if (!deps.authEnabled) {
    return true;
  }
  if (!principal || !deps.pdp?.authorize) {
    return false;
  }
  const orgDecision = await deps.pdp.authorize({
    principal,
    action: permission,
    resource: { type: 'iam', scope: 'organization' },
  });
  if (orgDecision.allow) {
    return true;
  }
  if (projectId) {
    const projectDecision = await deps.pdp.authorize({
      principal,
      action: permission,
      resource: { type: 'project', scope: 'project', projectId },
    });
    return projectDecision.allow;
  }
  return false;
}

async function resolvePrincipalAndAuthorize(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AuditLogsRouteDeps,
  requiredPermission: typeof PERMISSIONS.AUDIT_READ | typeof PERMISSIONS.LOGS_READ,
  projectId?: string,
): Promise<{ principal: AuthenticatedPrincipal | null; tenantId?: string; mode: 'local' | 'secured' } | null> {
  if (!deps.authEnabled) {
    return { principal: null, tenantId: undefined, mode: 'local' };
  }
  const auth = request.authContext;
  if (!auth) {
    void sendAuthError(reply, 401);
    return null;
  }
  const principal = request.principal ?? authContextToPrincipal(auth);

  if (!principal.tenantId) {
    void reply.code(403).send({
      ok: false,
      error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
        details: { permission: requiredPermission },
        message: 'Tenant context is required for secured log access.',
        correlationId: String(request.id),
      }),
    });
    return null;
  }

  if (await hasPermission(deps, principal, requiredPermission, projectId)) {
    return { principal, tenantId: principal.tenantId, mode: 'secured' };
  }

  void reply.code(403).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
      details: { permission: requiredPermission },
      message: `Missing required permission "${requiredPermission}".`,
      correlationId: String(request.id),
    }),
  });
  return null;
}

async function authorizeAndResolveOrigin(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: AuditLogsRouteDeps,
  q: AdminLogsQueryParams,
): Promise<{
  access: { principal: AuthenticatedPrincipal | null; tenantId?: string; mode: 'local' | 'secured' };
  effectiveParams: AdminLogsQueryParams;
} | null> {
  if (q.origin !== undefined && !ALLOWED_ORIGINS.has(q.origin)) {
    void reply.code(400).send({
      ok: false,
      error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        details: { field: 'origin' },
        message: 'Invalid origin filter. Allowed values: "platform", "plugin".',
        correlationId: String(request.id),
      }),
    });
    return null;
  }

  const requiredPerm =
    q.origin === 'plugin' ? PERMISSIONS.LOGS_READ : PERMISSIONS.AUDIT_READ;
  const access = await resolvePrincipalAndAuthorize(
    request,
    reply,
    deps,
    requiredPerm,
    q.projectId,
  );
  if (!access) {
    return null;
  }

  const effectiveParams: AdminLogsQueryParams =
    !q.origin &&
    access.mode === 'secured' &&
    !(await hasPermission(deps, access.principal, PERMISSIONS.LOGS_READ, q.projectId))
      ? { ...q, origin: 'platform' }
      : q;

  return { access, effectiveParams };
}

const adminLogItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    eventId: { type: 'string' },
    time: { type: 'string', format: 'date-time' },
    timestamp: { type: 'number' },
    expiresAt: { type: 'number' },
    level: { type: 'string' },
    msg: { type: 'string' },
    source: { type: 'string' },
  },
  required: ['id', 'eventId', 'time', 'timestamp', 'level', 'msg', 'source'],
  additionalProperties: true,
} as const;

const adminLogsQuerySchema = {
  type: 'object',
  properties: {
    origin: { type: 'string' },
    eventId: { type: 'string' },
    actorId: { type: 'string' },
    actorType: { type: 'string' },
    event: { type: 'string' },
    outcome: { type: 'string' },
    targetId: { type: 'string' },
    targetType: { type: 'string' },
    projectId: { type: 'string' },
    plugin: { type: 'string' },
    service: { type: 'string' },
    level: { type: 'string' },
    requestId: { type: 'string' },
    traceId: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    search: { type: 'string' },
    limit: { type: 'string' },
    cursor: { type: 'string' },
  },
  additionalProperties: false,
} as const;

export function registerAuditLogsRoutes(app: FastifyInstance, deps: AuditLogsRouteDeps): void {
  app.get<{ Querystring: AdminLogsQueryParams }>(
    '/api/v1/admin/logs',
    {
      schema: {
        tags: ['Audit'],
        summary: 'Query unified actor-attributed logs and platform audit events',
        querystring: adminLogsQuerySchema,
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { const: true },
              data: {
                type: 'object',
                properties: {
                  logs: { type: 'array', items: adminLogItemSchema },
                  hasMore: { type: 'boolean' },
                  nextCursor: { type: 'string' },
                  mode: { enum: ['local', 'secured'] },
                  degraded: { type: 'boolean' },
                },
                required: ['logs', 'hasMore', 'mode', 'degraded'],
                additionalProperties: false,
              },
            },
            required: ['ok', 'data'],
            additionalProperties: false,
          },
        },
      },
    },
    async (request, reply) => {
      const q = request.query ?? {};
      const resolved = await authorizeAndResolveOrigin(request, reply, deps, q);
      if (!resolved) {
        return;
      }
      const { access, effectiveParams } = resolved;

      if (!deps.docs) {
        return reply.send({
          ok: true,
          data: {
            logs: [],
            hasMore: false,
            mode: access.mode,
            degraded: true,
          },
        });
      }

      const limit = Math.max(
        1,
        Math.min(Number.parseInt(q.limit ?? '', 10) || DEFAULT_LIMIT, MAX_LIMIT),
      );
      const cursor = q.cursor ? decodeCursor(q.cursor) : null;
      const filter = buildQueryFilter(effectiveParams, access.tenantId, cursor);
      const rows = await deps.docs.find<LogDoc>(LOGS_COLLECTION, filter, {
        sort: { timestamp: -1, logId: -1 },
        limit: limit + 1,
      });

      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const last = slice[slice.length - 1];

      return reply.send({
        ok: true,
        data: {
          logs: slice.map(flattenLogDoc),
          hasMore,
          ...(hasMore && last ? { nextCursor: encodeCursor(last) } : {}),
          mode: access.mode,
          degraded: false,
        },
      });
    },
  );

  app.get<{ Querystring: AdminLogsQueryParams & { maxRecords?: string } }>(
    '/api/v1/admin/logs/export',
    {
      schema: {
        tags: ['Audit'],
        summary: 'Export filtered actor-attributed logs and audit events with explicit truncation cap',
        querystring: {
          ...adminLogsQuerySchema,
          properties: {
            ...adminLogsQuerySchema.properties,
            maxRecords: { type: 'string' },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { const: true },
              data: {
                type: 'object',
                properties: {
                  logs: { type: 'array', items: adminLogItemSchema },
                  truncated: { type: 'boolean' },
                  limit: { type: 'integer' },
                  exportedAt: { type: 'string', format: 'date-time' },
                  mode: { enum: ['local', 'secured'] },
                  degraded: { type: 'boolean' },
                },
                required: ['logs', 'truncated', 'limit', 'exportedAt', 'mode', 'degraded'],
                additionalProperties: false,
              },
            },
            required: ['ok', 'data'],
            additionalProperties: false,
          },
        },
      },
    },
    async (request, reply) => {
      const q = request.query ?? {};
      const resolved = await authorizeAndResolveOrigin(request, reply, deps, q);
      if (!resolved) {
        return;
      }
      const { access, effectiveParams } = resolved;

      const exportLimit = Math.max(
        1,
        Math.min(
          Number.parseInt(q.maxRecords ?? q.limit ?? '', 10) || DEFAULT_EXPORT_LIMIT,
          MAX_EXPORT_LIMIT,
        ),
      );

      if (!deps.docs) {
        return reply.send({
          ok: true,
          data: {
            logs: [],
            truncated: false,
            limit: exportLimit,
            exportedAt: new Date().toISOString(),
            mode: access.mode,
            degraded: true,
          },
        });
      }

      const collected: Record<string, unknown>[] = [];
      let cursor: CursorPayload | null = null;
      let truncated = false;

      while (collected.length < exportLimit) {
        const remaining = exportLimit - collected.length;
        const pageSize = Math.min(remaining, MAX_LIMIT);
        const filter = buildQueryFilter(effectiveParams, access.tenantId, cursor);
        const rows = await deps.docs.find<LogDoc>(LOGS_COLLECTION, filter, {
          sort: { timestamp: -1, logId: -1 },
          limit: pageSize + 1,
        });
        const hasMore = rows.length > pageSize;
        const slice = hasMore ? rows.slice(0, pageSize) : rows;
        collected.push(...slice.map(flattenLogDoc));
        if (!hasMore || slice.length === 0) {
          break;
        }
        if (collected.length >= exportLimit) {
          truncated = true;
          break;
        }
        const last = slice[slice.length - 1]!;
        cursor = { timestamp: last.timestamp, logId: last.logId };
      }

      return reply.send({
        ok: true,
        data: {
          logs: collected,
          truncated,
          limit: exportLimit,
          exportedAt: new Date().toISOString(),
          mode: access.mode,
          degraded: false,
        },
      });
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/v1/admin/logs/:id/related',
    {
      config: { uxFixture: { validResult: 'error-envelope' } },
      schema: {
        tags: ['Audit'],
        summary: 'Read technical logs correlated to an audit event (requires logs:read)',
        params: {
          type: 'object',
          properties: { id: { type: 'string', minLength: 1 } },
          required: ['id'],
          additionalProperties: false,
        },
        querystring: { type: 'object', additionalProperties: false },
        response: {
          200: {
            type: 'object',
            properties: {
              ok: { const: true },
              data: {
                type: 'object',
                properties: {
                  logs: { type: 'array', items: adminLogItemSchema },
                  total: { type: 'integer' },
                },
                required: ['logs', 'total'],
                additionalProperties: false,
              },
            },
            required: ['ok', 'data'],
            additionalProperties: false,
          },
        },
      },
    },
    async (request, reply) => {
      const access = await resolvePrincipalAndAuthorize(
        request,
        reply,
        deps,
        PERMISSIONS.LOGS_READ,
      );
      if (!access) {
        return;
      }

      if (!deps.docs) {
        return reply.send({ ok: true, data: { logs: [], total: 0 } });
      }

      const [target] = await deps.docs.find<LogDoc>(
        LOGS_COLLECTION,
        {
          $and: [
            { logId: { $eq: request.params.id } },
            ...(access.tenantId
              ? [{ 'fields.tenantId': { $eq: access.tenantId } } as DocumentFilter<LogDoc>]
              : []),
          ],
        },
        { limit: 1 },
      );

      if (!target) {
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: `Log entry "${request.params.id}" not found.`,
            correlationId: String(request.id),
          }),
        });
      }

      const targetProjectId =
        typeof target.fields.projectId === 'string' ? target.fields.projectId : undefined;
      const canReadAudit =
        access.mode === 'local' ||
        (await hasPermission(deps, access.principal, PERMISSIONS.AUDIT_READ, targetProjectId));

      if (target.fields.origin === 'platform' && !canReadAudit) {
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: PERMISSIONS.AUDIT_READ },
            message: 'Missing required permission "audit:read" for platform audit event.',
            correlationId: String(request.id),
          }),
        });
      }

      const requestId =
        typeof target.fields.requestId === 'string' ? target.fields.requestId : undefined;
      const traceId =
        typeof target.fields.traceId === 'string' ? target.fields.traceId : undefined;
      const executionId =
        typeof target.fields.executionId === 'string' ? target.fields.executionId : undefined;
      const correlationId =
        typeof target.fields.correlationId === 'string' ? target.fields.correlationId : undefined;

      const corrClauses: DocumentFilter<LogDoc>[] = [];
      if (requestId) {
        corrClauses.push({ 'fields.requestId': { $eq: requestId } } as DocumentFilter<LogDoc>);
      }
      if (traceId) {
        corrClauses.push({ 'fields.traceId': { $eq: traceId } } as DocumentFilter<LogDoc>);
      }
      if (executionId) {
        corrClauses.push({ 'fields.executionId': { $eq: executionId } } as DocumentFilter<LogDoc>);
      }
      if (correlationId) {
        corrClauses.push({ 'fields.correlationId': { $eq: correlationId } } as DocumentFilter<LogDoc>);
      }

      if (corrClauses.length === 0) {
        return reply.send({ ok: true, data: { logs: [], total: 0 } });
      }

      const related = await deps.docs.find<LogDoc>(
        LOGS_COLLECTION,
        {
          $and: [
            ...(access.tenantId
              ? [{ 'fields.tenantId': { $eq: access.tenantId } } as DocumentFilter<LogDoc>]
              : []),
            ...(!canReadAudit
              ? [{ 'fields.origin': { $ne: 'platform' } } as DocumentFilter<LogDoc>]
              : []),
            { $or: corrClauses },
          ],
        },
        { sort: { timestamp: 1, logId: 1 }, limit: 200 },
      );

      const filtered = related.filter(
        (r) => r.logId !== target.logId && (canReadAudit || r.fields.origin !== 'platform'),
      );
      return reply.send({
        ok: true,
        data: {
          logs: filtered.map(flattenLogDoc),
          total: filtered.length,
        },
      });
    },
  );
}
