import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DailyStats, IAnalytics, StatsQuery, EventsQuery, EventsResponse, EventsStats } from './adapters/analytics.js';

const secret = randomBytes(32);
export interface AnalyticsReadIdentity {
  pluginId: string; types: string[]; projectStats?: boolean; projectEvents?: boolean; payload?: boolean;
}
export interface IAnalyticsReadHost {
  getDailyStats(scope: string, query: StatsQuery): Promise<DailyStats[]>;
  getEvents(scope: string, query: EventsQuery): Promise<EventsResponse>;
  getStats(scope: string): Promise<EventsStats>;
  getEventTypeStats(scope: string, query: { from: string; to: string }): Promise<DailyStats[]>;
}
class AnalyticsReadError extends Error {
  constructor(readonly code: 'UNAUTHENTICATED' | 'FORBIDDEN' | 'INVALID_INPUT' | 'UNAVAILABLE' | 'KB_ANALYTICS_STATS_UNSUPPORTED', message: string, readonly hint: string) {
    super(message);
  }
}
function sign(payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}
/** Issued by the execution host after resolving manifest permissions. */
export function issueAnalyticsReadScope(identity: AnalyticsReadIdentity): string {
  const payload = Buffer.from(JSON.stringify(identity)).toString('base64url');
  return payload + '.' + sign(payload);
}
function verify(scope: string): AnalyticsReadIdentity {
  const [payload, signature, extra] = typeof scope === 'string' ? scope.split('.') : [];
  const invalid = () => new AnalyticsReadError('UNAUTHENTICATED', 'Invalid analytics scope.', 'Use the execution host scope.');
  if (!payload || !signature || extra !== undefined) { throw invalid(); }
  const expected = Buffer.from(sign(payload));
  const supplied = Buffer.from(signature);
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) { throw invalid(); }
  const identity = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as AnalyticsReadIdentity;
  if (!identity.pluginId || !Array.isArray(identity.types)) { throw invalid(); }
  return identity;
}
export function validateAnalyticsReadQuery(query: StatsQuery | undefined, types: string[]): StatsQuery {
  const invalid = () => new AnalyticsReadError('INVALID_INPUT', 'Invalid analytics aggregate query.', 'Request daily model aggregates within 62 days.');
  if (!query || typeof query !== 'object' || Array.isArray(query) ||
      Object.keys(query).some(key => !['type', 'from', 'to', 'groupBy', 'breakdownBy', 'metrics', 'payloadRunId'].includes(key))) { throw invalid(); }
  const requested = typeof query.type === 'string' ? [query.type] : query.type;
  const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
  const from = typeof query.from === 'string' && utc.test(query.from) ? Date.parse(query.from) : NaN;
  const to = typeof query.to === 'string' && utc.test(query.to) ? Date.parse(query.to) : NaN;
  if (!Array.isArray(requested) || !requested.length || requested.some(type => typeof type !== 'string' || !type) ||
      !Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 62 * 86400000 ||
      query.groupBy !== 'day' ||
      (query.breakdownBy !== 'payload.model' && query.breakdownBy !== 'payload.usageCategory') ||
      (query.payloadRunId !== undefined && (typeof query.payloadRunId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(query.payloadRunId))) ||
      (query.breakdownBy === 'payload.usageCategory' && !query.payloadRunId) ||
      !Array.isArray(query.metrics) ||
      query.metrics.length !== (query.breakdownBy === 'payload.usageCategory' ? 4 : 3) ||
      !['pricedCostUsd', 'pricedCount', 'totalTokens'].every(metric => query.metrics?.includes(metric)) ||
      (query.breakdownBy === 'payload.usageCategory' && !query.metrics.includes('usageCount'))) { throw invalid(); }
  if (requested.some(type => !types.includes(type))) {
    throw new AnalyticsReadError('FORBIDDEN', 'Analytics event type is outside the declared grant.', 'Declare the event type in analyticsRead.');
  }
  // Pass only the validated fields to the adapter, including fresh arrays.
  return {
    type: typeof query.type === 'string' ? query.type : [...requested],
    from: query.from,
    to: query.to,
    groupBy: 'day',
    breakdownBy: query.breakdownBy,
    ...(query.payloadRunId ? { payloadRunId: query.payloadRunId } : {}),
    metrics: [...query.metrics],
  };
}
function forbidden(): AnalyticsReadError {
  return new AnalyticsReadError('FORBIDDEN', 'Analytics read is outside the declared grant.', 'Declare the required analytics read permission.');
}
function invalidQuery(): AnalyticsReadError {
  return new AnalyticsReadError('INVALID_INPUT', 'Invalid analytics query.', 'Use a bounded analytics query.');
}
function unavailable(): AnalyticsReadError {
  return new AnalyticsReadError('KB_ANALYTICS_STATS_UNSUPPORTED', 'Analytics reads are unavailable.', 'Configure an analytics adapter supporting this operation.');
}
/** Host-owned aggregate endpoint, backed by the current project's analytics adapter. */
export class AnalyticsReadHost implements IAnalyticsReadHost {
  constructor(private readonly analytics: IAnalytics) {}
  async getEvents(scope: string, query: EventsQuery): Promise<EventsResponse> {
    const identity = verify(scope);
    if (!identity.projectEvents) { throw forbidden(); }
    if (!query || typeof query !== 'object' || Array.isArray(query) ||
        Object.keys(query).some(key => !['type', 'source', 'actor', 'from', 'to', 'limit', 'offset'].includes(key)) ||
        (query.limit !== undefined && (!Number.isInteger(query.limit) || query.limit < 1 || query.limit > 100)) ||
        (query.offset !== undefined && (!Number.isInteger(query.offset) || query.offset < 0))) { throw invalidQuery(); }
    if (query.type !== undefined && !(typeof query.type === 'string' ||
      (Array.isArray(query.type) && query.type.length > 0 && query.type.every(type => typeof type === 'string')))) { throw invalidQuery(); }
    if (!this.analytics.getEvents) { throw unavailable(); }
    const result = await this.analytics.getEvents({ ...query, limit: query.limit ?? 100 });
    if (identity.payload) { return result; }
    return { ...result, events: result.events.map(({ payload: _payload, ...event }) => event) };
  }

