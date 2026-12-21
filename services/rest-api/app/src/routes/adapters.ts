import { withUxErrorResponses } from './route-schema.js';
/**
 * @module @kb-labs/rest-api-app/routes/adapters
 * Platform adapter analytics endpoints
 */

import type { FastifyInstance } from 'fastify';
import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { normalizeBasePath, resolvePaths } from './path-helpers';
import { platform } from '@kb-labs/core-runtime';
import { createErrorEnvelope, createProductErrorEnvelope, type IAnalytics } from '@kb-labs/core-platform';
import type { AnalyticsEvent } from '@kb-labs/core-platform/adapters';
import { requireRestOperatorWhenSecured } from './operator-authorization.js';

/**
 * LLM usage statistics response
 */
interface LLMUsageStats {
  totalRequests: number;
  totalTokens: number;
  totalCost: number;
  costPer1KTokens: number; // Enhanced: Cost efficiency metric
  // Cache savings
  totalCacheReadTokens: number;
  totalBillableTokens: number;
  totalCacheSavingsUsd: number;
  byModel: Record<
    string,
    {
      requests: number;
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      cost: number;
      costPer1KTokens: number; // Enhanced: Cost per 1K tokens for this model
      tokensPerRequest: number; // Enhanced: Average tokens per request
      errorRate: number; // Enhanced: Error rate percentage (0-100)
      avgDurationMs: number;
      // Enhanced: Latency percentiles
      p50DurationMs: number;
      p95DurationMs: number;
      p99DurationMs: number;
      // Cache savings per model
      cacheReadTokens: number;
      billableTokens: number;
      cacheSavingsUsd: number;
    }
  >;
  errors: number;
  // Enhanced: Error breakdown by type
  errorBreakdown: {
    timeout: number;
    rateLimit: number;
    invalidRequest: number;
    serverError: number;
    other: number;
  };
  timeRange: {
    from: string;
    to: string;
  };
}

const adapterQuerySchema = {
  type: 'object', properties: {
    from: { type: 'string' }, to: { type: 'string' },
    groupBy: { enum: ['hour', 'day', 'week', 'month'] }, breakdownBy: { type: 'string', minLength: 1 },
    metrics: { type: 'string', minLength: 1 }, models: { type: 'string', minLength: 1 },
  }, additionalProperties: false,
} as const;
const dailyStatSchema = { type: 'object', properties: { date: { type: 'string' }, count: { type: 'number' }, metrics: { type: 'object', additionalProperties: { type: 'number' } }, breakdown: { type: 'string' } }, required: ['date', 'count'], additionalProperties: false } as const;
const modelUsageSchema = { type: 'object', properties: {
  requests: { type: 'number' }, promptTokens: { type: 'number' }, completionTokens: { type: 'number' }, totalTokens: { type: 'number' }, cost: { type: 'number' }, costPer1KTokens: { type: 'number' }, tokensPerRequest: { type: 'number' }, errorRate: { type: 'number' }, avgDurationMs: { type: 'number' }, p50DurationMs: { type: 'number' }, p95DurationMs: { type: 'number' }, p99DurationMs: { type: 'number' }, cacheReadTokens: { type: 'number' }, billableTokens: { type: 'number' }, cacheSavingsUsd: { type: 'number' },
}, additionalProperties: false } as const;
const usageDataSchema = { type: 'object', properties: {
  totalRequests: { type: 'number' }, totalTokens: { type: 'number' }, totalCost: { type: 'number' }, costPer1KTokens: { type: 'number' }, totalCacheReadTokens: { type: 'number' }, totalBillableTokens: { type: 'number' }, totalCacheSavingsUsd: { type: 'number' }, byModel: { type: 'object', additionalProperties: modelUsageSchema }, errors: { type: 'number' }, errorBreakdown: { type: 'object', properties: { timeout: { type: 'number' }, rateLimit: { type: 'number' }, invalidRequest: { type: 'number' }, serverError: { type: 'number' }, other: { type: 'number' } }, additionalProperties: false },
  totalEmbeddings: { type: 'number' }, totalTokensProcessed: { type: 'number' }, totalTextLength: { type: 'number' }, costPer1KChars: { type: 'number' }, avgDurationMs: { type: 'number' }, p50DurationMs: { type: 'number' }, p95DurationMs: { type: 'number' }, p99DurationMs: { type: 'number' }, batchRequests: { type: 'number' }, singleRequests: { type: 'number' }, avgBatchSize: { type: 'number' },
  timeRange: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'], additionalProperties: false },
}, additionalProperties: false } as const;
const adapterSuccessResponse = { type: 'object', properties: { ok: { const: true }, data: { anyOf: [{ type: 'array', items: dailyStatSchema }, usageDataSchema] }, meta: { type: 'object', properties: { source: { const: 'analytics-adapter' }, totalEvents: { type: 'integer' } }, additionalProperties: false } }, required: ['ok', 'data'], additionalProperties: false } as const;

