import { describe, expect, it } from "vitest";
import type { ILogPersistence } from "../adapters/log-persistence.js";
import type { ILogReader, LogQueryOptions } from "../adapters/log-reader.js";
import type { LogQuery, LogRecord } from "../adapters/logger.js";
import { createScopedLogReader } from "./scoped-log-reader.js";

function makeRecord(
  id: string,
  timestamp: number,
  fields: Record<string, unknown> = {},
  overrides: Partial<LogRecord> = {},
): LogRecord {
  return {
    id,
    timestamp,
    level: "info",
    message: `msg-${id}`,
    source: "gateway",
    fields,
    ...overrides,
  };
}

function filterRecords(items: LogRecord[], query: LogQuery, ignoreScope?: boolean): LogRecord[] {
  return items.filter((r) => {
    if (!ignoreScope) {
      if (query.tenantId !== undefined && r.fields.tenantId !== query.tenantId) {
        return false;
      }
      if (query.projectId !== undefined && r.fields.projectId !== query.projectId) {
        return false;
      }
      if (query.origin !== undefined && r.fields.origin !== query.origin) {
        return false;
      }
    }
    if (query.from !== undefined && r.timestamp < query.from) {
      return false;
    }
    if (query.to !== undefined && r.timestamp > query.to) {
      return false;
    }
    return true;
  });
}

function createInMemoryLogReader(records: LogRecord[], options?: { ignoreScope?: boolean }): ILogReader & { queries: LogQuery[] } {
  const queries: LogQuery[] = [];
  const sortRecords = (items: LogRecord[], opts?: LogQueryOptions) => {
    const order = opts?.sortOrder === "asc" ? 1 : -1;
    return [...items].sort((a, b) => (a.timestamp - b.timestamp) * order || a.id.localeCompare(b.id) * order);
  };

  return {
    queries,
    async query(query, opts) {
      queries.push(query);
      const matched = sortRecords(filterRecords(records, query, options?.ignoreScope), opts);
      const offset = opts?.offset ?? 0;
      const limit = opts?.limit ?? 100;
      const slice = matched.slice(offset, offset + limit);
      return {
        logs: slice,
        total: matched.length,
        hasMore: offset + slice.length < matched.length,
        source: "hybrid",
      };
    },
    async getById(id) {
      return records.find((r) => r.id === id) ?? null;
    },
    async search(text, opts) {
      const matched = filterRecords(records, opts?.filters ?? {}, options?.ignoreScope).filter((r) => r.message.includes(text));
      const offset = opts?.offset ?? 0;
      const limit = opts?.limit ?? 100;
      const slice = matched.slice(offset, offset + limit);
      return {
        logs: slice,
        total: matched.length,
        hasMore: offset + slice.length < matched.length,
      };
    },
    subscribe() {
      return () => {};
    },
    async getStats() {
      const timestamps = records.map((r) => r.timestamp);
      return {
        persistence: {
          totalLogs: records.length,
          oldestTimestamp: timestamps.length > 0 ? Math.min(...timestamps) : 0,
          newestTimestamp: timestamps.length > 0 ? Math.max(...timestamps) : 0,
          sizeBytes: 42,
        },
      };
    },
    getCapabilities() {
      return { hasBuffer: false, hasPersistence: true, hasSearch: true, hasStreaming: false };
    },
  };
}

