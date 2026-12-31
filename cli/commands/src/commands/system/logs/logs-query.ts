/**
 * logs query — Query logs with filters and pagination
 */

import {
  defineSystemCommand,
  throwSystemCommandError,
  type CommandResult,
} from "@kb-labs/shared-command-kit";
import { generateExamples } from "../../../utils/generate-examples";
import { platform } from "@kb-labs/core-runtime";
import type { LogQuery, LogRecord, LogLevel } from "@kb-labs/core-platform";
import { gatewayApiFetch, readGatewaySuccessData } from "@kb-labs/sdk/gateway";
import { parseRelativeTime, formatLogLine, formatLogJson } from "./logs-utils";

type LogQueryResult = CommandResult & {
  data: { logs: ReturnType<typeof formatLogJson>[]; total: number; hasMore: boolean; source?: string };
  _raw?: LogRecord[];
};

type Flags = {
  level: { type: "string"; description?: string };
  source: { type: "string"; description?: string };
  "application-id": { type: "string"; description?: string };
  "service-id": { type: "string"; description?: string };
  "plugin-id": { type: "string"; description?: string };
  "node-id": { type: "string"; description?: string };
  "project-id": { type: "string"; description?: string };
  component: { type: "string"; description?: string };
  operation: { type: "string"; description?: string };
  "correlation-id": { type: "string"; description?: string };
  "request-id": { type: "string"; description?: string };
  "trace-id": { type: "string"; description?: string };
  "execution-id": { type: "string"; description?: string };
  "run-id": { type: "string"; description?: string };
  "actor-id": { type: "string"; description?: string };
  event: { type: "string"; description?: string };
  outcome: { type: "string"; description?: string };
  "target-id": { type: "string"; description?: string };
  origin: { type: "string"; description?: string };
  "gateway-url": { type: "string"; description?: string };
  from: { type: "string"; description?: string };
  to: { type: "string"; description?: string };
  limit: { type: "number"; description?: string };
  offset: { type: "number"; description?: string };
  json: { type: "boolean"; description?: string };
};

