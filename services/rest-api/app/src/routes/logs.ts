import { withUxErrorResponses } from './route-schema.js';
/**
 * @module @kb-labs/rest-api-app/routes/logs
 * Live log streaming and querying endpoints
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import { platform } from "@kb-labs/core-runtime";
import {
  redactSecretsOneWay,
  type ILogPersistence,
  type LogLevel,
  type LogQuery,
  type LogRecord,
} from "@kb-labs/core-platform";
import {
  PERMISSIONS,
  permissionSetAllows,
  pluginAccessPermissionId,
  WILDCARD_PERMISSION,
} from "@kb-labs/core-contracts";
import { readForwardedIdentity } from "@kb-labs/gateway-contracts";
import { createSseStream } from "@kb-labs/shared-http";
import { isSecuredRestMode, requireRestLogPermission } from "./operator-authorization.js";
import { runGovernedLlmComplete } from "./governed-llm.js";

interface LogAccessScope {
  readonly tenantId?: string;
  readonly projectId?: string;
  readonly secured: boolean;
  readonly permissions: readonly string[];
  readonly wildcard: boolean;
}

function resolveLogAccessScope(request: FastifyRequest): LogAccessScope {
  const secured = Boolean(process.env.GATEWAY_INTERNAL_SECRET)
    || process.env.KB_SECURED_MODE === "true"
    || process.env.KB_TOPOLOGY === "secured";
  const runtimeProjectId = process.env.KB_PROJECT_ID?.trim() || undefined;
  if (!secured) {
    return {
      projectId: runtimeProjectId,
      secured: false,
      permissions: [WILDCARD_PERMISSION],
      wildcard: true,
    };
  }
  const identity = readForwardedIdentity(request.headers, process.env.GATEWAY_INTERNAL_SECRET);
  if (identity.kind !== "identity") {
    return {
      projectId: runtimeProjectId,
      secured: true,
      permissions: [],
      wildcard: false,
    };
  }
  return {
    tenantId: identity.auth.namespaceId,
    projectId: runtimeProjectId ?? identity.auth.projectId,
    secured: true,
    permissions: identity.auth.permissions,
    wildcard: identity.auth.permissions.includes(WILDCARD_PERMISSION),
  };
}

function isScopedLogCaller(scope: LogAccessScope): boolean {
  return Boolean(scope.projectId || (scope.secured && (scope.tenantId || !scope.wildcard)));
}

function isRecordAllowedInScope(record: LogRecord, scope: LogAccessScope): boolean {
  if (scope.secured && !scope.tenantId) {
    return false;
  }
  const recordProjectId =
    typeof record.fields.projectId === "string" && record.fields.projectId.length > 0
      ? record.fields.projectId
      : undefined;
  if (scope.projectId) {
    if (record.fields.logKind === "lifecycle") {
      return false;
    }
    if (recordProjectId !== scope.projectId) {
      return false;
    }
  }
  if (scope.secured) {
    if (!scope.tenantId) {
      return false;
    }
    if (typeof record.fields.tenantId !== "string" || record.fields.tenantId !== scope.tenantId) {
      return false;
    }
  }
  if (scope.secured && !scope.wildcard) {
    if (recordProjectId !== undefined || record.fields.logKind === "execution") {
      if (!scope.projectId || recordProjectId !== scope.projectId) {
        return false;
      }
      if (!permissionSetAllows(scope.permissions, PERMISSIONS.PROJECTS_READ)) {
        return false;
      }
    } else if (scope.projectId && !permissionSetAllows(scope.permissions, PERMISSIONS.PROJECTS_READ)) {
      return false;
    }
    const pluginId = typeof record.fields.pluginId === "string"
      ? record.fields.pluginId
      : typeof record.fields.plugin === "string"
        ? record.fields.plugin
        : undefined;
    if (pluginId && !permissionSetAllows(scope.permissions, pluginAccessPermissionId(pluginId))) {
      return false;
    }
  }
  return true;
}

function matchesPluginFilter(recordPlugin: unknown, requestedPlugin: string): boolean {
  if (typeof recordPlugin !== "string" || recordPlugin.length === 0) {
    return false;
  }
  const actual = recordPlugin.trim();
  const target = requestedPlugin.trim();
  if (!target) {
    return true;
  }
  if (actual === target) {
    return true;
  }
  // Match short plugin IDs (e.g. "agents") with scoped IDs (e.g. "@kb-labs/agents") and vice versa
  const actualShort = actual.includes("/") ? actual.slice(actual.lastIndexOf("/") + 1) : actual;
  const targetShort = target.includes("/") ? target.slice(target.lastIndexOf("/") + 1) : target;
  if (!target.includes("/") && actualShort === target) {
    return true;
  }
  if (!actual.includes("/") && targetShort === actual) {
    return true;
  }
  return false;
}

function getRecordPlugin(raw: LogRecord): string | undefined {
  const val = raw.fields.pluginId ?? raw.fields.plugin;
  return typeof val === "string" && val.length > 0 ? val : undefined;
}

type LogQuerySummary = {
  errors: number;
  warnings: number;
  traces: number;
  executions: number;
  exact: boolean;
};

const MAX_LOG_QUERY_LIMIT = 1000;
const SUMMARY_CACHE_MAX = 64;
const SUMMARY_CACHE_TTL_MS = 10_000;
const summaryCache = new Map<string, { summary: LogQuerySummary; expiresAt: number }>();

function getSummaryCacheKey(scope: LogAccessScope, query: Record<string, string | undefined>): string {
  return JSON.stringify([
    scope.secured,
    scope.tenantId ?? "",
    scope.projectId ?? "",
    scope.wildcard,
    [...scope.permissions].sort(),
    query.level ?? "",
    query.plugin ?? "",
    query.service ?? "",
    query.nodeId ?? "",
    query.traceId ?? "",
    query.requestId ?? "",
    query.reasonCode ?? "",
    query.runId ?? "",
    query.executionId ?? "",
    query.from ?? "",
    query.to ?? "",
    query.search?.trim() ?? "",
  ]);
}

function getCachedSummary(key: string): LogQuerySummary | undefined {
  const entry = summaryCache.get(key);
  if (!entry) {
    return undefined;
  }
  if (entry.expiresAt <= Date.now()) {
    summaryCache.delete(key);
    return undefined;
  }
  return entry.summary;
}

function setCachedSummary(key: string, summary: LogQuerySummary): void {
  if (summaryCache.size >= SUMMARY_CACHE_MAX) {
    const oldestKey = summaryCache.keys().next().value;
    if (oldestKey !== undefined) {
      summaryCache.delete(oldestKey);
    }
  }
  summaryCache.set(key, { summary, expiresAt: Date.now() + SUMMARY_CACHE_TTL_MS });
}

function computeQuerySummary(
  records: readonly LogRecord[],
  exact: boolean,
): LogQuerySummary {
  let errors = 0;
  let warnings = 0;
  const traces = new Set<string>();
  const executions = new Set<string>();
  for (const rec of records) {
    if (rec.level === "error" || rec.level === "fatal") {
      errors += 1;
    } else if (rec.level === "warn") {
      warnings += 1;
    }
    const traceId = rec.fields.traceId ?? rec.fields.trace;
    if (typeof traceId === "string" && traceId.length > 0) {
      traces.add(traceId);
    }
    const executionId = rec.fields.executionId;
    if (typeof executionId === "string" && executionId.length > 0) {
      executions.add(executionId);
    }
  }
  return {
    errors,
    warnings,
    traces: traces.size,
    executions: executions.size,
    exact,
  };
}

function matchesRequestLogFilters(
  raw: LogRecord,
  levelSet: ReadonlySet<LogLevel> | null,
  queryParams: {
    plugin?: string;
    service?: string;
    traceId?: string;
    requestId?: string;
    reasonCode?: string;
  },
): boolean {
  if (levelSet && !levelSet.has(raw.level)) {
    return false;
  }
  if (queryParams.plugin && !matchesPluginFilter(getRecordPlugin(raw), queryParams.plugin)) {
    return false;
  }
  if (queryParams.service) {
    const serviceValue = String(raw.fields.serviceId ?? raw.source ?? "");
    if (serviceValue !== queryParams.service) {
      return false;
    }
  }
  if (queryParams.traceId) {
    const traceValue = String(raw.fields.traceId ?? raw.fields.trace ?? "");
    if (traceValue !== queryParams.traceId) {
      return false;
    }
  }
  if (queryParams.requestId && String(raw.fields.requestId ?? "") !== queryParams.requestId) {
    return false;
  }
  if (queryParams.reasonCode && String(raw.fields.reasonCode ?? "") !== queryParams.reasonCode) {
    return false;
  }
  return true;
}

async function scanAuthorizedLogs(
  query: LogQuery,
  scope: LogAccessScope,
  options: {
    maxAuthorized: number;
    pageSize?: number;
    predicate?: (rec: LogRecord) => boolean;
  },
): Promise<LogRecord[]> {
  const pageSize = options.pageSize ?? 500;
  const collected: LogRecord[] = [];
  let scanOffset = 0;
  const maxScanRows = 20_000;
  while (collected.length < options.maxAuthorized && scanOffset < maxScanRows) {
    const batch = await platform.logs.query(
      query,
      scanOffset === 0 ? { limit: pageSize } : { limit: pageSize, offset: scanOffset },
    );
    for (const rec of batch.logs) {
      if (!isRecordAllowedInScope(rec, scope)) {
        continue;
      }
      if (options.predicate && !options.predicate(rec)) {
        continue;
      }
      collected.push(rec);
      if (collected.length >= options.maxAuthorized) {
        break;
      }
    }
    if (!batch.hasMore || batch.logs.length === 0) {
      break;
    }
    scanOffset += batch.logs.length;
  }
  return collected;
}

function getLogPersistence(): ILogPersistence | undefined {
  const candidate = platform.getAdapter<ILogPersistence>("logPersistence");
  return candidate && typeof candidate.queryAfterSeq === "function" ? candidate : undefined;
}

/** Frontend-shaped log record returned by toFrontendLogRecord */
interface FrontendLogRecord {
  id: string;
  time: string;
  level: string;
  msg: string;
  plugin?: string;
  [key: string]: unknown;
}