/** Analytics event extended with legacy `properties` field */
type AnyAnalyticsEvent = AnalyticsEvent & { properties?: Record<string, unknown> };

/**
 * Helper to get event data, supporting both kb.v1 (payload) and legacy (properties) formats
 */
function getEventData(event: AnyAnalyticsEvent): Record<string, unknown> {
  // kb.v1 format uses 'payload'
  if (event.schema === 'kb.v1' && event.payload) {
    return event.payload as Record<string, unknown>;
  }
  // Legacy format uses 'properties'
  return event.properties ?? {};
}

/**
 * Extract date range from query parameters
 */
function extractDateRange(query: unknown): { from?: string; to?: string } {
  // Handle null/undefined query
  if (!query || typeof query !== 'object') {
    return { from: undefined, to: undefined };
  }
  const q = query as Record<string, unknown>;

  const from = q.from as string | undefined;
  const to = q.to as string | undefined;

  // Validate ISO 8601 format
  if (from && !isValidISODate(from)) {
    throw new Error('Invalid "from" date format. Expected ISO 8601 datetime (e.g., 2026-01-01T00:00:00Z)');
  }
  if (to && !isValidISODate(to)) {
    throw new Error('Invalid "to" date format. Expected ISO 8601 datetime (e.g., 2026-01-31T23:59:59Z)');
  }

  return { from, to };
}

/**
 * Extract model filter from query parameters
 * Supports both single model (?models=gpt-4) and multiple (?models=gpt-4,claude-sonnet)
 */
function extractModelFilter(query: unknown): string[] | undefined {
  if (!query || typeof query !== 'object') {
    return undefined;
  }
  const q = query as Record<string, unknown>;
  if (!q.models) {
    return undefined;
  }

  const modelsParam = q.models as string;

  // Split by comma and trim whitespace
  const models = modelsParam
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m.length > 0);

  return models.length > 0 ? models : undefined;
}

/**
 * Extract StatsQuery fields (groupBy, breakdownBy, metrics) from query parameters.
 * These are optional — adapters silently ignore fields they don't support.
 */
function extractStatsOptions(query: unknown): {
  groupBy?: 'hour' | 'day' | 'week' | 'month';
  breakdownBy?: string;
  metrics?: string[];
} {
  if (!query || typeof query !== 'object') {return {};}
  const q = query as Record<string, unknown>;

  const groupBy = q.groupBy as string | undefined;
  const validGroupBy = ['hour', 'day', 'week', 'month'];
  const resolvedGroupBy =
    groupBy && validGroupBy.includes(groupBy)
      ? (groupBy as 'hour' | 'day' | 'week' | 'month')
      : undefined;

  const breakdownBy = q.breakdownBy as string | undefined;

  const metricsParam = q.metrics as string | undefined;
  const metrics = metricsParam
    ? metricsParam
        .split(',')
        .map((m) => m.trim())
        .filter((m) => m.length > 0)
    : undefined;

  return {
    groupBy: resolvedGroupBy,
    breakdownBy: breakdownBy || undefined,
    metrics: metrics && metrics.length > 0 ? metrics : undefined,
  };
}

