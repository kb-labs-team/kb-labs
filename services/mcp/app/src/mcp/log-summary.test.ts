import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  withProcessSensitiveValues,
  type ILogReader,
  type LogQueryResult,
  type LogRecord,
} from '@kb-labs/core-platform';
import { projectLogSummary } from './log-summary.js';

function createLogReader(queryImpl: ILogReader['query']): ILogReader {
  return {
    query: vi.fn(queryImpl),
    getById: vi.fn(async () => null),
    search: vi.fn(async () => ({ logs: [], total: 0, hasMore: false, source: 'buffer' as const })),
    subscribe: vi.fn(() => () => undefined),
    getStats: vi.fn(async () => ({
      buffer: { size: 0, maxSize: 0, oldestTimestamp: null, newestTimestamp: null },
      persistence: { totalLogs: 0, oldestTimestamp: 0, newestTimestamp: 0, sizeBytes: 0 },
    })),
    getCapabilities: vi.fn(() => ({
      hasBuffer: true,
      hasPersistence: false,
      hasSearch: false,
      hasStreaming: false,
    })),
  };
}

function makeLog(overrides: Partial<LogRecord> & { timestamp: number }): LogRecord {
  return {
    id: `log-${overrides.timestamp}`,
    level: 'warn',
    message: 'MUST_NOT_LEAK_BODY',
    source: 'kb-host',
    fields: { projectId: 'prj-1', tenantId: 'ten-1', secretField: 'MUST_NOT_LEAK_FIELD' },
    ...overrides,
  };
}

function resultOf(logs: LogRecord[], overrides: Partial<LogQueryResult> = {}): LogQueryResult {
  return {
    logs,
    total: logs.length,
    hasMore: false,
    source: 'buffer',
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('projectLogSummary', () => {
  it('validates schema, lastMinutes exclusivity, UTC ordering, and source constraints', async () => {
    const reader = createLogReader(async () => resultOf([]));

    const invalidCases: Array<Record<string, unknown>> = [
      { extra: true },
      { lastMinutes: 0 },
      { lastMinutes: 1441 },
      { lastMinutes: 10, from: '2026-01-01T10:00:00Z' },
      { from: '2026-01-01T10:00:00+02:00', to: '2026-01-01T10:30:00Z' },
      { from: '2026-01-01T11:00:00Z', to: '2026-01-01T10:00:00Z' },
      { from: '2026-01-01T10:00:00Z' },
      { from: '2026-02-30T10:00:00Z', to: '2026-03-01T10:00:00Z' },
      { lastMinutes: 10, source: '   ' },
      { lastMinutes: 10, source: 'a'.repeat(101) },
    ];

    for (const args of invalidCases) {
      const res = await projectLogSummary(args, reader, 'prj-1', 'ten-1', false);
      expect(res.isError).toBe(true);
    }
    expect(reader.query).not.toHaveBeenCalled();
  });

  it('aggregates scoped warn/error/fatal counts and top sources without leaking messages or fields', async () => {
    const fromIso = '2026-01-01T10:00:00Z';
    const toIso = '2026-01-01T10:30:00Z';
    const t0 = Date.parse(fromIso);
    const logs: LogRecord[] = [
      makeLog({ timestamp: t0, level: 'warn', source: 'svc-b' }),
      makeLog({ timestamp: t0 + 1, level: 'warn', source: 'svc-a' }),
      makeLog({ timestamp: t0 + 2, level: 'warn', source: 'svc-a' }),
      makeLog({ timestamp: t0 + 3, level: 'error', source: 'svc-err' }),
      makeLog({ timestamp: t0 + 4, level: 'fatal', source: 'svc-err' }),
      makeLog({ timestamp: t0 + 5, level: 'info', source: 'ignored-info' }),
      makeLog({ timestamp: t0 - 1, level: 'error', source: 'before-range' }),
      makeLog({ timestamp: Date.parse(toIso) + 1, level: 'error', source: 'after-range' }),
      makeLog({ timestamp: t0 + 6, level: 'error', source: 'other-project', fields: { projectId: 'prj-2', tenantId: 'ten-1' } }),
      makeLog({ timestamp: t0 + 7, level: 'error', source: 'other-tenant', fields: { projectId: 'prj-1', tenantId: 'ten-2' } }),
      makeLog({ timestamp: t0 + 8, level: 'error', source: 'untagged-tenant', fields: { projectId: 'prj-1' } }),
    ];

    const reader = createLogReader(async () => resultOf(logs));
    const res = await projectLogSummary({ from: fromIso, to: toIso }, reader, 'prj-1', 'ten-1', false);

    expect(res.isError).toBe(false);
    const serialized = JSON.stringify(res);
    expect(serialized).not.toContain('MUST_NOT_LEAK_BODY');
    expect(serialized).not.toContain('MUST_NOT_LEAK_FIELD');

    const payload = (res.structuredContent as { ok: true; data: Record<string, unknown> }).data;
    expect(payload).toMatchObject({
      from: fromIso,
      to: toIso,
      counts: { warn: 3, error: 1, fatal: 1 },
      warningSources: [
        { source: 'svc-a', count: 2 },
        { source: 'svc-b', count: 1 },
      ],
      errorSources: [{ source: 'svc-err', count: 2 }],
      example: { at: new Date(t0).toISOString(), source: 'svc-b', level: 'warn' },
      complete: true,
    });
    expect(payload).not.toHaveProperty('hint');

    const withUntagged = await projectLogSummary({ from: fromIso, to: toIso }, reader, 'prj-1', 'ten-1', true);
    const untaggedData = (withUntagged.structuredContent as { ok: true; data: { counts: { error: number } } }).data;
    expect(untaggedData.counts.error).toBe(2);
  });

  it('supports lastMinutes, exact source filtering, sensitive redaction, and partial hints', async () => {
    vi.useFakeTimers();
    const now = Date.parse('2026-01-01T12:00:00.000Z');
    vi.setSystemTime(now);

    const reader = createLogReader(async () =>
      resultOf(
        [
          makeLog({ timestamp: now - 60_000, level: 'error', source: 'tok-secret-value' }),
          makeLog({ timestamp: now - 59_000, level: 'error', source: 'other-source' }),
        ],
        { total: 25, hasMore: true },
      ),
    );

    const res = await withProcessSensitiveValues(['tok-secret-value'], () =>
      projectLogSummary({ lastMinutes: 15, source: 'tok-secret-value' }, reader, 'prj-1', 'ten-1', false),
    );

    expect(reader.query).toHaveBeenCalledWith(
      { from: now - 15 * 60_000, to: now, level: 'warn', source: 'tok-secret-value' },
      { limit: 1000 },
    );
    expect(res.isError).toBe(false);
    const data = (res.structuredContent as { ok: true; data: Record<string, unknown> }).data;
    expect(data.complete).toBe(false);
    expect(typeof data.hint).toBe('string');
    expect(data.counts).toEqual({ warn: 0, error: 1, fatal: 0 });
    expect(JSON.stringify(data.errorSources)).not.toContain('tok-secret-value');
  });

  it('returns KB_RUNTIME_LOGS_UNAVAILABLE when the log reader fails', async () => {
    const reader = createLogReader(async () => {
      throw new Error('storage down');
    });

    const res = await projectLogSummary({ lastMinutes: 5 }, reader, 'prj-1', 'ten-1', false);
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain('KB_RUNTIME_LOGS_UNAVAILABLE');
  });
});