/** Statistics shape used in summarization */
interface LogStats {
  total: number;
  byLevel: Record<string, number>;
  byPlugin: Record<string, number>;
  topErrors: Array<{ message: string; count: number }>;
  timeRange: { from: string | null; to: string | null };
}

/** Error entry shape used in topErrors iteration */
interface TopError {
  message: string;
  count: number;
}

const logRecordSchema = { type: 'object', properties: { id: { type: 'string' }, time: { type: 'string', format: 'date-time' }, level: { type: 'string' }, msg: { type: 'string' }, plugin: { type: 'string' } }, required: ['id', 'time', 'level', 'msg'], additionalProperties: true } as const;
const logQuerySchema = { type: 'object', properties: { level: { type: 'string', pattern: '^(trace|debug|info|warn|error|fatal|TRACE|DEBUG|INFO|WARN|ERROR|FATAL)(,(trace|debug|info|warn|error|fatal|TRACE|DEBUG|INFO|WARN|ERROR|FATAL))*$' }, plugin: { type: 'string' }, service: { type: 'string', minLength: 1 }, nodeId: { type: 'string', minLength: 1 }, origin: { enum: ['platform', 'plugin'] }, actorId: { type: 'string', minLength: 1 }, actorType: { type: 'string', minLength: 1 }, event: { type: 'string', minLength: 1 }, outcome: { type: 'string', minLength: 1 }, targetId: { type: 'string', minLength: 1 }, traceId: { type: 'string', minLength: 1 }, requestId: { type: 'string', minLength: 1 }, reasonCode: { type: 'string', minLength: 1 }, runId: { type: 'string', minLength: 1 }, executionId: { type: 'string', minLength: 1 }, from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' }, search: { type: 'string', minLength: 1 }, limit: { type: 'string', pattern: '^[1-9][0-9]*$' }, offset: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' }, scanCursor: { type: 'string', pattern: '^(0|[1-9][0-9]*)$' } }, additionalProperties: false } as const;

/**
 * Map Pino numeric level to string level
 */
function mapPinoLevelToString(level: number | string): string {
  if (typeof level === "string") {
    return level;
  }

  // Pino levels: 10=trace, 20=debug, 30=info, 40=warn, 50=error, 60=fatal
  if (level <= 10) {
    return "trace";
  }
  if (level <= 20) {
    return "debug";
  }
  if (level <= 30) {
    return "info";
  }
  if (level <= 40) {
    return "warn";
  }
  if (level <= 50) {
    return "error";
  }
  return "fatal";
}

/**
 * Convert internal LogRecord to frontend LogRecord format
 */
function toFrontendLogRecord(record: LogRecord): FrontendLogRecord {
  // Always trust canonical record.level; never let untrusted fields.level overwrite it.
  const levelStr = record.level;

  // Ensure message is a string
  const messageStr =
    typeof record.message === "string"
      ? record.message
      : JSON.stringify(record.message);

  // Remove reserved canonical keys from fields to prevent read-side spoofing/overwrite.
  const {
    id: _id,
    level: _level,
    time: _time,
    msg: _msg,
    message: _message,
    source: _source,
    ...restFields
  } = record.fields;
  const pluginId = record.fields.pluginId ?? record.fields.plugin;

  return {
    ...restFields,
    ...(typeof pluginId === 'string' ? { plugin: pluginId } : {}),
    // Canonical fields placed LAST so untrusted fields can never overwrite them.
    id: record.id,
    time: new Date(record.timestamp).toISOString(),
    level: levelStr,
    msg: messageStr,
    source: record.source,
  };
}

/**
 * Build LLM prompt for log summarization
 */
