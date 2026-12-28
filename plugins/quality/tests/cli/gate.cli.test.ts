import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { QualitySnapshotStore } from '../../src/core/index.js';
import gateCmd from '../../src/cli/commands/gate.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:gate', () => {
  it('passes when no new violations exceed snapshot baseline and fails in strict mode', async () => {
    ws = createTempWorkspace('kb-quality-gate-');
    ws.addPackage({
      relDir: 'core/core',
      name: '@kb-labs/core',
      files: { 'src/a.ts': "import '@kb-labs/studio';\nexport const a = 1;\n" },
    });
    ws.addPackage({
      relDir: 'studio/app',
      name: '@kb-labs/studio',
      files: { 'src/index.ts': 'export const studio = true;\n' },
    });

    new QualitySnapshotStore(ws.rootDir).save({
      score: 90,
      grade: 'A',
      dimensions: {
        architecture: { score: 90, grade: 'A', details: [] },
        typescript: { score: 100, grade: 'A', details: [] },
        deadCode: { score: 100, grade: 'A', details: [] },
        depHygiene: { score: 100, grade: 'A', details: [] },
        testCoverage: { score: 100, grade: 'A', details: [] },
      },
      counters: {
        layeringViolations: 1,
        avgInstability: 0,
        anyCount: 0,
        tsIgnoreCount: 0,
        unusedFiles: 0,
        unusedDeps: 0,
      },
      git: { commit: 'abc1234', branch: 'main', message: 'baseline' },
    });

    const passRes = await gateCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    expect(passRes).toMatchObject({ passed: true, current: 1, baseline: 1, newViolations: 0 });

    const strictRes = await gateCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { strict: true } }),
    );
    expect(strictRes).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        diagnostics: [{ code: 'KB_QUALITY_LAYERING_VIOLATION', severity: 'error' }],
      },
    });
  });
});