export const logsQuery = defineSystemCommand<Flags, LogQueryResult>({
  name: "query",
  scope: 'platform',
  jsonTest: { safeArgs: [] },
  description:
    "Query logs by level, platform context, correlation, and time range",
  category: "logs",
  examples: generateExamples("logs query", "kb", [
    { flags: { level: "error", limit: 10 }, description: "Last 10 errors" },
    { flags: { from: '"1h"', json: true }, description: "Last hour in JSON" },
    {
      flags: { source: "rest", level: "warn" },
      description: "Warnings from REST API",
    },
  ]),
  flags: {
    level: {
      type: "string",
      description: "Filter by level (trace/debug/info/warn/error/fatal)",
    },
    source: {
      type: "string",
      description: "Filter by source (rest, workflow, cli, etc.)",
    },
    "application-id": {
      type: "string",
      description: "Filter by application ID",
    },
    "service-id": { type: "string", description: "Filter by service ID" },
    "plugin-id": { type: "string", description: "Filter by plugin ID" },
    "node-id": { type: "string", description: "Filter by execution node ID (hostId)" },
    "project-id": { type: "string", description: "Filter by project ID" },
    component: { type: "string", description: "Filter by component" },
    operation: { type: "string", description: "Filter by operation" },
    "correlation-id": { type: "string", description: "Filter by error correlation ID" },
    "request-id": { type: "string", description: "Filter by request ID" },
    "trace-id": { type: "string", description: "Filter by trace ID" },
    "execution-id": { type: "string", description: "Filter by execution ID" },
    "run-id": { type: "string", description: "Filter by workflow run ID" },
    "actor-id": { type: "string", description: "Filter by actor ID" },
    event: { type: "string", description: "Filter by event name or prefix (e.g. rbac.*, auth.login)" },
    outcome: { type: "string", description: "Filter by outcome (success, denied, failure, cancelled)" },
    "target-id": { type: "string", description: "Filter by target resource ID" },
    origin: { type: "string", description: "Filter by log origin (platform or plugin)" },
    "gateway-url": { type: "string", description: "Query remote Gateway /api/v1/admin/logs in secured mode" },
    from: {
      type: "string",
      description: "Start time (relative: 1h, 30m, 2d or ISO date)",
    },
    to: { type: "string", description: "End time (relative or ISO date)" },
    limit: { type: "number", description: "Max records (default: 50)" },
    offset: { type: "number", description: "Skip N records for pagination" },
    json: { type: "boolean", description: "Output in JSON format" },
  },
  async handler(_ctx, _argv, flags) {
    if (flags["gateway-url"]) {
      const params = new URLSearchParams();
      if (flags.level) { params.set("level", flags.level); }
      if (flags.source) { params.set("service", flags.source); }
      if (flags["plugin-id"]) { params.set("plugin", flags["plugin-id"]); }
      if (flags["request-id"]) { params.set("requestId", flags["request-id"]); }
      if (flags["trace-id"]) { params.set("traceId", flags["trace-id"]); }
      if (flags["actor-id"]) { params.set("actorId", flags["actor-id"]); }
      if (flags.event) { params.set("event", flags.event); }
      if (flags.outcome) { params.set("outcome", flags.outcome); }
      if (flags["target-id"]) { params.set("targetId", flags["target-id"]); }
      if (flags.origin) { params.set("origin", flags.origin); }
      if (flags["project-id"]) { params.set("projectId", flags["project-id"]); }
      if (flags.from) { params.set("from", String(parseRelativeTime(flags.from))); }
      if (flags.to) { params.set("to", String(parseRelativeTime(flags.to))); }
      params.set("limit", String(flags.limit ?? 50));

      const base = flags["gateway-url"].replace(/\/+$/, "");
      const url = `${base}/api/v1/admin/logs?${params.toString()}`;
      const res = await gatewayApiFetch(url, { method: "GET" }, { gatewayUrl: base });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throwSystemCommandError(
          `Gateway logs query failed (HTTP ${res.status})${text ? `: ${text}` : ""}`,
          "Verify your Gateway authentication (`kb auth status`) and `audit:read` / `logs:read` permission, then retry.",
        );
      }
      const data = await readGatewaySuccessData<{
        logs?: Array<Record<string, unknown>>;
        hasMore?: boolean;
      }>(res, { operation: "logs.query", gatewayUrl: base });
      const rows = data.logs ?? [];
      const raw: LogRecord[] = rows.map((row) => ({
        id:
          typeof row.id === "string"
            ? row.id
            : typeof row.eventId === "string"
              ? row.eventId
              : String(row.timestamp ?? ""),
        timestamp:
          typeof row.timestamp === "number"
            ? row.timestamp
            : typeof row.time === "string"
              ? Date.parse(row.time)
              : Date.now(),
        level: (typeof row.level === "string" ? row.level : "info") as LogLevel,
        message: typeof row.msg === "string" ? row.msg : typeof row.event === "string" ? row.event : "",
        source: typeof row.source === "string" ? row.source : "gateway",
        fields: {
          ...(row.fields && typeof row.fields === "object" ? (row.fields as Record<string, unknown>) : {}),
          ...(row.actorId !== undefined ? { actorId: row.actorId } : {}),
          ...(row.actorType !== undefined ? { actorType: row.actorType } : {}),
          ...(row.actorLabel !== undefined ? { actorLabel: row.actorLabel } : {}),
          ...(row.origin !== undefined ? { origin: row.origin } : {}),
          ...(row.event !== undefined ? { event: row.event } : {}),
          ...(row.outcome !== undefined ? { outcome: row.outcome } : {}),
          ...(row.targetId !== undefined ? { targetId: row.targetId } : {}),
          ...(row.targetLabel !== undefined ? { targetLabel: row.targetLabel } : {}),
          ...(row.errorCode !== undefined ? { errorCode: row.errorCode } : {}),
        },
      }));
      return {
        data: {
          logs: raw.map(formatLogJson),
          total: raw.length,
          hasMore: Boolean(data.hasMore),
          source: "gateway",
        },
        _raw: raw,
      };
    }

    const reader = platform.logs;
    if (!reader) {
      throwSystemCommandError("Log reader not available. Ensure platform is initialized.", "Run `kb logs query --help` to review valid inputs and recovery steps, then retry.");
    }

    const query: LogQuery = {};
    if (flags.level) {
      query.level = flags.level as LogLevel;
    }
    if (flags.source) {
      query.source = flags.source;
    }
    if (flags["application-id"]) {
      query.applicationId = flags["application-id"];
    }
    if (flags["service-id"]) {
      query.serviceId = flags["service-id"];
    }
    if (flags["plugin-id"]) {
      query.pluginId = flags["plugin-id"];
    }
    if (flags["node-id"]) {
      query.nodeId = flags["node-id"];
    }
    if (flags["project-id"]) {
      query.projectId = flags["project-id"];
    }
    if (flags.component) {
      query.component = flags.component;
    }
    if (flags.operation) {
      query.operation = flags.operation;
    }
    if (flags["correlation-id"]) {
      query.correlationId = flags["correlation-id"];
    }
    if (flags["request-id"]) {
      query.requestId = flags["request-id"];
    }
    if (flags["trace-id"]) {
      query.traceId = flags["trace-id"];
    }
    if (flags["execution-id"]) {
      query.executionId = flags["execution-id"];
    }
    if (flags["run-id"]) {
      query.runId = flags["run-id"];
    }
    if (flags["actor-id"]) {
      query.actorId = flags["actor-id"];
    }
    if (flags.event) {
      query.event = flags.event;
    }
    if (flags.outcome) {
      query.outcome = flags.outcome;
    }
    if (flags["target-id"]) {
      query.targetId = flags["target-id"];
    }
    if (flags.origin === "platform" || flags.origin === "plugin") {
      query.origin = flags.origin;
    }
    if (flags["project-id"]) {
      query.projectId = flags["project-id"];
    }
    if (flags.from) {
      query.from = parseRelativeTime(flags.from);
    }
    if (flags.to) {
      query.to = parseRelativeTime(flags.to);
    }

    const result = await reader.query(query, {
      limit: flags.limit ?? 50,
      offset: flags.offset ?? 0,
      sortOrder: "desc",
    });

    return {

      data: {
        logs: result.logs.map(formatLogJson),
        total: result.total,
        hasMore: result.hasMore,
        source: result.source,
      },
      _raw: result.logs,
    };
  },
  formatter(result, ctx, flags) {
    const raw = result._raw;
    if (!raw || raw.length === 0) {
      ctx.ui.write("No logs found matching criteria.\n");
      return;
    }

    for (const record of raw) {
      ctx.ui.write(formatLogLine(record) + "\n");
    }

    ctx.ui.write(
      `\n--- ${raw.length} of ${result.data.total} logs (source: ${result.data.source}) ---\n`,
    );
  },
});
