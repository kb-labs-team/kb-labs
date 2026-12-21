import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteAnalytics } from './index.js';

describe('S-385.2 SQLiteAnalytics SQL identifier and dot-path safety', () => {
  let tmpDir: string;
  let analytics: SQLiteAnalytics;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kb-s385-analytics-'));
    analytics = new SQLiteAnalytics({
      dbPath: join(tmpDir, 'analytics.sqlite'),
      context: {
        source: { product: 'test', version: '1.0.0' },
        runId: 'run-s385',
      },
    });
  });

  afterEach(() => {
    analytics.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // case: S-385.2
  it('supports valid nested JSON dot-paths and safe custom metric identifiers', async () => {
    await analytics.track('llm.completion.completed', {
      meta: { provider: 'acme' },
      customScore: 42,
    });

    const rows = await analytics.getDailyStats({
      type: 'llm.completion.completed',
      breakdownBy: 'payload.meta.provider',
      metrics: ['customScore'],
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]?.breakdown).toBe('acme');
    expect(rows[0]?.metrics?.customScore).toBe(42);
  });

  // case: S-385.2
  it('rejects SQL injection payloads in breakdownBy and metrics', async () => {
    for (const payload of [
      "a') OR 1=1--",
      "payload.a') OR 1=1--",
      'payload.model; DROP TABLE events;--',
      'payload.model/*comment*/',
      'type) UNION SELECT 1--',
      'unknown_col.field',
      '__proto__.polluted',
      'a.b.c.d.e.f.g.h.i',
      `payload.${'x'.repeat(65)}`,
    ]) {
      await expect(
        analytics.getDailyStats({ breakdownBy: payload }),
      ).rejects.toThrow(/Invalid breakdownBy/);
    }

    for (const metric of [
      "totalTokens') + 1 as x --",
      'metric; DROP TABLE events;--',
      'nested.metric',
      'x'.repeat(65),
    ]) {
      await expect(
        analytics.getDailyStats({ metrics: [metric] }),
      ).rejects.toThrow(/Invalid metric identifier/);
    }
  });
});