function buildLogSummaryPrompt(
  question: string,
  logs: FrontendLogRecord[],
  stats: LogStats,
  includeContext: {
    errors?: boolean;
    warnings?: boolean;
    info?: boolean;
    metadata?: boolean;
    stackTraces?: boolean;
  },
): string {
  let prompt = `You are analyzing application logs. User question: "${redactSecretsOneWay(question)}"\n\n`;

  // Add statistics
  prompt += `Statistics:\n`;
  prompt += `Total logs: ${stats.total}\n`;
  prompt += `Errors: ${stats.byLevel.error || 0}\n`;
  prompt += `Warnings: ${stats.byLevel.warn || 0}\n`;
  prompt += `Info: ${stats.byLevel.info || 0}\n`;

  if (stats.timeRange.from && stats.timeRange.to) {
    prompt += `Time range: ${stats.timeRange.from} to ${stats.timeRange.to}\n`;
  }

  if (stats.topErrors.length > 0) {
    prompt += `\nTop Errors:\n`;
    stats.topErrors.slice(0, 5).forEach((err: TopError, idx: number) => {
      prompt += `${idx + 1}. "${redactSecretsOneWay(err.message)}" (${err.count} occurrences)\n`;
    });
  }

  // Filter logs based on includeContext
  const relevantLogs = logs.filter((log) => {
    if (!includeContext.errors && (log.level === "error" || log.level === "fatal")) {
      return false;
    }
    if (!includeContext.warnings && log.level === "warn") {
      return false;
    }
    if (!includeContext.info && log.level === "info") {
      return false;
    }
    return true;
  });

  // Add log entries (limit to 100 most recent)
  prompt += `\nLog Entries (${Math.min(relevantLogs.length, 100)} most recent):\n`;
  relevantLogs.slice(-100).forEach((log) => {
    prompt += `[${log.time}] ${log.level.toUpperCase()}`;

    if (includeContext.metadata && log.plugin) {
      prompt += ` [${log.plugin}]`;
    }

    prompt += `: ${redactSecretsOneWay(log.msg || "(no message)")}\n`;

    if (includeContext.metadata && (log.traceId || log.executionId)) {
      if (log.traceId) {
        prompt += `  traceId: ${log.traceId}\n`;
      }
      if (log.executionId) {
        prompt += `  executionId: ${log.executionId}\n`;
      }
    }

    const rawErr = log.err ?? log.error;
    if (includeContext.stackTraces && rawErr) {
      if (typeof rawErr === "string") {
        prompt += `  error: ${redactSecretsOneWay(rawErr)}\n`;
      } else if (typeof rawErr === "object" && "stack" in rawErr && typeof rawErr.stack === "string") {
        prompt += `  stack: ${redactSecretsOneWay(rawErr.stack.split("\n").slice(0, 5).join("\n  "))}\n`;
      }
    }
  });

  // Add instructions
  prompt += `\nInstructions:\n`;
  prompt += `Provide a clear, concise summary answering the user's question as plain text. Focus on:\n`;
  prompt += `1. What happened (timeline of events)\n`;
  prompt += `2. Root causes if errors are present\n`;
  prompt += `3. Patterns or trends you notice\n`;
  prompt += `4. Actionable recommendations if applicable\n`;
  prompt += `\nKeep the summary under 300 words. Use simple paragraphs separated by double newlines. Do not use markdown formatting (no **, ##, -, or other markdown syntax). Write in clear, professional language.\n`;

  return prompt;
}

/**
 * Extract correlation keys from log for finding related logs
 */
function extractCorrelationKeys(log: LogRecord): {
  requestId?: string;
  traceId?: string;
  executionId?: string;
  sessionId?: string;
} {
  return {
    requestId: log.fields.requestId as string | undefined,
    traceId: log.fields.traceId as string | undefined,
    executionId: log.fields.executionId as string | undefined,
    sessionId: log.fields.sessionId as string | undefined,
  };
}

/**
 * Find logs related to the given log
 * Strategy:
 * 1. Try requestId/traceId/executionId (most specific)
 * 2. Fallback to time window + same source
 */
async function findRelatedLogs(
  targetLog: LogRecord,
  scope: LogAccessScope,
): Promise<FrontendLogRecord[]> {
  const correlationKeys = extractCorrelationKeys(targetLog);
  const timeWindow = 60000; // 1 minute before/after

  // Strategy 1: Find by correlation IDs (NEVER put nodeId in the OR predicate)
  if (
    correlationKeys.requestId ||
    correlationKeys.traceId ||
    correlationKeys.executionId
  ) {
    const relatedLogs = await scanAuthorizedLogs(
      {
        from: targetLog.timestamp - timeWindow,
        to: targetLog.timestamp + timeWindow,
        ...(scope.projectId ? { projectId: scope.projectId } : {}),
        ...(scope.secured && scope.tenantId ? { tenantId: scope.tenantId } : {}),
      },
      scope,
      {
        maxAuthorized: 200,
        predicate: (log) => {
          if (log.id === targetLog.id) {
            return false;
          }
          const logKeys = extractCorrelationKeys(log);
          return Boolean(
            (correlationKeys.requestId &&
              logKeys.requestId === correlationKeys.requestId) ||
              (correlationKeys.traceId &&
                logKeys.traceId === correlationKeys.traceId) ||
              (correlationKeys.executionId &&
                logKeys.executionId === correlationKeys.executionId) ||
              (correlationKeys.sessionId &&
                logKeys.sessionId === correlationKeys.sessionId),
          );
        },
      },
    );

    if (relatedLogs.length > 0) {
      return relatedLogs
        .sort((a, b) => a.timestamp - b.timestamp)
        .map(toFrontendLogRecord);
    }
  }

  // Strategy 2: Fallback to time window + same source within scope (RBAC before limit)
  const fallbackLogs = await scanAuthorizedLogs(
    {
      source: targetLog.source,
      from: targetLog.timestamp - timeWindow,
      to: targetLog.timestamp + timeWindow,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(scope.secured && scope.tenantId ? { tenantId: scope.tenantId } : {}),
    },
    scope,
    {
      maxAuthorized: 50,
      predicate: (log) => log.id !== targetLog.id,
    },
  );

  return fallbackLogs
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(toFrontendLogRecord);
}

/**
 * Generate fallback summary when LLM is unavailable
 */
function generateFallbackSummary(
  stats: LogStats,
  logs: FrontendLogRecord[],
): string {
  let summary = `Log Summary\n\n`;

  summary += `Total Logs: ${stats.total}\n\n`;

  // Level breakdown
  summary += `By Level:\n`;
  Object.entries(stats.byLevel).forEach(([level, count]) => {
    summary += `${level}: ${count}\n`;
  });
  summary += `\n`;

  // Plugin breakdown
  if (Object.keys(stats.byPlugin).length > 0) {
    summary += `By Plugin:\n`;
    Object.entries(stats.byPlugin)
      .sort(
        (a: [string, unknown], b: [string, unknown]) =>
          (b[1] as number) - (a[1] as number),
      )
      .slice(0, 5)
      .forEach(([plugin, count]) => {
        summary += `${plugin}: ${count}\n`;
      });
    summary += `\n`;
  }

  // Top errors
  if (stats.topErrors.length > 0) {
    summary += `Top Errors:\n`;
    stats.topErrors.slice(0, 5).forEach((err: TopError, idx: number) => {
      summary += `${idx + 1}. "${err.message}" (${err.count} times)\n`;
    });
    summary += `\n`;
  }

  // Time range
  if (stats.timeRange.from && stats.timeRange.to) {
    summary += `Time Range: ${stats.timeRange.from} to ${stats.timeRange.to}\n\n`;
  }

  summary += `Note: LLM summarization is not available. This is a basic statistical summary.`;

  return redactSecretsOneWay(summary);
}