function createInMemoryLogPersistence(
  records: LogRecord[],
  options?: { withCursor?: boolean; ignoreScope?: boolean },
): ILogPersistence & { queries: LogQuery[]; cursorLimits: number[] } {
  const queries: LogQuery[] = [];
  const cursorLimits: number[] = [];

  const base: ILogPersistence & { queries: LogQuery[]; cursorLimits: number[] } = {
    queries,
    cursorLimits,
    async write(record) {
      records.push(record);
    },
    async writeBatch(batch) {
      records.push(...batch);
    },
    async query(query, opts) {
      queries.push(query);
      const order = opts?.sortOrder === "asc" ? 1 : -1;
      const matched = [...filterRecords(records, query, options?.ignoreScope)].sort(
        (a, b) => (a.timestamp - b.timestamp) * order || b.id.localeCompare(a.id) * (order === -1 ? 1 : -1),
      );
      const offset = opts?.offset ?? 0;
      const limit = opts?.limit ?? 100;
      const slice = matched.slice(offset, offset + limit);
      return {
        logs: slice,
        total: matched.length,
        hasMore: offset + slice.length < matched.length,
      };
    },
    async getById(id) {
      return records.find((r) => r.id === id) ?? null;
    },
    async search(text, opts) {
      const matched = filterRecords(records, opts?.filters ?? {}, options?.ignoreScope).filter((r) => r.message.includes(text));
      const offset = opts?.offset ?? 0;
      const limit = opts?.limit ?? 100;
      const slice = matched.slice(offset, offset + limit);
      return {
        logs: slice,
        total: matched.length,
        hasMore: offset + slice.length < matched.length,
      };
    },
    async deleteOlderThan(beforeTimestamp) {
      const before = records.length;
      const kept = records.filter((r) => r.timestamp >= beforeTimestamp);
      records.length = 0;
      records.push(...kept);
      return before - records.length;
    },
    async getStats() {
      const timestamps = records.map((r) => r.timestamp);
      return {
        totalLogs: records.length,
        oldestTimestamp: timestamps.length > 0 ? Math.min(...timestamps) : 0,
        newestTimestamp: timestamps.length > 0 ? Math.max(...timestamps) : 0,
        sizeBytes: 0,
      };
    },
  };

  if (options?.withCursor) {
    base.queryCursor = async (query, opts) => {
      queries.push(query);
      const limit = opts?.limit ?? 50;
      cursorLimits.push(limit);
      const matched = [...filterRecords(records, query, options?.ignoreScope)].sort(
        (a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id),
      );
      const startIndex = opts?.cursor ? Number.parseInt(opts.cursor, 10) : 0;
      const slice = matched.slice(startIndex, startIndex + limit);
      const hasMore = startIndex + slice.length < matched.length;
      return {
        logs: slice,
        hasMore,
        ...(hasMore ? { nextCursor: String(startIndex + slice.length) } : {}),
      };
    };
  }

  return base;
}

