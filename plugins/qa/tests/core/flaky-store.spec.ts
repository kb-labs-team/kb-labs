import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FlakySnapshotStore,
  analyzeFlakyCases,
  buildCaseTimeline,
  caseKeyOf,
} from '../../src/core/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('FlakySnapshotStore & flaky scoring', () => {
  it('enforces maxHistoryEntries pruning and computes transitions and streaks accurately', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'qa-flaky-store-'));
    tempDirs.push(cwd);

    const store = new FlakySnapshotStore(cwd, 2);
    expect(
      caseKeyOf({ suite: 'studio', spec: 'qa.spec.ts', testId: 'T1' }),
    ).toBe('studio/qa.spec.ts#T1');

    const snap1 = store.saveE2eFlaky(
      [
        {
          suite: 'studio',
          spec: 'qa.spec.ts',
          testId: 'T1',
          title: 'opens QA',
          outcome: 'passed',
          attempts: [{ status: 'passed', retry: 0, durationMs: 400 }],
        },
      ],
      400,
    );
    const snap2 = store.saveE2eFlaky(
      [
        {
          suite: 'studio',
          spec: 'qa.spec.ts',
          testId: 'T1',
          title: 'opens QA',
          outcome: 'failed',
          attempts: [{ status: 'failed', retry: 0, durationMs: 800, errorCategory: 'assertion-race' }],
        },
      ],
      800,
    );
    const snap3 = store.saveE2eFlaky(
      [
        {
          suite: 'studio',
          spec: 'qa.spec.ts',
          testId: 'T1',
          title: 'opens QA',
          outcome: 'passed',
          attempts: [{ status: 'passed', retry: 0, durationMs: 410 }],
        },
      ],
      410,
    );

    expect(snap1.id).toBeTruthy();
    const loaded = store.loadE2eFlakyHistory();
    expect(loaded).toHaveLength(2);
    expect(loaded.map((s) => s.id)).toEqual([snap2.id, snap3.id]);
    expect(store.latestE2eFlaky()?.id).toBe(snap3.id);

    const timeline = buildCaseTimeline(loaded, 'studio/qa.spec.ts#T1');
    expect(timeline?.flakyScore).toBeGreaterThan(0);
    expect(timeline?.currentStreak).toEqual({ status: 'passing', count: 1 });

    const overview = analyzeFlakyCases(loaded, 20);
    expect(overview.flakyCases).toBe(1);
    expect(overview.top[0]?.case).toBe('studio/qa.spec.ts#T1');
  });
});