/**
 * Register log observability routes
 */
export async function registerLogRoutes(
  server: FastifyInstance,
): Promise<void> {
  /**
   * GET /api/v1/logs
   * Query logs with filters
   */
  server.get<{
    Querystring: {
      from?: string;
      to?: string;
      level?: string;
      plugin?: string;
      service?: string;
      nodeId?: string;
      origin?: 'platform' | 'plugin';
      actorId?: string;
      actorType?: string;
      event?: string;
      outcome?: string;
      targetId?: string;
      traceId?: string;
      requestId?: string;
      reasonCode?: string;
      runId?: string;
      executionId?: string;
      tenantId?: string;
      search?: string;
      limit?: string;
      offset?: string;
      scanCursor?: string;
    };
  }>(
    "/api/v1/logs",
    { config: { uxFixture: { validResult: 'error-envelope' } }, schema: { tags: ["Logs"], summary: "Query logs with filters", querystring: logQuerySchema, response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, data: { type: 'object', properties: { logs: { type: 'array', items: logRecordSchema }, total: { type: 'integer' }, hasMore: { type: 'boolean' }, incomplete: { type: 'boolean' }, nextScanCursor: { type: 'integer' }, summary: { type: 'object', properties: { errors: { type: 'integer' }, warnings: { type: 'integer' }, traces: { type: 'integer' }, executions: { type: 'integer' }, exact: { type: 'boolean' } }, required: ['errors', 'warnings', 'traces', 'executions', 'exact'], additionalProperties: false }, filters: { type: 'object', properties: { level: { type: 'string' }, plugin: { type: 'string' }, service: { type: 'string' }, nodeId: { type: 'string' }, traceId: { type: 'string' }, requestId: { type: 'string' }, reasonCode: { type: 'string' }, runId: { type: 'string' }, executionId: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, search: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' }, scanCursor: { type: 'string' } }, additionalProperties: false }, source: { type: 'string' }, stats: { type: 'object', properties: { buffer: { type: 'object', properties: { size: { type: 'integer' }, maxSize: { type: 'integer' }, oldest: { type: 'string' }, newest: { type: 'string' } }, required: ['size', 'maxSize'], additionalProperties: false }, persistence: { type: 'object', properties: { totalLogs: { type: 'integer' }, oldestTimestamp: { type: 'string' }, newestTimestamp: { type: 'string' }, sizeBytes: { type: 'integer' } }, required: ['totalLogs', 'sizeBytes'], additionalProperties: false } }, additionalProperties: false } }, required: ['logs', 'total', 'hasMore', 'filters', 'stats'], additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } }) } },
    async (request, reply) => {
      const logAccess = await requireRestLogPermission(request, reply, [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]);
      if (!logAccess || reply.sent) {
        return;
      }
      const scope = resolveLogAccessScope(request);
      try {
        // Parse numeric query params (Fastify doesn't parse them automatically)
        const rawLimit = request.query.limit
          ? parseInt(request.query.limit, 10)
          : 100;
        const limit = Math.min(
          Math.max(Number.isFinite(rawLimit) ? rawLimit : 100, 1),
          MAX_LOG_QUERY_LIMIT,
        );
        const offset = request.query.offset
          ? parseInt(request.query.offset, 10)
          : 0;
        const requestedLevels = request.query.level
          ? request.query.level
              .split(',')
              .map((l) => l.trim().toLowerCase())
              .filter((l): l is LogLevel =>
                ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(l),
              )
          : [];
        const hasMultiLevel = requestedLevels.length > 1;
        const levelSet = requestedLevels.length > 0 ? new Set<LogLevel>(requestedLevels) : null;
        // Push nodeId, projectId, tenantId, requestId, traceId, reasonCode, and levels
        // straight into LogQuery so storage handles full pagination without truncation!
        // Only `service` (matches `serviceId ?? source`), short unscoped `plugin` IDs (alias-matched against `@scope/<name>`),
        // and non-wildcard secured RBAC require a post-filter scan. Canonical scoped plugin IDs push directly to storage.
        const needsRbacFilter = scope.secured && !scope.wildcard;
        const hasShortPluginFilter = Boolean(request.query.plugin && !request.query.plugin.includes("/"));
        const needsPostFilter = Boolean(request.query.service || hasShortPluginFilter || needsRbacFilter);

        // Build query from request params + mandatory server scope
        const query: LogQuery = {
          level: requestedLevels.length === 1 ? requestedLevels[0] : undefined,
          levels: hasMultiLevel ? requestedLevels : undefined,
          // Push canonical scoped pluginId directly; omit only for short unscoped IDs so `@kb-labs/<name>` also matches.
          ...(request.query.plugin && !hasShortPluginFilter ? { pluginId: request.query.plugin } : {}),
          nodeId: request.query.nodeId,
          ...(request.query.origin ? { origin: request.query.origin } : {}),
          ...(request.query.actorId ? { actorId: request.query.actorId } : {}),
          ...(request.query.actorType ? { actorType: request.query.actorType } : {}),
          ...(request.query.event ? { event: request.query.event } : {}),
          ...(request.query.outcome ? { outcome: request.query.outcome } : {}),
          ...(request.query.targetId ? { targetId: request.query.targetId } : {}),
          projectId: scope.projectId,
          tenantId: scope.secured ? scope.tenantId : undefined,
          traceId: request.query.traceId,
          requestId: request.query.requestId,
          reasonCode: request.query.reasonCode,
          runId: request.query.runId,
          executionId: request.query.executionId,
          from: request.query.from
            ? new Date(request.query.from).getTime()
            : undefined,
          to: request.query.to
            ? new Date(request.query.to).getTime()
            : undefined,
        };

        const hasScopedPluginFilter = Boolean(request.query.plugin && request.query.plugin.includes("/"));
        let usePostFilterScan = needsPostFilter;
        let frontendLogs: FrontendLogRecord[] = [];
        let total = 0;
        let hasMore = false;
        let incomplete = false;
        let nextScanCursor: number | undefined;
        let resultSource: string | undefined;
        let summary: LogQuerySummary = { errors: 0, warnings: 0, traces: 0, executions: 0, exact: true };

        if (!usePostFilterScan) {
          const result = request.query.search
            ? await platform.logs.search(request.query.search, { limit, offset, filters: query })
            : await platform.logs.query(query, { limit, offset });
          const needsDefensiveFilter = result.logs.some(
            (raw) =>
              !isRecordAllowedInScope(raw, scope) ||
              !matchesRequestLogFilters(raw, levelSet, request.query),
          );
          const matchedPage = needsDefensiveFilter
            ? result.logs.filter(
                (raw) =>
                  isRecordAllowedInScope(raw, scope) &&
                  matchesRequestLogFilters(raw, levelSet, request.query),
              )
            : result.logs;

          if (hasScopedPluginFilter && result.total === 0 && matchedPage.length === 0) {
            // Fall back to alias scan so scoped `@kb-labs/agents` also matches records stored with short `agents`.
            usePostFilterScan = true;
            delete query.pluginId;
          } else {
            frontendLogs = matchedPage.map(toFrontendLogRecord);
            total = needsDefensiveFilter && !result.hasMore && offset === 0 ? matchedPage.length : result.total;
            hasMore = result.hasMore;
            resultSource =
              "source" in result && typeof result.source === "string"
                ? result.source
                : undefined;

            if (!result.hasMore && offset === 0) {
              summary = computeQuerySummary(matchedPage, true);
            } else {
              const cacheKey = getSummaryCacheKey(scope, request.query);
              const cached = getCachedSummary(cacheKey);
              if (cached) {
                summary = cached;
              } else {
                const maxSummaryRows = 2_000;
                const pageSize = 500;
                let scanned: LogRecord[] = [];
                if (request.query.search) {
                  let scanOffset = 0;
                  while (scanned.length < maxSummaryRows && scanOffset < maxSummaryRows) {
                    const batch = await platform.logs.search(request.query.search, {
                      limit: pageSize,
                      offset: scanOffset,
                      filters: query,
                    });
                    for (const raw of batch.logs) {
                      if (!isRecordAllowedInScope(raw, scope) || !matchesRequestLogFilters(raw, levelSet, request.query)) {
                        continue;
                      }
                      scanned.push(raw);
                      if (scanned.length >= maxSummaryRows) {
                        break;
                      }
                    }
                    if (!batch.hasMore || batch.logs.length === 0) {
                      break;
                    }
                    scanOffset += batch.logs.length;
                  }
                } else {
                  scanned = await scanAuthorizedLogs(query, scope, {
                    maxAuthorized: maxSummaryRows,
                    pageSize,
                    predicate: (raw) => matchesRequestLogFilters(raw, levelSet, request.query),
                  });
                }
                summary = computeQuerySummary(scanned, total <= maxSummaryRows && scanned.length >= total);
                setCachedSummary(cacheKey, summary);
              }
            }
          }
        }

        if (usePostFilterScan) {
          // Resumable paginated scan with RBAC applied BEFORE search/slicing so hidden matches
          // never crowd out authorized records, act as a search oracle, or silently truncate.
          const collected: LogRecord[] = [];
          const searchLower = request.query.search?.trim().toLowerCase() ?? "";
          const initialScanOffset = request.query.scanCursor
            ? Number.parseInt(request.query.scanCursor, 10) || 0
            : 0;
          let scanOffset = initialScanOffset;
          const pageSize = 500;
          const maxScanRows = 20_000;
          const scanLimit = initialScanOffset + maxScanRows;
          let lastBatchHasMore = false;
          while (scanOffset < scanLimit) {
            const batch = await platform.logs.query(query, { limit: pageSize, offset: scanOffset });
            resultSource =
              "source" in batch && typeof batch.source === "string"
                ? batch.source
                : resultSource;
            for (const raw of batch.logs) {
              if (
                !isRecordAllowedInScope(raw, scope) ||
                !matchesRequestLogFilters(raw, levelSet, request.query)
              ) {
                continue;
              }
              if (searchLower && !raw.message.toLowerCase().includes(searchLower)) {
                continue;
              }
              collected.push(raw);
            }
            lastBatchHasMore = batch.hasMore;
            if (!batch.hasMore || batch.logs.length === 0) {
              break;
            }
            scanOffset += batch.logs.length;
          }
          if (lastBatchHasMore && scanOffset >= scanLimit) {
            incomplete = true;
            nextScanCursor = scanOffset;
          }
          total = collected.length;
          frontendLogs = collected.slice(offset, offset + limit).map(toFrontendLogRecord);
          hasMore = incomplete || offset + limit < total;
          summary = computeQuerySummary(collected, !incomplete);
        }

        // Do not leak global cross-tenant/cross-project persistence stats to scoped callers.
        const isScopedCaller = isScopedLogCaller(scope);
        const stats = isScopedCaller ? {} : await platform.logs.getStats();

        return {
          ok: true,
          data: {
            logs: frontendLogs,
            total,
            hasMore,
            incomplete,
            summary,
            ...(nextScanCursor !== undefined ? { nextScanCursor } : {}),
            filters: request.query,
            source: resultSource,
            stats: {
              buffer: stats.buffer
                ? {
                    size: stats.buffer.size,
                    maxSize: stats.buffer.maxSize,
                    oldest: stats.buffer.oldestTimestamp
                      ? new Date(stats.buffer.oldestTimestamp).toISOString()
                      : undefined,
                    newest: stats.buffer.newestTimestamp
                      ? new Date(stats.buffer.newestTimestamp).toISOString()
                      : undefined,
                  }
                : undefined,
              persistence: stats.persistence
                ? {
                    totalLogs: stats.persistence.totalLogs,
                    oldestTimestamp: stats.persistence.oldestTimestamp
                      ? new Date(
                          stats.persistence.oldestTimestamp,
                        ).toISOString()
                      : undefined,
                    newestTimestamp: stats.persistence.newestTimestamp
                      ? new Date(
                          stats.persistence.newestTimestamp,
                        ).toISOString()
                      : undefined,
                    sizeBytes: stats.persistence.sizeBytes,
                  }
                : undefined,
            },
          },
        };
      } catch (error: unknown) {
        return reply.code(503).send({
          ok: false,
          error: "Log query failed",
          message: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
  );

  /**
   * GET /api/v1/logs/:id
   * Get single log by ID with related logs
   */
  server.get<{
    Params: { id: string };
    Querystring: { includeRelated?: string };
  }>(
    "/api/v1/logs/:id",
    { config: { uxFixture: { validResult: 'error-envelope' } }, schema: { tags: ["Logs"], summary: "Get log entry by ID", params: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false }, querystring: { type: 'object', properties: { includeRelated: { enum: ['true', 'false'] } }, additionalProperties: false }, response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, data: { type: 'object', properties: { log: logRecordSchema, related: { type: 'array', items: logRecordSchema } }, required: ['log'], additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } }) } },
    async (request, reply) => {
      const logAccess = await requireRestLogPermission(request, reply, [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]);
      if (!logAccess || reply.sent) {
        return;
      }
      const scope = resolveLogAccessScope(request);
      try {
        const log = await platform.logs.getById(request.params.id);

        if (!log || !isRecordAllowedInScope(log, scope)) {
          return reply.code(404).send({
            ok: false,
            error: "Log not found",
            message: `Log with ID '${request.params.id}' does not exist`,
          });
        }

        const frontendLog = toFrontendLogRecord(log);

        // Optionally include related logs
        let relatedLogs: FrontendLogRecord[] = [];
        if (request.query.includeRelated === "true") {
          relatedLogs = await findRelatedLogs(log, scope);
        }

        return {
          ok: true,
          data: {
            log: frontendLog,
            related: relatedLogs.length > 0 ? relatedLogs : undefined,
          },
        };
      } catch (error: unknown) {
        return reply.code(500).send({
          ok: false,
          error: "Failed to fetch log",
          message: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
  );

  /**
   * GET /api/v1/logs/:id/related
   * Get logs related to a specific log (same trace/execution/request)
   */
  server.get<{ Params: { id: string } }>(
    "/api/v1/logs/:id/related",
    {
      config: { uxFixture: { validResult: 'error-envelope' } },
      schema: {
        tags: ["Logs"],
        summary: "Get logs related to a specific entry",
        params: { type: 'object', properties: { id: { type: 'string', minLength: 1 } }, required: ['id'], additionalProperties: false },
        querystring: { type: 'object', additionalProperties: false },
        response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, data: { type: 'object', properties: { total: { type: 'integer' }, logs: { type: 'array', items: logRecordSchema }, correlationKeys: { type: 'object' } }, required: ['total', 'logs', 'correlationKeys'], additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } }),
      },
    },
    async (request, reply) => {
      const logAccess = await requireRestLogPermission(request, reply, [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]);
      if (!logAccess || reply.sent) {
        return;
      }
      const scope = resolveLogAccessScope(request);
      try {
        const log = await platform.logs.getById(request.params.id);

        if (!log || !isRecordAllowedInScope(log, scope)) {
          return reply.code(404).send({
            ok: false,
            error: "Log not found",
            message: `Log with ID '${request.params.id}' does not exist`,
          });
        }

        const relatedLogs = await findRelatedLogs(log, scope);

        return {
          ok: true,
          data: {
            total: relatedLogs.length,
            logs: relatedLogs,
            correlationKeys: extractCorrelationKeys(log),
          },
        };
      } catch (error: unknown) {
        return reply.code(500).send({
          ok: false,
          error: "Failed to fetch related logs",
          message: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
  );

  /**
   * GET /api/v1/logs/stream
   * Server-Sent Events stream for real-time logs
   */
  server.get<{
    Querystring: {
      level?: string;
      plugin?: string;
      service?: string;
      nodeId?: string;
      origin?: 'platform' | 'plugin';
      actorId?: string;
      actorType?: string;
      event?: string;
      outcome?: string;
      targetId?: string;
      traceId?: string;
      requestId?: string;
      reasonCode?: string;
      runId?: string;
      executionId?: string;
      lastEventId?: string;
    };
  }>(
    "/api/v1/logs/stream",
    { config: { ux: 'raw' }, schema: { hide: true, querystring: { type: 'object', properties: { level: { type: 'string', minLength: 1 }, plugin: { type: 'string', minLength: 1 }, service: { type: 'string', minLength: 1 }, nodeId: { type: 'string', minLength: 1 }, traceId: { type: 'string', minLength: 1 }, requestId: { type: 'string', minLength: 1 }, reasonCode: { type: 'string', minLength: 1 }, runId: { type: 'string', minLength: 1 }, executionId: { type: 'string', minLength: 1 }, lastEventId: { type: 'string', pattern: '^[0-9]+$' } }, additionalProperties: false } } },
    async (request, reply) => {
      const logAccess = await requireRestLogPermission(request, reply, [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]);
      if (!logAccess || reply.sent) {
        return;
      }
      const scope = resolveLogAccessScope(request);
      // Check if streaming is supported
      const caps = platform.logs.getCapabilities();
      if (!caps.hasStreaming) {
        return reply.code(503).send({
          error: "Log streaming not enabled",
          message:
            "Logger adapter does not support streaming. Enable logRingBuffer in kb.config.json",
        });
      }

      // Explicit CORS headers for EventSource: never emit wildcard CORS, and
      // restrict localhost dev-origin credentialed reflection to local mode.
      const origin = request.headers.origin;
      const isAllowedDevOrigin =
        !isSecuredRestMode() &&
        (origin === "http://localhost:3000" || origin === "http://localhost:5173");
      const headers: Record<string, string> = isAllowedDevOrigin
        ? {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Credentials": "true",
            Vary: "Origin",
          }
        : { Vary: "Origin" };
      const stream = createSseStream(request, reply, {
        logger: request.kbLogger ?? platform.logger,
        serviceId: "rest",
        route: "/api/v1/logs/stream",
        // This stream carries logs, so event-level telemetry would feed it
        // back into itself. Lifecycle + close summary remain enabled.
        logEvents: false,
        headers,
      });

      const seenIds = new Set<string>();
      const levelValues = request.query.level
        ? request.query.level
            .split(',')
            .map((l) => l.trim().toLowerCase())
            .filter((l): l is LogLevel =>
              ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].includes(l),
            )
        : [];
      const streamLevelSet = levelValues.length > 0 ? new Set<LogLevel>(levelValues) : null;
      const streamFilter: LogQuery = {
        level: levelValues.length === 1 ? levelValues[0] : undefined,
        levels: levelValues.length > 1 ? levelValues : undefined,
        nodeId: request.query.nodeId,
        projectId: scope.projectId,
        tenantId: scope.secured ? scope.tenantId : undefined,
        traceId: request.query.traceId,
        requestId: request.query.requestId,
        reasonCode: request.query.reasonCode,
        runId: request.query.runId,
        executionId: request.query.executionId,
      };
      const emitScopedLog = (log: LogRecord): void => {
        if (
          seenIds.has(log.id) ||
          !isRecordAllowedInScope(log, scope) ||
          !matchesRequestLogFilters(log, streamLevelSet, request.query)
        ) {
          return;
        }
        seenIds.add(log.id);
        if (seenIds.size > 2000) {
          const oldest = seenIds.values().next().value;
          if (oldest) {
            seenIds.delete(oldest);
          }
        }
        const seq = typeof log.fields._commitSeq === "number" ? String(log.fields._commitSeq) : undefined;
        stream.send("log", toFrontendLogRecord(log), seq);
      };

      // Subscribe BEFORE cursor initialization / replay, register cleanup immediately,
      // and check closure after every awaited step so early disconnects never leak timers.
      let closed = false;
      let replaying = true;
      let tailTimer: ReturnType<typeof setInterval> | undefined;
      const bufferedLive: LogRecord[] = [];
      const handleStreamLog = (log: LogRecord): void => {
        if (closed) {
          return;
        }
        if (replaying) {
          bufferedLive.push(log);
          return;
        }
        emitScopedLog(log);
      };
      const unsubscribe = platform.logs.subscribe(handleStreamLog, streamFilter);
      const cleanup = (): void => {
        if (closed) {
          return;
        }
        closed = true;
        if (tailTimer) {
          clearInterval(tailTimer);
          tailTimer = undefined;
        }
        unsubscribe();
      };
      stream.onCleanup(cleanup);
      request.raw.on("close", cleanup);
      reply.raw.on("close", cleanup);
      reply.raw.on("error", cleanup);

      // Cross-process committed-log tailer (ONLY active while this SSE client is open!)
      const persistence = getLogPersistence();
      if (persistence?.queryAfterSeq) {
        const lastEventIdHeader = request.headers["last-event-id"] ?? request.query.lastEventId;
        const hasLastEventId =
          typeof lastEventIdHeader === "string" && /^\d+$/.test(lastEventIdHeader.trim());
        let cursor = hasLastEventId
          ? Number.parseInt(lastEventIdHeader.trim(), 10)
          : (await persistence.getLatestCommitSeq?.().catch(() => 0)) ?? 0;

        if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
          cleanup();
          return;
        }

        let polling = false;
        const pollCommitted = async (drainAll = false): Promise<void> => {
          if (closed || polling || reply.raw.writableEnded || reply.raw.destroyed) {
            return;
          }
          polling = true;
          try {
            const pageSize = 200;
            do {
              const committed = await persistence.queryAfterSeq!(cursor, streamFilter, pageSize);
              if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
                break;
              }
              for (const rec of committed) {
                const seq = rec.fields._commitSeq;
                if (typeof seq === "number" && seq > cursor) {
                  cursor = seq;
                }
                emitScopedLog(rec);
              }
              if (!drainAll || committed.length < pageSize || closed || reply.raw.writableEnded) {
                break;
              }
              await new Promise<void>((resolve) => { setImmediate(resolve); });
            } while (!closed && !reply.raw.writableEnded && !reply.raw.destroyed);
          } catch {
            // Keep SSE open across transient read hiccups without advancing cursor.
          } finally {
            polling = false;
          }
        };
        if (hasLastEventId) {
          await pollCommitted(true);
          if (closed || reply.raw.writableEnded || reply.raw.destroyed) {
            cleanup();
            return;
          }
        }
        tailTimer = setInterval(() => {
          void pollCommitted(true);
        }, 500);
        tailTimer.unref?.();
      }

      while (bufferedLive.length > 0 && !closed && !reply.raw.writableEnded && !reply.raw.destroyed) {
        const batch = bufferedLive.splice(0, bufferedLive.length);
        for (const rec of batch) {
          emitScopedLog(rec);
        }
      }
      replaying = false;

      await stream.closed;
    },
  );

  /**
   * GET /api/v1/logs/stats
   * Get combined log statistics from all backends
   */
  server.get(
    "/api/v1/logs/stats",
    { config: { uxFixture: { validResult: 'error-envelope' } }, schema: { tags: ["Logs"], summary: "Get log storage statistics", querystring: { type: 'object', additionalProperties: false }, response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, data: { type: 'object', properties: { capabilities: { type: 'object', properties: { hasBuffer: { type: 'boolean' }, hasPersistence: { type: 'boolean' }, hasSearch: { type: 'boolean' }, hasStreaming: { type: 'boolean' } }, required: ['hasBuffer', 'hasPersistence', 'hasSearch', 'hasStreaming'], additionalProperties: false }, buffer: { type: 'object', properties: { size: { type: 'integer' }, maxSize: { type: 'integer' }, oldest: { type: 'string', format: 'date-time' }, newest: { type: 'string', format: 'date-time' } }, required: ['size', 'maxSize'], additionalProperties: false }, persistence: { type: 'object', properties: { totalLogs: { type: 'integer' }, oldest: { type: 'string', format: 'date-time' }, newest: { type: 'string', format: 'date-time' }, sizeBytes: { type: 'integer' } }, required: ['totalLogs', 'sizeBytes'], additionalProperties: false } }, required: ['capabilities'], additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } }) } },
    async (request, reply) => {
      const logAccess = await requireRestLogPermission(request, reply, [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]);
      if (!logAccess || reply.sent) {
        return;
      }
      const scope = resolveLogAccessScope(request);
      const isScopedCaller = isScopedLogCaller(scope);
      try {
        const stats = isScopedCaller ? {} : await platform.logs.getStats();
        const caps = platform.logs.getCapabilities();

        return {
          ok: true,
          data: {
            capabilities: caps,
            buffer: stats.buffer
              ? {
                  size: stats.buffer.size,
                  maxSize: stats.buffer.maxSize,
                  oldest: stats.buffer.oldestTimestamp
                    ? new Date(stats.buffer.oldestTimestamp).toISOString()
                    : undefined,
                  newest: stats.buffer.newestTimestamp
                    ? new Date(stats.buffer.newestTimestamp).toISOString()
                    : undefined,
                }
              : undefined,
            persistence: stats.persistence
              ? {
                  totalLogs: stats.persistence.totalLogs,
                  oldest: stats.persistence.oldestTimestamp
                    ? new Date(stats.persistence.oldestTimestamp).toISOString()
                    : undefined,
                  newest: stats.persistence.newestTimestamp
                    ? new Date(stats.persistence.newestTimestamp).toISOString()
                    : undefined,
                  sizeBytes: stats.persistence.sizeBytes,
                }
              : undefined,
          },
        };
      } catch (error: unknown) {
        return reply.code(500).send({
          ok: false,
          error: "Failed to fetch stats",
          message: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
  );

  /**
   * POST /api/v1/logs/summarize
   * AI-powered log summarization (placeholder for future implementation)
   *
   * Expected request body:
   * {
   *   "timeRange": { "from": "ISO timestamp", "to": "ISO timestamp" },
   *   "filters": { "level": "error", "plugin": "rest", "traceId": "..." },
   *   "groupBy": "trace" | "execution" | "plugin",
   *   "question": "What happened in the last 5 minutes?" (optional)
   * }
   */
  server.post<{
    Body: {
      timeRange?: { from?: string; to?: string };
      filters?: {
        level?: string;
        plugin?: string;
        service?: string;
        nodeId?: string;
        runId?: string;
        traceId?: string;
        executionId?: string;
      };
      groupBy?: "trace" | "execution" | "plugin" | "node";
      question?: string;
      includeContext?: {
        errors?: boolean;
        warnings?: boolean;
        info?: boolean;
        metadata?: boolean;
        stackTraces?: boolean;
      };
    };
  }>(
    "/api/v1/logs/summarize",
    { config: { uxFixture: { validResult: 'error-envelope' } }, schema: { tags: ["Logs"], summary: "AI-powered log summarization", querystring: { type: 'object', additionalProperties: false }, body: { type: 'object', properties: { timeRange: { type: 'object', properties: { from: { type: 'string', format: 'date-time' }, to: { type: 'string', format: 'date-time' } }, additionalProperties: false }, filters: { type: 'object', properties: { level: { type: 'string' }, plugin: { type: 'string' }, service: { type: 'string' }, nodeId: { type: 'string' }, runId: { type: 'string' }, traceId: { type: 'string' }, executionId: { type: 'string' } }, additionalProperties: false }, groupBy: { enum: ['trace', 'execution', 'plugin', 'node'] }, question: { type: 'string' }, includeContext: { type: 'object', properties: { errors: { type: 'boolean' }, warnings: { type: 'boolean' }, info: { type: 'boolean' }, metadata: { type: 'boolean' }, stackTraces: { type: 'boolean' } }, additionalProperties: false } }, additionalProperties: false }, response: withUxErrorResponses({ 200: { type: 'object', properties: { ok: { const: true }, data: { type: 'object', properties: { summary: { type: 'object', properties: { question: { type: 'string' }, timeRange: { type: 'object', properties: { from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] } }, required: ['from', 'to'], additionalProperties: false }, total: { type: 'integer' }, stats: { type: 'object', properties: { total: { type: 'integer' }, byLevel: { type: 'object', additionalProperties: { type: 'integer' } }, byPlugin: { type: 'object', additionalProperties: { type: 'integer' } }, topErrors: { type: 'array', items: { type: 'object', properties: { message: { type: 'string' }, count: { type: 'integer' } }, required: ['message', 'count'], additionalProperties: false } }, timeRange: { type: 'object', properties: { from: { type: ['string', 'null'] }, to: { type: ['string', 'null'] } }, required: ['from', 'to'], additionalProperties: false } }, required: ['total', 'byLevel', 'byPlugin', 'topErrors', 'timeRange'], additionalProperties: false }, groups: { anyOf: [{ type: 'null' }, { type: 'object', additionalProperties: { type: 'array', items: logRecordSchema } }] } }, required: ['question', 'timeRange', 'total', 'stats'], additionalProperties: false }, aiSummary: { type: ['string', 'null'] }, message: { type: ['string', 'null'] } }, required: ['summary', 'aiSummary', 'message'], additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } }) } },
    async (request, reply) => {
      const logAccess = await requireRestLogPermission(request, reply, [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ]);
      if (!logAccess || reply.sent) {
        return;
      }
      const scope = resolveLogAccessScope(request);
      const { timeRange, filters, groupBy, question, includeContext } =
        request.body;

      try {
        const levelValues = filters?.level
          ? filters.level
              .split(",")
              .map((l) => l.trim().toLowerCase())
              .filter((l): l is LogLevel =>
                ["trace", "debug", "info", "warn", "error", "fatal"].includes(l),
              )
          : [];
        const levelSet = levelValues.length > 0 ? new Set<LogLevel>(levelValues) : null;
        // Build query from request + mandatory server scope
        const query: LogQuery = {
          level: levelValues.length === 1 ? levelValues[0] : undefined,
          levels: levelValues.length > 1 ? levelValues : undefined,
          nodeId: filters?.nodeId,
          projectId: scope.projectId,
          tenantId: scope.secured ? scope.tenantId : undefined,
          from: timeRange?.from
            ? new Date(timeRange.from).getTime()
            : undefined,
          to: timeRange?.to ? new Date(timeRange.to).getTime() : undefined,
          runId: filters?.runId,
          executionId: filters?.executionId,
          traceId: filters?.traceId,
        };

        // Paginate and filter by RBAC BEFORE applying the summary candidate limit.
        // Never forward `origin: 'platform'` security audit events to the LLM (`S-479.8`).
        const authorizedLogs = await scanAuthorizedLogs(query, scope, {
          maxAuthorized: 1000,
          pageSize: 1000,
          predicate: (raw) =>
            raw.fields?.origin !== "platform" &&
            matchesRequestLogFilters(raw, levelSet, {
              plugin: filters?.plugin,
              service: filters?.service,
              traceId: filters?.traceId,
            }),
        });
        const frontendLogs = authorizedLogs.map(toFrontendLogRecord);

        const filteredLogs = frontendLogs;
        // Calculate aggregated statistics
        const stats = {
          total: filteredLogs.length,
          byLevel: {} as Record<string, number>,
          byPlugin: {} as Record<string, number>,
          topErrors: [] as Array<{ message: string; count: number }>,
          timeRange: {
            from: filteredLogs.length > 0 ? filteredLogs[0]!.time : null,
            to:
              filteredLogs.length > 0
                ? filteredLogs[filteredLogs.length - 1]!.time
                : null,
          },
        };

        const errorMessages = new Map<string, number>();

        for (const log of filteredLogs) {
          // Count by level
          stats.byLevel[log.level] = (stats.byLevel[log.level] || 0) + 1;

          // Count by plugin
          if (log.plugin) {
            stats.byPlugin[log.plugin] = (stats.byPlugin[log.plugin] || 0) + 1;
          }

          // Track error & fatal messages (redact secrets one-way before grouping/returning)
          if ((log.level === "error" || log.level === "fatal") && log.msg) {
            const redactedMessage = redactSecretsOneWay(log.msg);
            errorMessages.set(redactedMessage, (errorMessages.get(redactedMessage) || 0) + 1);
          }
        }

        // Top 10 errors
        stats.topErrors = Array.from(errorMessages.entries())
          .map(([message, count]) => ({ message, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 10);

        // Group logs if requested
        let groups: Record<string, FrontendLogRecord[]> | null = null;
        if (groupBy) {
          // Map frontend groupBy values to actual log field names
          const fieldMap: Record<string, string> = {
            trace: "traceId",
            execution: "executionId",
            plugin: "plugin",
            node: "nodeId",
          };

          const redactLogForSummary = (log: FrontendLogRecord): FrontendLogRecord => {
            const redacted: FrontendLogRecord = {
              ...log,
              msg: redactSecretsOneWay(log.msg),
            };
            for (const key of ["err", "error"] as const) {
              const rawErr = redacted[key];
              if (typeof rawErr === "string") {
                redacted[key] = redactSecretsOneWay(rawErr);
              } else if (rawErr && typeof rawErr === "object" && !Array.isArray(rawErr)) {
                const errObj = rawErr as Record<string, unknown>;
                redacted[key] = {
                  ...errObj,
                  ...(typeof errObj.message === "string"
                    ? { message: redactSecretsOneWay(errObj.message) }
                    : {}),
                  ...(typeof errObj.stack === "string"
                    ? { stack: redactSecretsOneWay(errObj.stack) }
                    : {}),
                };
              }
            }
            return redacted;
          };

          const groupMap = new Map<string, FrontendLogRecord[]>();
          for (const log of filteredLogs) {
            const fieldName = fieldMap[groupBy] || groupBy;
            const key = String(log[fieldName] || "unknown");
            if (!groupMap.has(key)) {
              groupMap.set(key, []);
            }
            groupMap.get(key)!.push(redactLogForSummary(log));
          }
          groups = Object.fromEntries(groupMap.entries());
        }

        // AI Summarization
        let aiSummary: string | null = null;
        let message: string | null = null;

        if (platform.llm && question) {
          try {
            const context = includeContext || {
              errors: true,
              warnings: true,
              info: false,
              metadata: true,
              stackTraces: true,
            };

            const prompt = buildLogSummaryPrompt(
              question,
              filteredLogs,
              stats,
              context,
            );

            const response = await runGovernedLlmComplete({
              prompt,
              operation: "logs.summarize",
              headers: request.headers,
              options: {
                temperature: 0.7,
                maxTokens: 1000,
                systemPrompt:
                  "You are a technical log analysis assistant. Provide clear, actionable insights based on application logs.",
              },
            });

            aiSummary = redactSecretsOneWay(response.content.trim());
          } catch (error) {
            // Graceful degradation
            platform.logger.warn("LLM summarization failed, using fallback", {
              error: error instanceof Error ? error.message : String(error),
            });
            aiSummary = generateFallbackSummary(stats, filteredLogs);
            message =
              "AI summarization unavailable, showing statistical summary";
          }
        } else {
          // No LLM or no question - return fallback
          aiSummary = generateFallbackSummary(stats, filteredLogs);
          message = platform.llm
            ? "No question provided"
            : "LLM not configured";
        }

        // Return structured data with AI summary
        return {
          ok: true,
          data: {
            summary: {
              question: question ? redactSecretsOneWay(question) : "General log summary",
              timeRange: stats.timeRange,
              total: stats.total,
              stats,
              groups,
            },
            aiSummary,
            message,
          },
        };
      } catch (error: unknown) {
        return reply.code(500).send({
          ok: false,
          error: "Log summarization failed",
          message: error instanceof Error ? error.message : "Unknown error",
        });
      }
    },
  );
}