/**
 * Fetch all events for a given query in batches to avoid memory issues.
 *
 * Backend handles pagination internally:
 * - PAGE_SIZE: 10,000 events per request
 * - MAX_EVENTS: 100,000 total events to process
 *
 * Frontend just sends date range, backend fetches all events in that range.
 *
 * @param analytics - Analytics adapter
 * @param query - Event query (type, from, to)
 * @param fastify - Fastify instance for logging
 * @returns All events (up to MAX_EVENTS)
 */
async function fetchAllEventsBatched(
  analytics: IAnalytics,
  query: { type: string | string[]; from?: string; to?: string },
  fastify: FastifyInstance
): Promise<AnyAnalyticsEvent[]> {
  const PAGE_SIZE = 10000;
  const MAX_EVENTS = 100000;

  const allEvents: AnyAnalyticsEvent[] = [];
  let offset = 0;
  let hasMore = true;

  while (hasMore && allEvents.length < MAX_EVENTS) {
    const response = await analytics.getEvents!({
      ...query,
      limit: PAGE_SIZE,
      offset,
    });

    allEvents.push(...response.events);
    hasMore = response.hasMore;
    offset += PAGE_SIZE;

    // Stop if we've fetched all events or page not full
    if (!hasMore || response.events.length < PAGE_SIZE) {
      break;
    }
  }

  // Warn if we hit the safety limit
  if (allEvents.length >= MAX_EVENTS) {
    fastify.log.warn({ query }, `Hit max events limit (${MAX_EVENTS}) for query. Some events excluded from stats.`);
  }

  return allEvents;
}

/**
 * Basic ISO 8601 validation
 */
function isValidISODate(dateString: string): boolean {
  // Check if it's a string
  if (typeof dateString !== 'string' || dateString.length === 0) {
    return false;
  }

  const date = new Date(dateString);
  return !isNaN(date.getTime());
}

/**
 * Register platform adapter analytics routes
 */