  async getStats(scope: string): Promise<EventsStats> {
    const identity = verify(scope);
    if (!identity.projectStats) { throw forbidden(); }
    if (!this.analytics.getStats) { throw unavailable(); }
    return this.analytics.getStats();
  }

  async getEventTypeStats(scope: string, query: { from: string; to: string }): Promise<DailyStats[]> {
    const identity = verify(scope);
    if (!identity.projectStats) { throw forbidden(); }
    const utc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
    const from = typeof query?.from === 'string' && utc.test(query.from) ? Date.parse(query.from) : NaN;
    const to = typeof query?.to === 'string' && utc.test(query.to) ? Date.parse(query.to) : NaN;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to < from || to - from > 62 * 86400000 ||
        Object.keys(query).some(key => key !== 'from' && key !== 'to')) { throw invalidQuery(); }
    if (!this.analytics.getDailyStats) { throw unavailable(); }
    return this.analytics.getDailyStats({ from: query.from, to: query.to,
      groupBy: 'day', breakdownBy: 'type', metrics: [] });
  }

  async getDailyStats(scope: string, query: StatsQuery): Promise<DailyStats[]> {
    const identity = verify(scope);
    const validated = validateAnalyticsReadQuery(query, identity.types);
    if (!this.analytics.getDailyStats) {
      throw new AnalyticsReadError('UNAVAILABLE', 'Analytics aggregates are unavailable.', 'Configure an analytics adapter with daily stats support.');
    }
    return this.analytics.getDailyStats(validated);
  }
}

/** Bind plugin calls to a host-issued capability without exposing the host endpoint. */
const boundAnalytics = new WeakSet<object>();
export function isBoundPluginAnalytics(value: object): boolean { return boundAnalytics.has(value); }
export function bindPluginAnalytics(analytics: IAnalytics, host: IAnalyticsReadHost, scope: string) {
  const bound = {
    track: (event: string, properties?: Record<string, unknown>) => analytics.track(event, properties),
    identify: (userId: string, traits?: Record<string, unknown>) => analytics.identify(userId, traits),
    flush: () => analytics.flush(),
    getDailyStats: (query: StatsQuery) => host.getDailyStats(scope, query),
    getEvents: (query: EventsQuery) => host.getEvents(scope, query),
    getStats: () => host.getStats(scope),
    getEventTypeStats: (query: { from: string; to: string }) => host.getEventTypeStats(scope, query),
  };
  boundAnalytics.add(bound);
  return bound;
}
