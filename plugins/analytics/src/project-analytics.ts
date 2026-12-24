import { createErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { runLlmReport } from './report.js';

type Context = Pick<PluginContextV3, 'platform'>;
type Query = {
  type?: string;
  source?: string;
  actor?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
  detailId?: string;
};

function invalid(field: string): never {
  const error = createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
    message: `Invalid analytics event field: ${field}.`,
    hint: 'Use ISO timestamps, a limit from 1 to 100 and a nonnegative offset.',
  });
  throw Object.assign(new Error(error.message), error);
}

function unsupported(): never {
  const error = createErrorEnvelope('KB_ANALYTICS_STATS_UNSUPPORTED');
  throw Object.assign(new Error(error.message), error);
}

export function parseEventsQuery(value: unknown): Query {
  if (value === undefined) { return {}; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return invalid('query'); }
  const input = value as Record<string, unknown>;
  const query: Query = {};
  for (const field of ['type', 'source', 'actor', 'from', 'to', 'detailId'] as const) {
    if (input[field] === undefined || input[field] === '') { continue; }
    const item = input[field];
    if (typeof item !== 'string' || item.length > 512) { return invalid(field); }
    if ((field === 'from' || field === 'to') && !Number.isFinite(Date.parse(item))) { return invalid(field); }
    query[field] = item;
  }
  for (const field of ['limit', 'offset'] as const) {
    if (input[field] === undefined) { continue; }
    const item = input[field];
    const number = typeof item === 'string' && /^\d+$/.test(item) ? Number(item) : item;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) ||
        (field === 'limit' ? number < 1 || number > 100 : number < 0)) { return invalid(field); }
    query[field] = number;
  }
  if (query.from && query.to && Date.parse(query.from) > Date.parse(query.to)) { return invalid('date range'); }
  return query;
}

export async function getProjectEvents(ctx: Context, input: unknown) {
  const { detailId, limit = 100, offset = 0, ...filters } = parseEventsQuery(input);
  const analytics = ctx.platform.analytics;
  if (!analytics?.getEvents) { return unsupported(); }
  const result = await analytics.getEvents({ ...filters, limit, offset });
  if (detailId) {
    const event = result.events.find(item => item.id === detailId);
    return { events: event ? [event] : [], total: event ? 1 : 0, hasMore: false };
  }
  return {
    ...result,
    events: result.events.map(event => {
      const { payload: _payload, ...summary } = event;
      return summary;
    }),
  };
}

export async function getProjectOverview(ctx: Context, input?: unknown) {
  const analytics = ctx.platform.analytics;
  if (!analytics?.getStats || !analytics.getEventTypeStats) { return unsupported(); }
  const rawDays = input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>).days
    : undefined;
  const parsedDays = typeof rawDays === 'string' && /^\d+$/.test(rawDays) ? Number(rawDays) : rawDays;
  const days = parsedDays === 14 || parsedDays === 30 ? parsedDays : 7;
  const day = 86400000;
  const end = Math.floor(Date.now() / day) * day + day;
  const start = end - days * day;
  const [stats, llm, embeddings, types] = await Promise.all([
    analytics.getStats(),
    runLlmReport(ctx, { days }),
    runLlmReport(ctx, { days, resource: 'embeddings' }),
    analytics.getEventTypeStats({ from: new Date(start - days * day).toISOString(), to: new Date(end - 1).toISOString() }),
  ]);
  const current = new Map<string, number>();
  const previous = new Map<string, number>();
  for (const row of types) {
    const time = Date.parse(row.date);
    if (!row.breakdown || !Number.isFinite(time) || time < start - days * day || time >= end) { continue; }
    const target = time >= start ? current : previous;
    target.set(row.breakdown, (target.get(row.breakdown) ?? 0) + row.count);
  }
  const eventTrends = {
    current: [...current].map(([type, count]) => ({ type, count, isNew: !previous.has(type) })),
    previous: [...previous].map(([type, count]) => ({ type, count })),
  };
  return { days, stats, llm: llm.current, embeddings: embeddings.current, eventTrends };
}
