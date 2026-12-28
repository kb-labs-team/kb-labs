import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import type { AnalyticsEvent, EventsQuery, EventsResponse, IPluginAnalytics } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import eventsCommand from '../../src/cli/commands/events.js';

function createSampleEvents(): AnalyticsEvent[] {
  return [
    {
      id: 'evt-1',
      schema: 'kb.v1',
      type: 'llm.completion.completed',
      ts: '2026-12-10T10:00:00.000Z',
      ingestTs: '2026-12-10T10:00:01.000Z',
      source: { product: '@kb-labs/mind', version: '1.0.0' },
      runId: 'run-1',
      actor: { type: 'agent', id: 'agent-a' },
      payload: { prompt: 'secret-prompt-text' },
    },
    {
      id: 'evt-2',
      schema: 'kb.v1',
      type: 'workflow.completed',
      ts: '2026-12-11T12:00:00.000Z',
      ingestTs: '2026-12-11T12:00:01.000Z',
      source: { product: '@kb-labs/workflow', version: '1.0.0' },
      runId: 'run-2',
      actor: { type: 'user', id: 'user-b' },
      payload: { detail: 'internal-payload' },
    },
  ];
}

function createInMemoryEventsAnalytics(events: AnalyticsEvent[]): {
  analytics: IPluginAnalytics;
  queries: EventsQuery[];
} {
  const queries: EventsQuery[] = [];
  const analytics: IPluginAnalytics = {
    track: vi.fn(async () => {}),
    identify: vi.fn(async () => {}),
    flush: vi.fn(async () => {}),
    async getEvents(query: EventsQuery = {}): Promise<EventsResponse> {
      queries.push(query);
      const filtered = events.filter((event) => {
        if (query.type) {
          const types = Array.isArray(query.type) ? query.type : [query.type];
          if (!types.includes(event.type)) {
            return false;
          }
        }
        if (query.source && event.source.product !== query.source) {
          return false;
        }
        if (query.actor && event.actor?.id !== query.actor) {
          return false;
        }
        if (query.from && Date.parse(event.ts) < Date.parse(query.from)) {
          return false;
        }
        if (query.to && Date.parse(event.ts) > Date.parse(query.to)) {
          return false;
        }
        return true;
      });
      const offset = query.offset ?? 0;
      const limit = query.limit ?? 100;
      const slice = filtered.slice(offset, offset + limit);
      return {
        events: slice,
        total: filtered.length,
        hasMore: offset + slice.length < filtered.length,
      };
    },
  };
  return { analytics, queries };
}

describe('@kb-labs/analytics events CLI command', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  function makeContext(analytics: IPluginAnalytics): PluginCommandContextV3 {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/analytics', host: 'cli' });
    cleanups.push(cleanup);
    return {
      ...ctx,
      platform: { ...ctx.platform, analytics },
    };
  }

  // audit: analytics events command filters events, strips payloads, and prints text summaries
  it('returns filtered event summaries without payload and renders text output', async () => {
    const { analytics, queries } = createInMemoryEventsAnalytics(createSampleEvents());
    const ctx = makeContext(analytics);

    const baseFlags = {
      type: undefined,
      source: undefined,
      actor: undefined,
      from: undefined,
      to: undefined,
      limit: 100,
      offset: 0,
      json: false,
    };

    const jsonResult = await eventsCommand.execute(ctx, {
      argv: [],
      flags: {
        ...baseFlags,
        type: 'llm.completion.completed',
        source: '@kb-labs/mind',
        actor: 'agent-a',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-31T23:59:59.000Z',
        limit: 10,
        offset: 0,
        json: true,
      },
    });
    if (!jsonResult || ('ok' in jsonResult && jsonResult.ok === false)) {
      throw new Error(`Expected success events result, got ${JSON.stringify(jsonResult)}`);
    }

    expect(queries[0]).toEqual({
      type: 'llm.completion.completed',
      source: '@kb-labs/mind',
      actor: 'agent-a',
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-31T23:59:59.000Z',
      limit: 10,
      offset: 0,
    });
    expect(jsonResult.total).toBe(1);
    expect(jsonResult.hasMore).toBe(false);
    expect(jsonResult.events).toHaveLength(1);
    expect(jsonResult.events[0]?.id).toBe('evt-1');
    expect(jsonResult.events[0]).not.toHaveProperty('payload');
    expect(ctx.ui.info).not.toHaveBeenCalled();

    const textResult = await eventsCommand.execute(ctx, {
      argv: [],
      flags: { ...baseFlags, limit: 100, offset: 0, json: false },
    });
    if (!textResult || ('ok' in textResult && textResult.ok === false)) {
      throw new Error(`Expected success events result, got ${JSON.stringify(textResult)}`);
    }
    expect(textResult.total).toBe(2);
    expect(ctx.ui.info).toHaveBeenCalledWith(
      '2026-12-10T10:00:00.000Z  llm.completion.completed  @kb-labs/mind\n2026-12-11T12:00:00.000Z  workflow.completed  @kb-labs/workflow',
    );
  });

  // audit: analytics events command prints empty state message when no events match
  it('prints "No matching events" when query matches nothing', async () => {
    const { analytics } = createInMemoryEventsAnalytics(createSampleEvents());
    const ctx = makeContext(analytics);

    const result = await eventsCommand.execute(ctx, {
      argv: [],
      flags: {
        type: 'nonexistent.event',
        source: undefined,
        actor: undefined,
        from: undefined,
        to: undefined,
        limit: 100,
        offset: 0,
        json: false,
      },
    });

    expect(result).toEqual({ events: [], total: 0, hasMore: false });
    expect(ctx.ui.info).toHaveBeenCalledWith('No matching events');
  });

  // audit: analytics events command validates input query bounds through real parseEventsQuery
  it('rejects invalid limit and inverted date ranges via real query validation', async () => {
    const { analytics, queries } = createInMemoryEventsAnalytics(createSampleEvents());
    const ctx = makeContext(analytics);
    const defaultFlags = {
      type: undefined,
      source: undefined,
      actor: undefined,
      from: undefined,
      to: undefined,
      limit: 100,
      offset: 0,
      json: true,
    };

    await expect(
      eventsCommand.execute(ctx, {
        argv: [],
        flags: { ...defaultFlags, limit: 101, offset: 0, json: true },
      }),
    ).rejects.toThrow(/Invalid analytics event field: limit/);

    await expect(
      eventsCommand.execute(ctx, {
        argv: [],
        flags: {
          ...defaultFlags,
          from: '2026-12-20T00:00:00.000Z',
          to: '2026-12-10T00:00:00.000Z',
          limit: 10,
          offset: 0,
          json: true,
        },
      }),
    ).rejects.toThrow(/Invalid analytics event field: date range/);

    expect(queries).toHaveLength(0);
  });

  // audit: analytics events command fails cleanly when analytics adapter lacks getEvents
  it('throws KB_ANALYTICS_STATS_UNSUPPORTED when getEvents is unavailable', async () => {
    const { ctx, cleanup } = createTestContext({ pluginId: '@kb-labs/analytics', host: 'cli' });
    cleanups.push(cleanup);

    await expect(
      eventsCommand.execute(ctx, {
        argv: [],
        flags: {
          type: undefined,
          source: undefined,
          actor: undefined,
          from: undefined,
          to: undefined,
          limit: 100,
          offset: 0,
          json: true,
        },
      }),
    ).rejects.toMatchObject({ code: 'KB_ANALYTICS_STATS_UNSUPPORTED' });
  });
});