export async function registerAdaptersRoutes(
  fastify: FastifyInstance,
  config: RestApiConfig
): Promise<void> {
  const basePath = normalizeBasePath(config.basePath);

  // GET /api/v1/adapters/llm/usage
  // Returns aggregated LLM usage statistics
  const llmUsagePaths = resolvePaths(basePath, '/adapters/llm/usage');
  for (const path of llmUsagePaths) {
    fastify.get(path, { preHandler: requireRestOperatorWhenSecured, config: { uxFixture: { validResult: 'error-envelope' } }, schema: { querystring: adapterQuerySchema, response: withUxErrorResponses({ 200: adapterSuccessResponse }) } }, async (request, reply) => {
      const analytics = platform.analytics;

      // Check if analytics supports reading
      if (!analytics.getEvents) {
        return reply.code(501).send({
          ok: false,
          error: createProductErrorEnvelope({
            code: 'ANALYTICS_NOT_IMPLEMENTED',
            message: 'Analytics adapter does not support reading events',
            hint: 'Configure an analytics adapter that supports reading events, then retry.',
            retryable: false,
          }),
        });
      }

      try {
        // Extract and validate date range
        const dateRange = extractDateRange(request.query);

        // Fetch ALL LLM completion events in batches (backend handles pagination)
        const completedEvents = await fetchAllEventsBatched(
          analytics,
          {
            type: ['llm.completion.completed', 'llm.chatWithTools.completed'],
            from: dateRange.from,
            to: dateRange.to,
          },
          fastify
        );

        // Fetch ALL error events in batches
        const errorEvents = await fetchAllEventsBatched(
          analytics,
          {
            type: ['llm.completion.error', 'llm.chatWithTools.error'],
            from: dateRange.from,
            to: dateRange.to,
          },
          fastify
        );

        // Aggregate statistics
        const stats: LLMUsageStats = {
          totalRequests: 0,
          totalTokens: 0,
          totalCost: 0,
          costPer1KTokens: 0,
          totalCacheReadTokens: 0,
          totalBillableTokens: 0,
          totalCacheSavingsUsd: 0,
          byModel: {},
          errors: errorEvents.length,
          errorBreakdown: {
            timeout: 0,
            rateLimit: 0,
            invalidRequest: 0,
            serverError: 0,
            other: 0,
          },
          timeRange: {
            from: '',
            to: '',
          },
        };

        // Collect durations per model for percentile calculation
        const durationsByModel: Record<string, number[]> = {};

        // Track errors per model
        const errorsByModel: Record<string, number> = {};

        // Process completed events
        for (const event of completedEvents) {
          const props = getEventData(event);

          const model = (props.model || 'unknown') as string;
          const promptTokens = Number(props.promptTokens || 0);
          const completionTokens = Number(props.completionTokens || 0);
          const totalTokens = Number(props.totalTokens || promptTokens + completionTokens);
          const estimatedCost = Number(props.estimatedCost || 0);
          const durationMs = Number(props.durationMs || 0);
          const cacheReadTokens = Number(props.cacheReadTokens || 0);
          const billableTokens = Number(props.billableTotalTokens || totalTokens);
          const cacheSavingsUsd = Number(props.estimatedCacheSavingsUsd || 0);

          stats.totalRequests++;
          stats.totalTokens += totalTokens;
          stats.totalCost += estimatedCost;
          stats.totalCacheReadTokens += cacheReadTokens;
          stats.totalBillableTokens += billableTokens;
          stats.totalCacheSavingsUsd += cacheSavingsUsd;

          if (!stats.byModel[model]) {
            stats.byModel[model] = {
              requests: 0,
              promptTokens: 0,
              completionTokens: 0,
              totalTokens: 0,
              cost: 0,
              costPer1KTokens: 0,
              tokensPerRequest: 0,
              errorRate: 0,
              avgDurationMs: 0,
              p50DurationMs: 0,
              p95DurationMs: 0,
              p99DurationMs: 0,
              cacheReadTokens: 0,
              billableTokens: 0,
              cacheSavingsUsd: 0,
            };
            durationsByModel[model] = [];
          }

          const modelStats = stats.byModel[model]!;
          modelStats.requests++;
          modelStats.promptTokens += promptTokens;
          modelStats.completionTokens += completionTokens;
          modelStats.totalTokens += totalTokens;
          modelStats.cost += estimatedCost;
          modelStats.cacheReadTokens += cacheReadTokens;
          modelStats.billableTokens += billableTokens;
          modelStats.cacheSavingsUsd += cacheSavingsUsd;
          modelStats.avgDurationMs =
            (modelStats.avgDurationMs * (modelStats.requests - 1) + durationMs) / modelStats.requests;

          // Collect duration for percentile calculation
          durationsByModel[model]!.push(durationMs);
        }

        // Process error events for breakdown
        for (const event of errorEvents) {
          const props = getEventData(event);
          const errorType = String(props.errorType || props.errorCode || '').toLowerCase();
          const errorMessage = String(props.error || props.message || '').toLowerCase();
          const model = (props.model || 'unknown') as string;

          // Track errors per model
          errorsByModel[model] = (errorsByModel[model] || 0) + 1;

          // Categorize error by type
          if (errorType.includes('timeout') || errorMessage.includes('timeout') || errorMessage.includes('timed out')) {
            stats.errorBreakdown.timeout++;
          } else if (errorType.includes('rate') || errorType.includes('quota') || errorMessage.includes('rate limit') || errorMessage.includes('quota exceeded')) {
            stats.errorBreakdown.rateLimit++;
          } else if (errorType.includes('invalid') || errorType.includes('validation') || errorMessage.includes('invalid request') || errorMessage.includes('bad request')) {
            stats.errorBreakdown.invalidRequest++;
          } else if (errorType.includes('server') || errorType.includes('5xx') || errorMessage.includes('internal error') || errorMessage.includes('server error')) {
            stats.errorBreakdown.serverError++;
          } else {
            stats.errorBreakdown.other++;
          }
        }

        // Calculate percentiles and cost per 1K tokens for each model
        for (const [model, durations] of Object.entries(durationsByModel)) {
          const modelStats = stats.byModel[model]!;

          // Calculate percentiles
          if (durations.length > 0) {
            const sorted = durations.slice().sort((a, b) => a - b);
            const p50Index = Math.floor(sorted.length * 0.5);
            const p95Index = Math.floor(sorted.length * 0.95);
            const p99Index = Math.floor(sorted.length * 0.99);

            modelStats.p50DurationMs = sorted[p50Index] ?? 0;
            modelStats.p95DurationMs = sorted[p95Index] ?? 0;
            modelStats.p99DurationMs = sorted[p99Index] ?? 0;
          }

          // Calculate cost per 1K tokens
          if (modelStats.totalTokens > 0) {
            modelStats.costPer1KTokens = (modelStats.cost / modelStats.totalTokens) * 1000;
          }

          // Calculate tokens per request
          if (modelStats.requests > 0) {
            modelStats.tokensPerRequest = modelStats.totalTokens / modelStats.requests;
          }

          // Calculate error rate percentage
          const modelErrors = errorsByModel[model] || 0;
          const totalModelRequests = modelStats.requests + modelErrors;
          if (totalModelRequests > 0) {
            modelStats.errorRate = (modelErrors / totalModelRequests) * 100;
          }
        }

        // Calculate overall cost per 1K tokens
        if (stats.totalTokens > 0) {
          stats.costPer1KTokens = (stats.totalCost / stats.totalTokens) * 1000;
        }

        // Calculate time range
        const allTimestamps = completedEvents.map((e) => e.ts);
        if (allTimestamps.length > 0) {
          stats.timeRange.from = allTimestamps[allTimestamps.length - 1]!; // oldest
          stats.timeRange.to = allTimestamps[0]!; // newest
        }

        return {
          ok: true,
          data: stats,
          meta: {
            source: 'analytics-adapter',
            totalEvents: completedEvents.length,
          },
        };
      } catch (error) {
        // Handle validation errors
        if (error instanceof Error && error.message.includes('Invalid')) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: error.message,
              hint: 'Use ISO 8601 date-time values for the from and to filters, then retry.',
            }),
          });
        }

        platform.logger.error('Failed to fetch LLM usage stats', error instanceof Error ? error : new Error(String(error)));

        return reply.code(500).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED'),
        });
      }
    });
  }

  // GET /api/v1/adapters/llm/daily-stats
  // Returns time-bucketed aggregated LLM statistics for time-series visualization
  // Query params: from, to, groupBy (hour|day|week|month), breakdownBy (dot-path), metrics (csv), models (csv, legacy filter)
  const llmDailyStatsPaths = resolvePaths(basePath, '/adapters/llm/daily-stats');
  for (const path of llmDailyStatsPaths) {
    fastify.get(path, { preHandler: requireRestOperatorWhenSecured, config: { uxFixture: { validResult: 'error-envelope' } }, schema: { querystring: adapterQuerySchema, response: withUxErrorResponses({ 200: adapterSuccessResponse }) } }, async (request, reply) => {
      const analytics = platform.analytics;

      if (!analytics.getDailyStats) {
        return reply.code(501).send({
          ok: false,
          error: createProductErrorEnvelope({
            code: 'DAILY_STATS_NOT_IMPLEMENTED',
            message: 'Analytics adapter does not support daily statistics',
            hint: 'Configure an analytics adapter that supports daily statistics, then retry.',
            retryable: false,
          }),
        });
      }

      try {
        const dateRange = extractDateRange(request.query);
        const statsOptions = extractStatsOptions(request.query);
        const modelFilter = extractModelFilter(request.query);

        const dailyStats = await analytics.getDailyStats({
          type: ['llm.completion.completed', 'llm.chatWithTools.completed'],
          from: dateRange.from,
          to: dateRange.to,
          limit: 50000,
          // Legacy ?models= filter maps to source filter via getEvents inside the adapter.
          // When breakdownBy is provided explicitly it takes precedence.
          // Models filter is handled post-aggregation below for backward compat.
          ...statsOptions,
        });

        // Legacy model filter: post-filter rows by breakdown value when models param is used
        // without an explicit breakdownBy (backward compatibility with existing Studio pages)
        const result =
          modelFilter && modelFilter.length > 0 && !statsOptions.breakdownBy
            ? dailyStats.filter((s) => !s.breakdown || modelFilter.includes(s.breakdown))
            : dailyStats;

        return reply.send({ ok: true, data: result });
      } catch (error) {
        if (error instanceof Error && error.message.includes('Invalid')) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: error.message,
              hint: 'Use ISO 8601 date-time values for the from and to filters, then retry.',
            }),
          });
        }
        return reply.code(500).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED'),
        });
      }
    });
  }

  // GET /api/v1/adapters/embeddings/daily-stats
  // Returns time-bucketed aggregated Embeddings statistics for time-series visualization
  // Query params: from, to, groupBy (hour|day|week|month), breakdownBy (dot-path), metrics (csv)
  const embeddingsDailyStatsPaths = resolvePaths(basePath, '/adapters/embeddings/daily-stats');
  for (const path of embeddingsDailyStatsPaths) {
    fastify.get(path, { preHandler: requireRestOperatorWhenSecured, config: { uxFixture: { validResult: 'error-envelope' } }, schema: { querystring: adapterQuerySchema, response: withUxErrorResponses({ 200: adapterSuccessResponse }) } }, async (request, reply) => {
      const analytics = platform.analytics;

      if (!analytics.getDailyStats) {
        return reply.code(501).send({
          ok: false,
          error: createProductErrorEnvelope({
            code: 'DAILY_STATS_NOT_IMPLEMENTED',
            message: 'Analytics adapter does not support daily statistics',
            hint: 'Configure an analytics adapter that supports daily statistics, then retry.',
            retryable: false,
          }),
        });
      }

      try {
        const dateRange = extractDateRange(request.query);
        const statsOptions = extractStatsOptions(request.query);

        const dailyStats = await analytics.getDailyStats({
          type: ['embeddings.embed.completed', 'embeddings.embedBatch.completed'],
          from: dateRange.from,
          to: dateRange.to,
          limit: 50000,
          ...statsOptions,
        });

        return reply.send({ ok: true, data: dailyStats });
      } catch (error) {
        if (error instanceof Error && error.message.includes('Invalid')) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: error.message,
              hint: 'Use ISO 8601 date-time values for the from and to filters, then retry.',
            }),
          });
        }
        return reply.code(500).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED'),
        });
      }
    });
  }

  // GET /api/v1/adapters/embeddings/usage
  // Returns aggregated Embeddings usage statistics
  const embeddingsUsagePaths = resolvePaths(basePath, '/adapters/embeddings/usage');
  for (const path of embeddingsUsagePaths) {
    fastify.get(path, { preHandler: requireRestOperatorWhenSecured, config: { uxFixture: { validResult: 'error-envelope' } }, schema: { querystring: adapterQuerySchema, response: withUxErrorResponses({ 200: adapterSuccessResponse }) } }, async (request, reply) => {
      const analytics = platform.analytics;

      if (!analytics.getEvents) {
        return reply.code(501).send({
          ok: false,
          error: createProductErrorEnvelope({
            code: 'ANALYTICS_NOT_IMPLEMENTED',
            message: 'Analytics adapter does not support reading events',
            hint: 'Configure an analytics adapter that supports reading events, then retry.',
            retryable: false,
          }),
        });
      }

      try {
        // Extract and validate date range
        const dateRange = extractDateRange(request.query);

        const completedEvents = await fetchAllEventsBatched(
          analytics,
          {
            type: ['embeddings.embed.completed', 'embeddings.embedBatch.completed'],
            from: dateRange.from,
            to: dateRange.to,
          },
          fastify
        );

        const errorEvents = await fetchAllEventsBatched(
          analytics,
          {
            type: ['embeddings.embed.error', 'embeddings.embedBatch.error'],
            from: dateRange.from,
            to: dateRange.to,
          },
          fastify
        );

        const stats = {
          totalRequests: completedEvents.length,
          totalTextLength: 0,
          totalCost: 0,
          costPer1KChars: 0, // Enhanced: Cost efficiency metric
          errors: errorEvents.length,
          // Enhanced: Error breakdown by type
          errorBreakdown: {
            timeout: 0,
            rateLimit: 0,
            invalidRequest: 0,
            serverError: 0,
            other: 0,
          },
          avgDurationMs: 0,
          // Enhanced: Latency percentiles
          p50DurationMs: 0,
          p95DurationMs: 0,
          p99DurationMs: 0,
          batchRequests: 0,
          singleRequests: 0,
          avgBatchSize: 0,
        };

        let totalDuration = 0;
        let totalBatchSize = 0;
        const durations: number[] = [];

        for (const event of completedEvents) {
          const props = getEventData(event);

          const textLength = Number(props.textLength || props.totalTextLength || 0);
          const cost = Number(props.estimatedCost || 0);
          const duration = Number(props.durationMs || 0);
          const batchSize = Number(props.batchSize || 1);

          stats.totalTextLength += textLength;
          stats.totalCost += cost;
          totalDuration += duration;
          durations.push(duration);

          if (batchSize > 1) {
            stats.batchRequests++;
            totalBatchSize += batchSize;
          } else {
            stats.singleRequests++;
          }
        }

        stats.avgDurationMs = stats.totalRequests > 0 ? totalDuration / stats.totalRequests : 0;
        stats.avgBatchSize = stats.batchRequests > 0 ? totalBatchSize / stats.batchRequests : 0;

        // Calculate percentiles
        if (durations.length > 0) {
          const sorted = durations.slice().sort((a, b) => a - b);
          const p50Index = Math.floor(sorted.length * 0.5);
          const p95Index = Math.floor(sorted.length * 0.95);
          const p99Index = Math.floor(sorted.length * 0.99);

          stats.p50DurationMs = sorted[p50Index] ?? 0;
          stats.p95DurationMs = sorted[p95Index] ?? 0;
          stats.p99DurationMs = sorted[p99Index] ?? 0;
        }

        // Calculate cost per 1K characters
        if (stats.totalTextLength > 0) {
          stats.costPer1KChars = (stats.totalCost / stats.totalTextLength) * 1000;
        }

        // Process error events for breakdown
        for (const event of errorEvents) {
          const props = getEventData(event);
          const errorType = String(props.errorType || props.errorCode || '').toLowerCase();
          const errorMessage = String(props.error || props.message || '').toLowerCase();

          // Categorize error by type
          if (errorType.includes('timeout') || errorMessage.includes('timeout') || errorMessage.includes('timed out')) {
            stats.errorBreakdown.timeout++;
          } else if (errorType.includes('rate') || errorType.includes('quota') || errorMessage.includes('rate limit') || errorMessage.includes('quota exceeded')) {
            stats.errorBreakdown.rateLimit++;
          } else if (errorType.includes('invalid') || errorType.includes('validation') || errorMessage.includes('invalid request') || errorMessage.includes('bad request')) {
            stats.errorBreakdown.invalidRequest++;
          } else if (errorType.includes('server') || errorType.includes('5xx') || errorMessage.includes('internal error') || errorMessage.includes('server error')) {
            stats.errorBreakdown.serverError++;
          } else {
            stats.errorBreakdown.other++;
          }
        }

        return { ok: true, data: stats, meta: { source: 'analytics-adapter' } };
      } catch (error) {
        // Handle validation errors
        if (error instanceof Error && error.message.includes('Invalid')) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              message: error.message,
              hint: 'Use ISO 8601 date-time values for the from and to filters, then retry.',
            }),
          });
        }

        platform.logger.error('Failed to fetch Embeddings usage stats', error instanceof Error ? error : new Error(String(error)));
        return reply.code(500).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED'),
        });
      }
    });
  }

  fastify.log.info('Platform adapter routes registered');
}
