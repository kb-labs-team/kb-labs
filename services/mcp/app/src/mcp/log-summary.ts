import { getRequestSensitiveValues, redactSensitiveText, type ILogReader } from '@kb-labs/core-platform';
import { invalidMcpToolArguments, mcpToolError, mcpToolSuccessValue, validateToolArguments } from './request-handler.js';

export const LOG_SUMMARY_TOOL = {
  name: 'kb-labs__logs_summary',
  description: 'Read project logs for a UTC interval. Returns warning and error counts, top warning and error sources and a timestamped example without message contents. If incomplete, query narrower intervals.',
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object' as const,
    properties: {
      source: { type: 'string', description: 'Optional exact service log source, e.g. kb-host.' },
      from: { type: 'string', description: 'Inclusive UTC timestamp, e.g. 2026-01-01T10:00:00Z' },
      to: { type: 'string', description: 'Inclusive UTC timestamp, e.g. 2026-01-01T10:30:00Z' },
    },
    required: ['from', 'to'],
    additionalProperties: false,
  },
};

function utc(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) {
    return NaN;
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value.replace(/(\d{2}:\d{2}:\d{2})Z$/, '$1.000Z')
    ? timestamp : NaN;
}

/** Never expose adapter totals, unscoped records, arbitrary log fields or message bodies. */
export async function projectLogSummary(
  args: Record<string, unknown>, reader: ILogReader, projectId: string, tenantId: string, allowUntaggedLocalTenant: boolean,
) {
  const invalid = validateToolArguments(LOG_SUMMARY_TOOL.inputSchema, args);
  if (invalid) {return invalidMcpToolArguments(invalid);}
  const from = utc(args.from);
  const to = utc(args.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to < from) {
    return invalidMcpToolArguments({ path: 'from/to', expected: 'ordered ISO 8601 UTC timestamps ending in Z' });
  }

  if (args.source !== undefined && (typeof args.source !== 'string' || !args.source.trim() || args.source.length > 100)) {
    return invalidMcpToolArguments({ path: 'source', expected: 'a nonempty log source up to 100 characters' });
  }
  const counts = { warn: 0, error: 0, fatal: 0 };
  const sources = new Map<string, number>();
  const errors = new Map<string, number>();
  let example: { at: string; source: string; level: string } | undefined;
  // One bounded snapshot avoids double counting across a moving buffer and
  // stays below the hybrid reader's persistence window.
  const result = await reader.query({ from, to, level: 'warn',
    ...(typeof args.source === 'string' ? { source: args.source } : {}),
  }, { limit: 1000 }).catch(() => undefined);
  if (!result) {return mcpToolError({ code: 'KB_RUNTIME_LOGS_UNAVAILABLE' });}
  const complete = !result.hasMore && result.total === result.logs.length;
  for (const log of result.logs) {
    if (log.fields.projectId !== projectId || (log.fields.tenantId !== tenantId &&
      !(allowUntaggedLocalTenant && log.fields.tenantId === undefined))) {continue;}
    if (args.source !== undefined && log.source !== args.source) { continue; }
    if (log.timestamp < from || log.timestamp > to) {continue;}
    const level = log.level;
    if (level !== 'warn' && level !== 'error' && level !== 'fatal') {continue;}
    const source = redactSensitiveText(log.source || 'unknown', getRequestSensitiveValues()).slice(0, 100);
    counts[level]++;
    if (level === 'warn') {sources.set(source, (sources.get(source) ?? 0) + 1);}
    else {errors.set(source, (errors.get(source) ?? 0) + 1);}
    example ??= { at: new Date(log.timestamp).toISOString(), source, level };
  }
  const top = (map: Map<string, number>) => Array.from(map, ([source, count]) => ({ source, count }))
    .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source)).slice(0, 10);
  return mcpToolSuccessValue({
    from: args.from, to: args.to, counts, warningSources: top(sources), errorSources: top(errors), example, complete,
    ...(!complete ? { hint: 'Partial counts. Query shorter non-overlapping UTC intervals or filter by exact source.' } : {}),
    scope: 'Stored records tagged with this project only. Untagged platform logs are excluded.',
  });
}
