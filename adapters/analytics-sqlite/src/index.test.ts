import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { resolveRuntimeStatePath } from '@kb-labs/sdk/adapters';
import { toErrorEnvelope } from '@kb-labs/sdk';
import { SQLiteAnalytics } from './index.js';
import { manifest } from './manifest.js';

let tmpDir: string;

function makeAdapter() {
  return new SQLiteAnalytics({
    dbPath: join(tmpDir, 'test.sqlite'),
    context: {
      source: { product: 'test', version: '1.0.0' },
      runId: 'run-test',
    },
  });
}

describe('SQLiteAnalytics', () => {
  let db: SQLiteAnalytics;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kb-analytics-'));
    db = makeAdapter();
  });
  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // case: S-370.4
  it("isolates agent run categories and counts known usage", async () => {
    await db.track('llm.completion.completed', { runId: 'run-a', usageCategory: 'main', totalTokens: 10 });
    await db.track('llm.completion.completed', { runId: 'run-a', usageCategory: 'safety' });
    await db.track('llm.completion.completed', { runId: 'run-b', usageCategory: 'child', totalTokens: 100 });
    const rows = await db.getDailyStats!({ type: 'llm.completion.completed', payloadRunId: 'run-a',
      groupBy: 'day', breakdownBy: 'payload.usageCategory', metrics: ['totalTokens', 'usageCount'] });
    expect(rows.reduce((count, row) => count + row.count, 0)).toBe(2);
    expect(rows.find(row => row.breakdown === 'main')?.metrics).toMatchObject({ totalTokens: 10, usageCount: 1 });
    expect(rows.find(row => row.breakdown === 'safety')?.metrics?.usageCount).toBe(0);
  });

  // case: S-121.9
  it('counts explicit pricing separately from missing and legacy estimates', async () => {
    await db.track('llm.completion.completed', { model: 'A', pricedCount: 1, pricedCostUsd: 0.125 });
    await db.track('llm.completion.completed', { model: 'A', estimatedCost: 9 });
    await db.track('llm.stream.completed', { model: 'A' });
    const rows = await db.getDailyStats({ type: ['llm.completion.completed', 'llm.stream.completed'],
      groupBy: 'day', breakdownBy: 'payload.model', metrics: ['pricedCount', 'pricedCostUsd', 'totalTokens'] });
    expect(rows).toMatchObject([{ breakdown: 'A', count: 3, metrics: { pricedCount: 1, pricedCostUsd: 0.125 } }]);
  });

  // case: S-191.7
  it('maps a non-positive retentionDays value to KB_CONFIG_INVALID', () => {
    let failure: unknown;
    try {
      new SQLiteAnalytics({ dbPath: join(tmpDir, 'invalid.sqlite'), retentionDays: 0 });
    } catch (error) {
      failure = error;
    }
    expect(toErrorEnvelope(failure)).toMatchObject({
      code: 'KB_CONFIG_INVALID',
      message: 'Adapter option "platform.adapterOptions.analytics.retentionDays" is invalid: must be a positive integer.',
      hint: 'kb config set --scope platform platform.adapterOptions.analytics.retentionDays 90',
      details: { path: 'platform.adapterOptions.analytics.retentionDays' },
    });
  });

  // case: S-211.3
  it('logs scheduled pruning failures through the injected platform logger', async () => {
    vi.useFakeTimers();
    const databasePath = join(tmpDir, 'prune-failure.sqlite');
    const logger = {
      error: vi.fn(), info: vi.fn(), warn: vi.fn(), fatal: vi.fn(), debug: vi.fn(), trace: vi.fn(),
      child: vi.fn(),
      flush: vi.fn().mockResolvedValue(undefined),
    };
    const adapter = new SQLiteAnalytics({ dbPath: databasePath, logger });
    try {
      const rawDb = new Database(databasePath);
      rawDb.exec('DROP TABLE events');
      rawDb.close();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(logger.error).toHaveBeenCalledWith('Analytics retention pruning failed', expect.any(Error), expect.objectContaining({
        adapter: 'analytics-sqlite',
        operation: 'retention-prune',
      }));
    } finally {
      adapter.close();
      vi.useRealTimers();
    }
  });

  // ── track / getEvents ──────────────────────────────────────────────────────

  it('track stores event and getEvents returns it', async () => {
    await db.track('llm.complete', { model: 'gpt-4', totalTokens: 100 });
    const { events, total } = await db.getEvents();
    expect(total).toBe(1);
    expect(events[0]?.type).toBe('llm.complete');
    expect(events[0]?.payload).toEqual({ model: 'gpt-4', totalTokens: 100 });
  });

  // case: S-191.1
  // case: S-191.2
  // case: S-191.3
  it('persists events across adapter reopen and filters strictly by type, source, and time window', async () => {
    const databasePath = join(tmpDir, 's191-persist.sqlite');
    const before = new Date(Date.now() - 10_000).toISOString();
    const writer = new SQLiteAnalytics({
      dbPath: databasePath,
      context: { source: { product: 'case-fixture', version: '1.0.0' }, runId: 'run-s191' },
    });
    await writer.track('case.analytics.persist', { source: 'case-fixture', marker: 'keep' });
    await writer.track('case.analytics.persist', { source: 'case-fixture', marker: 'out-of-window' });
    await writer.track('case.analytics.other', { source: 'case-fixture', marker: 'wrong-type' });
    writer.close();

    const otherSource = new SQLiteAnalytics({
      dbPath: databasePath,
      context: { source: { product: 'other-source', version: '1.0.0' }, runId: 'run-s191-other' },
    });
    await otherSource.track('case.analytics.persist', { source: 'other-source', marker: 'wrong-source' });
    otherSource.close();

    const after = new Date(Date.now() + 10_000).toISOString();
    const raw = new Database(databasePath);
    raw.prepare("UPDATE events SET ts = '2020-01-01T00:00:00.000Z' WHERE payload LIKE '%out-of-window%'").run();
    raw.close();

    // Simulate platform restart with a brand-new SQLiteAnalytics instance.
    const reopened = new SQLiteAnalytics({
      dbPath: databasePath,
      context: { source: { product: 'case-fixture', version: '1.0.0' }, runId: 'run-s191-reopen' },
    });
    try {
      const res = await reopened.getEvents({
        type: 'case.analytics.persist',
        source: 'case-fixture',
        from: before,
        to: after,
      });
      expect(res.total).toBe(1);
      expect(res.events).toHaveLength(1);
      expect(res.events[0]).toMatchObject({
        type: 'case.analytics.persist',
        source: { product: 'case-fixture' },
        payload: { marker: 'keep' },
      });
    } finally {
      reopened.close();
    }
  });

  // case: S-212.2
  it('prunes events older than the configured retention on startup', async () => {
    const databasePath = join(tmpDir, 'retention.sqlite');
    const seed = new SQLiteAnalytics({ dbPath: databasePath, retentionDays: 365 });
    await seed.track('retention.old');
    await seed.track('retention.recent');
    seed.close();

    const rawDb = new Database(databasePath);
    rawDb.prepare('UPDATE events SET ts = ? WHERE type = ?')
      .run(new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString(), 'retention.old');
    rawDb.close();

    const restarted = new SQLiteAnalytics({ dbPath: databasePath, retentionDays: 30 });
    try {
      expect((await restarted.getEvents({ type: 'retention.old' })).events).toHaveLength(0);
      expect((await restarted.getEvents({ type: 'retention.recent' })).events).toHaveLength(1);
    } finally {
      restarted.close();
    }
  });

  // case: S-212.1
  it('uses a 90-day retention period when none is configured', async () => {
    const databasePath = join(tmpDir, 'default-retention.sqlite');
    const seed = new SQLiteAnalytics({ dbPath: databasePath, retentionDays: 365 });
    await seed.track('retention.default-old');
    seed.close();

    const rawDb = new Database(databasePath);
    rawDb.prepare('UPDATE events SET ts = ? WHERE type = ?')
      .run(new Date(Date.now() - 100 * 24 * 60 * 60 * 1000).toISOString(), 'retention.default-old');
    rawDb.close();

    const restarted = new SQLiteAnalytics({ dbPath: databasePath });
    try {
      expect((await restarted.getEvents({ type: 'retention.default-old' })).events).toHaveLength(0);
    } finally {
      restarted.close();
    }
  });

  // case: S-212.2
  it('prunes events at least daily while the adapter remains open', async () => {
    vi.useFakeTimers();
    const databasePath = join(tmpDir, 'periodic-retention.sqlite');
    const timersBeforeAdapter = vi.getTimerCount();
    const periodic = new SQLiteAnalytics({ dbPath: databasePath, retentionDays: 30 });
    try {
      expect(vi.getTimerCount()).toBe(timersBeforeAdapter + 1);
      await periodic.track('retention.periodic');
      const rawDb = new Database(databasePath);
      rawDb.prepare('UPDATE events SET ts = ? WHERE type = ?')
        .run(new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString(), 'retention.periodic');
      rawDb.close();

      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

      expect((await periodic.getEvents({ type: 'retention.periodic' })).events).toHaveLength(0);
      periodic.dispose();
      expect(vi.getTimerCount()).toBe(timersBeforeAdapter);
    } finally {
      periodic.dispose();
      vi.useRealTimers();
    }
  });

  it('getEvents filters by type', async () => {
    await db.track('llm.complete');
    await db.track('embeddings.embed');
    const { events } = await db.getEvents({ type: 'llm.complete' });
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('llm.complete');
  });

  it('getEvents filters by source', async () => {
    await db.track('llm.complete');
    db.setSource({ product: 'other', version: '1.0.0' });
    await db.track('llm.complete');
    const { events, total } = await db.getEvents({ source: 'other' });
    expect(total).toBe(1);
    expect(events[0]?.source.product).toBe('other');
  });

  it('getEvents pagination works', async () => {
    for (let i = 0; i < 5; i++) { await db.track('evt'); }
    const page1 = await db.getEvents({ limit: 2, offset: 0 });
    const page2 = await db.getEvents({ limit: 2, offset: 2 });
    expect(page1.events).toHaveLength(2);
    expect(page2.events).toHaveLength(2);
    expect(page1.total).toBe(5);
    expect(page1.hasMore).toBe(true);
  });

  it('getEvents returns hasMore=false on last page', async () => {
    await db.track('evt');
    const { hasMore } = await db.getEvents({ limit: 10, offset: 0 });
    expect(hasMore).toBe(false);
  });

  it('identify tracks identity event', async () => {
    await db.identify('user-123', { plan: 'pro' });
    const { events } = await db.getEvents({ type: 'identity' });
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({ userId: 'user-123', plan: 'pro' });
  });

  // ── getStats ───────────────────────────────────────────────────────────────

  it('getStats returns zero counts for empty DB', async () => {
    const stats = await db.getStats();
    expect(stats.totalEvents).toBe(0);
    expect(stats.byType).toEqual({});
  });

  it('getStats counts byType correctly', async () => {
    await db.track('llm.complete');
    await db.track('llm.complete');
    await db.track('embeddings.embed');
    const stats = await db.getStats();
    expect(stats.totalEvents).toBe(3);
    expect(stats.byType['llm.complete']).toBe(2);
    expect(stats.byType['embeddings.embed']).toBe(1);
  });

  it('getStats bySource uses context product', async () => {
    await db.track('evt');
    const stats = await db.getStats();
    expect(stats.bySource['test']).toBe(1);
  });

  // ── getDailyStats ──────────────────────────────────────────────────────────

  it('getDailyStats groups events by day', async () => {
    await db.track('llm.complete', { totalTokens: 50 });
    await db.track('llm.complete', { totalTokens: 100 });
    const rows = await db.getDailyStats({ type: 'llm.complete', groupBy: 'day' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metrics?.totalTokens).toBe(150);
  });

  it('getDailyStats respects groupBy=hour format', async () => {
    await db.track('evt');
    const rows = await db.getDailyStats({ groupBy: 'hour' });
    expect(rows).toHaveLength(1);
    // hour format: YYYY-MM-DDTHH:00
    expect(rows[0]?.date).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:00$/);
  });

  it('getDailyStats returns empty array for no matching events', async () => {
    await db.track('evt');
    const rows = await db.getDailyStats({ type: 'nonexistent' });
    expect(rows).toHaveLength(0);
  });

  it('getDailyStats breakdownBy splits by payload field', async () => {
    await db.track('llm.complete', { model: 'gpt-4', totalTokens: 100 });
    await db.track('llm.complete', { model: 'gpt-3.5', totalTokens: 50 });
    const rows = await db.getDailyStats({ type: 'llm.complete', breakdownBy: 'payload.model' });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const models = rows.map((r) => r.breakdown);
    expect(models).toContain('gpt-4');
    expect(models).toContain('gpt-3.5');
  });

  // ── source attribution ─────────────────────────────────────────────────────

  it('getSource returns context product/version', () => {
    expect(db.getSource()).toEqual({ product: 'test', version: '1.0.0' });
  });

  it('setSource updates context', () => {
    db.setSource({ product: 'updated', version: '2.0.0' });
    expect(db.getSource()).toEqual({ product: 'updated', version: '2.0.0' });
  });

  // ── lifecycle ──────────────────────────────────────────────────────────────

  it('flush resolves without error (synchronous adapter)', async () => {
    await expect(db.flush()).resolves.toBeUndefined();
  });

  it('close is idempotent', () => {
    db.close();
    expect(() => db.close()).not.toThrow();
  });

  it('dispose delegates to close', () => {
    expect(() => db.dispose()).not.toThrow();
  });

  // case: S-054.10
  it('keeps analytics events readable across a platform state restart cycle', async () => {
    const projectRoot = join(tmpDir, 'project');
    const kbHome = join(tmpDir, 'kb-home');
    const previousKbHome = process.env.KB_HOME;
    process.env.KB_HOME = kbHome;

    try {
      const firstStart = new SQLiteAnalytics({ workspace: { cwd: projectRoot } });
      const databasePath = resolveRuntimeStatePath(projectRoot, ['analytics', 'analytics.sqlite']);
      expect(firstStart.getSource()).toEqual({ product: 'unknown', version: '0.0.0' });
      await firstStart.track('journey.restart-check', { check: true });
      firstStart.close();

      const restarted = new SQLiteAnalytics({ workspace: { cwd: projectRoot } });
      const { events } = await restarted.getEvents({ type: 'journey.restart-check' });
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toEqual({ check: true });
      expect(databasePath).toContain(join(kbHome, 'state'));
      restarted.close();
    } finally {
      if (previousKbHome === undefined) {
        delete process.env.KB_HOME;
      } else {
        process.env.KB_HOME = previousKbHome;
      }
    }
  });

  it('reports a corrupt analytics file as a typed actionable adapter error', () => {
    const databasePath = join(tmpDir, 'corrupt.sqlite');
    writeFileSync(databasePath, 'not a sqlite database');

    let thrown: unknown;
    try {
      new SQLiteAnalytics({ dbPath: databasePath });
    } catch (error) {
      thrown = error;
    }

    const envelope = toErrorEnvelope(thrown);
    expect(envelope.code).toBe('KB_HOST_ADAPTER_UNAVAILABLE');
    expect(envelope.message).toContain(databasePath);
    expect(envelope.hint).toContain('kb-create stop --platform-root "$PLATFORM_ROOT"');
    expect(envelope.hint).toContain('kb-create start --platform-root "$PLATFORM_ROOT"');
  });

  // ── hardening regressions ──────────────────────────────────────────────────

  it('sets busy_timeout = 5000 before journal_mode = WAL', () => {
    const pragmaCalls: string[] = [];
    const originalPragma = Database.prototype.pragma;
    const spy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      pragmaCalls.push(source);
      return originalPragma.call(this, source, options);
    });
    const adapter = new SQLiteAnalytics({ dbPath: join(tmpDir, 'pragma-order.sqlite') });
    try {
      const busyIdx = pragmaCalls.findIndex((p) => p.includes('busy_timeout = 5000'));
      const walIdx = pragmaCalls.findIndex((p) => p.includes('journal_mode = WAL'));
      expect(busyIdx).toBeGreaterThanOrEqual(0);
      expect(walIdx).toBeGreaterThan(busyIdx);
    } finally {
      adapter.close();
      spy.mockRestore();
    }
  });

  it('does not register SIGINT or SIGTERM listeners', () => {
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');
    const beforeExit = process.listenerCount('exit');
    const adapter = new SQLiteAnalytics({ dbPath: join(tmpDir, 'signals.sqlite') });
    try {
      expect(process.listenerCount('SIGINT')).toBe(beforeSigint);
      expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm);
      expect(process.listenerCount('exit')).toBe(beforeExit + 1);
    } finally {
      adapter.close();
      expect(process.listenerCount('exit')).toBe(beforeExit);
    }
  });

  it('closes DB handle and removes exit listener even if WAL checkpoint throws', () => {
    const beforeExit = process.listenerCount('exit');
    const adapter = new SQLiteAnalytics({ dbPath: join(tmpDir, 'checkpoint-fail.sqlite') });
    const closeSpy = vi.spyOn(Database.prototype, 'close');
    const originalPragma = Database.prototype.pragma;
    const pragmaSpy = vi.spyOn(Database.prototype, 'pragma').mockImplementation(function (this: Database.Database, source: string, options?: Database.PragmaOptions) {
      if (source.includes('wal_checkpoint')) {
        throw new Error('checkpoint failed');
      }
      return originalPragma.call(this, source, options);
    });

    try {
      expect(() => adapter.dispose()).not.toThrow();
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(process.listenerCount('exit')).toBe(beforeExit);
    } finally {
      pragmaSpy.mockRestore();
      closeSpy.mockRestore();
    }
  });

  it('rejects NaN, Infinity, negative, and non-integer limit/offset in getEvents()', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, 1.5]) {
      await expect(db.getEvents({ limit: bad })).rejects.toThrow(RangeError);
      await expect(db.getEvents({ offset: bad })).rejects.toThrow(RangeError);
    }
    await db.track('evt');
    const empty = await db.getEvents({ limit: 0 });
    expect(empty.events).toEqual([]);
    expect(empty.total).toBe(1);
    expect(empty.hasMore).toBe(true);
  });

  it('survives corrupt JSON in ctx and payload columns without crashing getEvents()', async () => {
    const databasePath = join(tmpDir, 'corrupt-json.sqlite');
    const adapter = new SQLiteAnalytics({ dbPath: databasePath });
    try {
      await adapter.track('valid.event', { ok: true });
      const raw = new Database(databasePath);
      raw.prepare(
        `INSERT INTO events (id, schema, type, ts, ingest_ts, product, version, ctx, payload)
         VALUES (?, 'kb.v1', 'corrupt.event', ?, ?, 'test', '1.0.0', ?, ?)`,
      ).run('corrupt-1', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{bad-ctx', '{bad-payload');
      raw.close();

      const res = await adapter.getEvents();
      expect(res.total).toBe(2);
      const corrupt = res.events.find((e) => e.id === 'corrupt-1');
      expect(corrupt?.ctx).toBeUndefined();
      expect(corrupt?.payload).toBeUndefined();
      const valid = res.events.find((e) => e.type === 'valid.event');
      expect(valid?.payload).toEqual({ ok: true });
    } finally {
      adapter.close();
    }
  });

  it('breaks identical timestamps deterministically by id DESC', async () => {
    const databasePath = join(tmpDir, 'tie-break.sqlite');
    const adapter = new SQLiteAnalytics({ dbPath: databasePath });
    try {
      const raw = new Database(databasePath);
      const insert = raw.prepare(
        `INSERT INTO events (id, schema, type, ts, ingest_ts, product, version)
         VALUES (?, 'kb.v1', 'tie', '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z', 'test', '1.0.0')`,
      );
      insert.run('id-a');
      insert.run('id-c');
      insert.run('id-b');
      raw.close();

      const res = await adapter.getEvents({ type: 'tie' });
      expect(res.events.map((e) => e.id)).toEqual(['id-c', 'id-b', 'id-a']);
    } finally {
      adapter.close();
    }
  });

  it('reuses cached prepared statement across track() calls', async () => {
    const prepareSpy = vi.spyOn(Database.prototype, 'prepare');
    const adapter = new SQLiteAnalytics({ dbPath: join(tmpDir, 'cached-stmt.sqlite') });
    try {
      prepareSpy.mockClear();
      await adapter.track('evt-1', { n: 1 });
      await adapter.track('evt-2', { n: 2 });
      await adapter.track('evt-3', { n: 3 });
      expect(prepareSpy).not.toHaveBeenCalled();
    } finally {
      adapter.close();
      prepareSpy.mockRestore();
    }
  });

  it('syncs manifest version to 2.123.0', () => {
    expect(manifest.version).toBe('2.123.0');
  });
});
