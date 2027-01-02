import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mockCache } from '@kb-labs/sdk/testing';
import {
  clearLimitsCacheForTests,
  computeEffectiveLimits,
  getAgentLimits,
  getAgentLimitsAsync,
  parseAgyUsageOutput,
  refreshBackendLimits,
} from '../../src/backends/limits.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-limits-test-'));
  tempDirs.push(dir);
  return dir;
}

function writeExecutable(dir: string, name: string, source: string): string {
  const file = join(dir, name);
  writeFileSync(file, source, 'utf8');
  chmodSync(file, 0o755);
  return file;
}

afterEach(() => {
  clearLimitsCacheForTests();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Usage Limits contract & AgyUsageLimitsProvider', () => {
  it('strictly parses TSV output preserving trailing empty reset columns, CRLF, and duplicates', () => {
    const stdout = [
      'Gemini Models\tWeekly Limit Remaining\t40%\t2027-01-02T10:04:04Z\r',
      'Gemini Models\tFive Hour Limit Remaining\t96%\t2027-01-01T04:59:13Z\r',
      'Gemini Models\tWeekly Limit Remaining\t10%\t2027-01-02T10:04:04Z\r', // duplicate ignored
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
      'Claude and GPT models\tFive Hour Limit Remaining\t0%\t',
      'bad-row-no-tabs',
    ].join('\n');

    const snapshots = parseAgyUsageOutput(stdout, '2027-01-01T04:00:00Z');
    expect(snapshots).toHaveLength(2);
    const gemini = snapshots.find((s) => s.modelGroup === 'gemini')!;
    expect(gemini.status).toBe('partial');
    expect(gemini.enforcement).toBe('advisory');
    expect(gemini.windows).toEqual([
      {
        id: 'weekly',
        metric: 'provider-capacity',
        period: 'unknown',
        durationSeconds: 604800,
        resetAt: '2027-01-02T10:04:04Z',
        balance: { kind: 'percentage', remainingPercent: 40 },
      },
      {
        id: 'five-hour',
        metric: 'provider-capacity',
        period: 'unknown',
        durationSeconds: 18000,
        resetAt: '2027-01-01T04:59:13Z',
        balance: { kind: 'percentage', remainingPercent: 96 },
      },
    ]);

    const claude = snapshots.find((s) => s.modelGroup === 'claude-gpt')!;
    expect(claude.windows[0]?.resetAt).toBeUndefined();
    expect(claude.windows[1]?.balance).toEqual({ kind: 'percentage', remainingPercent: 0 });
  });

  it('computes effective bottleneck by model group and exhausted retryAt', () => {
    const snapshots = parseAgyUsageOutput([
      'Gemini Models\tWeekly Limit Remaining\t18%\t2027-01-02T10:04:04Z',
      'Gemini Models\tFive Hour Limit Remaining\t92%\t2027-01-01T05:00:00Z',
      'Claude and GPT models\tWeekly Limit Remaining\t0%\t2027-01-03T00:00:00Z',
      'Claude and GPT models\tFive Hour Limit Remaining\t0%\t2027-01-01T08:00:00Z',
    ].join('\n'));

    const geminiEffective = computeEffectiveLimits(snapshots, { backendId: 'agy', modelId: 'gemini-4-neon-high' });
    expect(geminiEffective.state).toBe('available');
    expect(geminiEffective.bottlenecks).toEqual([
      expect.objectContaining({ windowId: 'weekly', modelGroup: 'gemini', remainingPercent: 18 }),
    ]);

    const claudeEffective = computeEffectiveLimits(snapshots, { backendId: 'agy', modelId: 'claude-opus-5-5-medium' });
    expect(claudeEffective.state).toBe('exhausted');
    expect(claudeEffective.retryAt).toBe('2027-01-03T00:00:00.000Z');

    // When modelId is omitted for AGY, distinct model groups must NOT be pooled together.
    const agyNoModel = computeEffectiveLimits(snapshots, { backendId: 'agy' });
    expect(agyNoModel.state).toBe('unknown');

    // When backendId is omitted, runner-scoped snapshots must not mark overall state exhausted.
    const noBackend = computeEffectiveLimits(snapshots, {});
    expect(noBackend.state).toBe('unknown');
  });

  it('never spawns on GET, deduplicates concurrent refresh, isolates scopes, and fails closed in secured mode', async () => {
    const dir = makeTempDir();
    const countFile = join(dir, 'count.txt');
    const mockBin = writeExecutable(dir, 'mock-agy-usage', `#!/usr/bin/env node
const fs = require('node:fs');
const prev = fs.existsSync(${JSON.stringify(countFile)}) ? Number(fs.readFileSync(${JSON.stringify(countFile)}, 'utf8')) : 0;
fs.writeFileSync(${JSON.stringify(countFile)}, String(prev + 1), 'utf8');
setTimeout(() => {
  console.log('Gemini Models\\tWeekly Limit Remaining\\t55%\\t2027-01-02T10:00:00Z');
}, 60);
`);

    const ctxA = {
      securedMode: false,
      config: { agy: { binaryPath: mockBin } },
      backendId: 'agy' as const,
      modelId: 'gemini-4-neon-high',
      scopeKey: 'local:proj-a:user-1',
    };

    // GET spawns zero subprocesses.
    const initial = getAgentLimits(ctxA);
    expect(initial.snapshots[0]?.code).toBe('limits_not_checked');
    expect(() => readFileSync(countFile)).toThrow();

    // Concurrent refreshes share one single-flight probe.
    const [r1, r2] = await Promise.all([
      refreshBackendLimits(ctxA, 'agy'),
      refreshBackendLimits(ctxA, 'agy'),
    ]);
    expect(r1.effective.state).toBe('available');
    expect(r2.effective.bottlenecks[0]?.remainingPercent).toBe(55);
    expect(readFileSync(countFile, 'utf8')).toBe('1');

    // Different project scope does not share cached snapshot.
    const ctxB = { ...ctxA, scopeKey: 'local:proj-b:user-1' };
    expect(getAgentLimits(ctxB).snapshots[0]?.code).toBe('limits_not_checked');

    // Secured mode returns empty/denied without probing.
    const securedGet = getAgentLimits({ ...ctxA, securedMode: true });
    expect(securedGet.snapshots).toEqual([]);
    const securedRefresh = await refreshBackendLimits({ ...ctxA, securedMode: true }, 'agy');
    expect(securedRefresh.snapshots[0]?.code).toBe('KB_AUTH_FORBIDDEN');
    expect(readFileSync(countFile, 'utf8')).toBe('1');
  });

  it('persists snapshots in shared ICache across worker L1 resets and blocks securedMode reads', async () => {
    const dir = makeTempDir();
    const countFile = join(dir, 'count.txt');
    const mockBin = writeExecutable(
      dir,
      'mock-agy-l2',
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        `const cf = ${JSON.stringify(countFile)};`,
        'const prev = fs.existsSync(cf) ? Number(fs.readFileSync(cf, "utf8")) : 0;',
        'fs.writeFileSync(cf, String(prev + 1), "utf8");',
        'process.stdout.write("Gemini\\tFive Hour\\t77%\\t2027-01-02T00:00:00Z\\n");',
      ].join('\n'),
    );
    const sharedCache = mockCache();
    const writtenKeys: string[] = [];
    const origSet = sharedCache.set.bind(sharedCache);
    sharedCache.set = (async <T>(key: string, value: T, ttl?: number) => {
      writtenKeys.push(key);
      return origSet(key, value, ttl);
    }) as typeof sharedCache.set;
    const ctx = {
      securedMode: false,
      config: { agy: { binaryPath: mockBin } },
      backendId: 'agy' as const,
      modelId: 'gemini-4-neon-high',
      scopeKey: 'local:proj-l2:user-1',
      cache: sharedCache,
    };

    const refreshed = await refreshBackendLimits(ctx, 'agy');
    expect(refreshed.effective.state).toBe('available');
    expect(writtenKeys.length).toBeGreaterThan(0);
    expect(writtenKeys.every((k) => k.startsWith('agent:'))).toBe(true);
    expect(readFileSync(countFile, 'utf8')).toBe('1');

    // Simulate a fresh worker process (empty L1 Map) reading from shared L2 ICache.
    clearLimitsCacheForTests();
    const hydrated = await getAgentLimitsAsync(ctx);
    expect(hydrated.effective.state).toBe('available');
    expect(hydrated.effective.bottlenecks[0]?.remainingPercent).toBe(77);
    expect(readFileSync(countFile, 'utf8')).toBe('1');

    // Secured mode MUST fail closed even with a populated L2 cache.
    const secured = await getAgentLimitsAsync({ ...ctx, securedMode: true });
    expect(secured.snapshots).toEqual([]);
    expect(secured.effective.state).toBe('unknown');
  });
});