describe("createScopedLogReader", () => {
  const sampleRecords: LogRecord[] = [
    makeRecord("log-1", 1000, { tenantId: "t-1", projectId: "p-1", origin: "plugin", requestId: "req-1" }),
    makeRecord("log-2", 2000, { tenantId: "t-1", projectId: "p-1", origin: "platform", requestId: "req-1" }),
    makeRecord("log-3", 3000, { tenantId: "t-1", projectId: "p-2", origin: "plugin", requestId: "req-1" }),
    makeRecord("log-4", 4000, { tenantId: "t-2", projectId: "p-1", origin: "plugin", requestId: "req-1" }),
    makeRecord("log-5", 1500, { tenantId: "t-1", projectId: "p-1", origin: "plugin", traceId: "tr-1" }),
    makeRecord("log-6", 200_000, { tenantId: "t-1", projectId: "p-1", origin: "plugin", requestId: "req-1" }),
  ];

  it("injects scope into queries and post-filters records even if backend ignores scope", async () => {
    const reader = createInMemoryLogReader(sampleRecords, { ignoreScope: true });
    const scoped = createScopedLogReader(
      { reader },
      { tenantId: "t-1", projectId: "p-1", enforceOrigin: "plugin" },
    );

    const res = await scoped.query({ tenantId: "t-2", projectId: "p-2", origin: "platform" });

    expect(reader.queries[0]).toMatchObject({
      tenantId: "t-1",
      projectId: "p-1",
      origin: "plugin",
    });
    expect(res.logs.map((r) => r.id)).toEqual(["log-6", "log-5", "log-1"]);
    expect(res.total).toBe(3);
  });

  it("prefers persistence over reader and reports source as persistence", async () => {
    const reader = createInMemoryLogReader([]);
    const persistence = createInMemoryLogPersistence(sampleRecords);
    const scoped = createScopedLogReader({ persistence, reader }, { tenantId: "t-1", projectId: "p-1" });

    const res = await scoped.query({});

    expect(res.source).toBe("persistence");
    expect(reader.queries).toHaveLength(0);
    expect(res.logs.map((r) => r.id)).toEqual(["log-6", "log-2", "log-5", "log-1"]);
  });

  it("supports queryCursor with persistence cursor delegation, limit clamping, and fallback", async () => {
    const reader = createInMemoryLogReader(sampleRecords);
    const persistenceWithCursor = createInMemoryLogPersistence(sampleRecords, {
      withCursor: true,
      ignoreScope: true,
    });
    const scopedWithCursor = createScopedLogReader(
      { persistence: persistenceWithCursor, reader },
      { tenantId: "t-1", projectId: "p-1", enforceOrigin: "plugin" },
    );

    const clamped = await scopedWithCursor.queryCursor({}, { limit: 9999 });
    expect(persistenceWithCursor.cursorLimits[0]).toBe(500);
    expect(clamped.logs.map((r) => r.id)).toEqual(["log-6", "log-5", "log-1"]);

    const scopedFallback = createScopedLogReader(
      { reader },
      { tenantId: "t-1", projectId: "p-1", enforceOrigin: "plugin" },
    );
    const page1 = await scopedFallback.queryCursor({}, { limit: 2 });
    expect(page1.logs.map((r) => r.id)).toEqual(["log-6", "log-5"]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe("2");

    const page2 = await scopedFallback.queryCursor({}, { limit: 2, cursor: page1.nextCursor });
    expect(page2.logs.map((r) => r.id)).toEqual(["log-1"]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeUndefined();
  });

  it("enforces scope on getById", async () => {
    const reader = createInMemoryLogReader(sampleRecords);
    const scoped = createScopedLogReader({ reader }, { tenantId: "t-1", projectId: "p-1", enforceOrigin: "plugin" });

    expect((await scoped.getById("log-1"))?.id).toBe("log-1");
    expect(await scoped.getById("log-2")).toBeNull();
    expect(await scoped.getById("log-3")).toBeNull();
    expect(await scoped.getById("log-4")).toBeNull();
    expect(await scoped.getById("missing")).toBeNull();
  });

  it("finds correlated in-scope records within windowMs and rejects out-of-scope or uncorrelated targets", async () => {
    const reader = createInMemoryLogReader(sampleRecords);
    const scoped = createScopedLogReader({ reader }, { tenantId: "t-1", projectId: "p-1" });

    const related = await scoped.getRelated(sampleRecords[0]!, { windowMs: 10_000 });
    expect(related.map((r) => r.id)).toEqual(["log-2"]);

    expect(await scoped.getRelated(sampleRecords[3]!)).toEqual([]);
    expect(await scoped.getRelated(makeRecord("no-corr", 1000, { tenantId: "t-1", projectId: "p-1" }))).toEqual([]);
  });

  it("scopes search results and getStats", async () => {
    const reader = createInMemoryLogReader(sampleRecords, { ignoreScope: true });
    const scoped = createScopedLogReader({ reader }, { tenantId: "t-1", projectId: "p-1", enforceOrigin: "plugin" });

    const searchRes = await scoped.search("msg-log", { filters: { tenantId: "t-2" } });
    expect(searchRes.logs.map((r) => r.id)).toEqual(["log-1", "log-5", "log-6"]);
    expect(searchRes.total).toBe(3);

    const stats = await scoped.getStats();
    expect(stats.persistence).toEqual({
      totalLogs: 3,
      oldestTimestamp: 1000,
      newestTimestamp: 200_000,
      sizeBytes: 0,
    });

    const unscoped = createScopedLogReader({ reader }, {});
    expect((await unscoped.getStats()).persistence?.sizeBytes).toBe(42);

    const emptyScoped = createScopedLogReader({ reader }, { tenantId: "t-empty" });
    expect((await emptyScoped.getStats()).persistence).toEqual({
      totalLogs: 0,
      oldestTimestamp: 0,
      newestTimestamp: 0,
      sizeBytes: 0,
    });
  });

  it("exports across pages with explicit truncation when maxRecords is reached", async () => {
    const manyRecords = Array.from({ length: 5 }, (_, i) =>
      makeRecord(`rec-${i + 1}`, (i + 1) * 100, { tenantId: "t-1", projectId: "p-1", origin: "plugin" }),
    );
    const persistence = createInMemoryLogPersistence(manyRecords, { withCursor: true });
    const reader = createInMemoryLogReader(manyRecords);
    const scoped = createScopedLogReader({ persistence, reader }, { tenantId: "t-1", projectId: "p-1" });

    const truncated = await scoped.exportRecords({}, { maxRecords: 3 });
    expect(truncated.truncated).toBe(true);
    expect(truncated.limit).toBe(3);
    expect(truncated.logs).toHaveLength(3);

    const full = await scoped.exportRecords({}, { maxRecords: 10 });
    expect(full.truncated).toBe(false);
    expect(full.logs).toHaveLength(5);
  });

  it("excludes platform-origin and out-of-scope records in filterForSummarize", () => {
    const reader = createInMemoryLogReader(sampleRecords);
    const scoped = createScopedLogReader({ reader }, { tenantId: "t-1", projectId: "p-1" });

    const filtered = scoped.filterForSummarize(sampleRecords);
    expect(filtered.map((r) => r.id)).toEqual(["log-1", "log-5", "log-6"]);
  });
});
