import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { QualitySnapshotStore } from '../../src/core/index.js';
import historyCmd from '../../src/cli/commands/history.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

function baseDimensions(score: number, grade: 'A' | 'B' | 'C') {
  return {
    architecture: { score, grade, details: [] },
    typescript: { score, grade, details: [] },
    deadCode: { score, grade, details: [] },
    depHygiene: { score, grade, details: [] },
    testCoverage: { score, grade, details: [] },
  };
}

describe('quality:history', () => {
  it('informs user when no snapshots exist', async () => {
    ws = createTempWorkspace('kb-quality-history-empty-');
    const { ui, captured } = createCapturedUI();

    const res = await historyCmd.execute(
      createMockContext({ ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: {} }),
    );

    expect(res).toEqual({});
    expect(captured.success.some((entry) => entry.message.includes('No snapshots yet'))).toBe(true);
  });

  it('returns recent snapshots reversed with computed delta in JSON mode', async () => {
    ws = createTempWorkspace('kb-quality-history-full-');
    const store = new QualitySnapshotStore(ws.rootDir);
    store.save({
      score: 70,
      grade: 'C',
      dimensions: baseDimensions(70, 'C'),
      git: { commit: '1111111', branch: 'main', message: 'older' },
      counters: { layeringViolations: 2, anyCount: 5, tsIgnoreCount: 0, unusedFiles: 1, unusedDeps: 0, avgInstability: 0.4 },
    });
    const latest = store.save({
      score: 85,
      grade: 'B',
      dimensions: baseDimensions(85, 'B'),
      git: { commit: '2222222', branch: 'main', message: 'latest' },
      counters: { layeringViolations: 0, anyCount: 2, tsIgnoreCount: 0, unusedFiles: 0, unusedDeps: 0, avgInstability: 0.3 },
    });

    const res = await historyCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { json: true, limit: 1 } }),
    );

    expect(res).toEqual({
      snapshots: [latest],
      latest,
      delta: {
        score: 15,
        layeringViolations: -2,
        anyCount: -3,
        tsIgnoreCount: 0,
        unusedFiles: -1,
        unusedDeps: 0,
        avgInstability: -0.1,
      },
    });
  });
});
