import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { QualityTrendPoint, TrackBHistoryEntry } from '../../src/contracts/index.js';
import {
  getTrackBHistory,
  joinTrackBHistoryOntoTrends,
  recordTrackBHistory,
} from '../../src/core/index.js';

describe('core/history-store — Track B commit-keyed idempotent upsert, branch filtering, and trend joins', () => {
  // case: S-475.2
  it('fails open when database or commit coordinates are missing without throwing', async () => {
    const sample: TrackBHistoryEntry = {
      branch: 'main',
      commitSha: 'aaaa1111bbbb2222',
      timestamp: '2026-12-29T10:00:00.000Z',
      prodLines: 100,
      testLines: 50,
      filesOverBudget: 1,
      debtRemaining: 2,
      violationsTotal: 3,
      standardsBreached: 1,
    };

    await expect(recordTrackBHistory(undefined, sample)).resolves.toBeUndefined();
    const db = createInMemoryDocumentDatabase();
    await recordTrackBHistory(db, { ...sample, commitSha: '' });
    await recordTrackBHistory(db, { ...sample, branch: '' });

    expect(await getTrackBHistory(undefined, { branch: 'main' })).toEqual({
      branch: 'main',
      entries: [],
    });
    expect((await getTrackBHistory(db)).entries).toEqual([]);
  });

  // case: S-475.2
  it('upserts idempotently by (branch, commitSha) and filters history by branch and limit', async () => {
    const db = createInMemoryDocumentDatabase();

    await recordTrackBHistory(db, {
      branch: 'main',
      commitSha: '1111111aaaa',
      timestamp: '2026-12-28T10:00:00.000Z',
      prodLines: 120,
      testLines: 40,
      filesOverBudget: 2,
      debtRemaining: 4,
      violationsTotal: 5,
      standardsBreached: 1,
    });

    // Re-recording the same (branch, commitSha) updates metrics in place with zero duplicate rows
    await recordTrackBHistory(db, {
      branch: 'main',
      commitSha: '1111111aaaa',
      timestamp: '2026-12-28T11:00:00.000Z',
      prodLines: 120,
      testLines: 40,
      filesOverBudget: 1,
      debtRemaining: 2,
      violationsTotal: 2,
      standardsBreached: 0,
    });

    await recordTrackBHistory(db, {
      branch: 'main',
      commitSha: '2222222bbbb',
      timestamp: '2026-12-29T12:00:00.000Z',
      prodLines: 135,
      testLines: 55,
      filesOverBudget: 0,
      debtRemaining: 1,
      violationsTotal: 1,
      standardsBreached: 0,
    });

    await recordTrackBHistory(db, {
      branch: 'codex/feat',
      commitSha: '3333333cccc',
      timestamp: '2026-12-29T13:00:00.000Z',
      prodLines: 140,
      testLines: 60,
      filesOverBudget: 0,
      debtRemaining: 0,
      violationsTotal: 0,
      standardsBreached: 0,
    });

    const mainHistory = await getTrackBHistory(db, { branch: 'main' });
    expect(mainHistory.branch).toBe('main');
    expect(mainHistory.entries).toHaveLength(2);
    expect(mainHistory.entries[0]).toMatchObject({ commitSha: '2222222bbbb', debtRemaining: 1 });
    expect(mainHistory.entries[1]).toMatchObject({ commitSha: '1111111aaaa', debtRemaining: 2, standardsBreached: 0 });

    const limited = await getTrackBHistory(db, { limit: 1 });
    expect(limited.entries).toHaveLength(1);
    expect(limited.entries[0]?.commitSha).toBe('3333333cccc');
  });

  // case: S-475.2
  it('joins Track B debt and violation counts onto trend points by full/short SHA and currentHead fallback', () => {
    const trends: QualityTrendPoint[] = [
      { commitSha: '0000000ffff', timestamp: 't0', label: 'l0', prodLines: 80, testLines: 20, filesOverBudget: 0, debtRemaining: null, violationsTotal: null },
      { commitSha: '1111111', timestamp: 't1', label: 'l1', prodLines: 100, testLines: 30, filesOverBudget: 1, debtRemaining: null, violationsTotal: null },
      { commitSha: '9999999head', timestamp: 't2', label: 'l2', prodLines: 110, testLines: 35, filesOverBudget: 0, debtRemaining: null, violationsTotal: null },
    ];
    const history: TrackBHistoryEntry[] = [
      {
        branch: 'main',
        commitSha: '1111111aaaa',
        timestamp: 't1',
        prodLines: 100,
        testLines: 30,
        filesOverBudget: 1,
        debtRemaining: 3,
        violationsTotal: 4,
        standardsBreached: 1,
      },
    ];

    const joined = joinTrackBHistoryOntoTrends(trends, history, {
      commitSha: '9999999head',
      debtRemaining: 1,
      violationsTotal: 1,
    });

    expect(joined[0]).toMatchObject({ debtRemaining: null, violationsTotal: null });
    expect(joined[1]).toMatchObject({ debtRemaining: 3, violationsTotal: 4 });
    expect(joined[2]).toMatchObject({ debtRemaining: 1, violationsTotal: 1 });
  });
});
