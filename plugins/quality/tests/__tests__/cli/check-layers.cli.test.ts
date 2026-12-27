import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import checkLayersCommand from '../../../src/cli/commands/check-layers.js';
import { createTempWorkspace, type TempWorkspace } from '../../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:check-layers', () => {
  // case: S-203.1
  it('returns the same typed failure with structured diagnostics in JSON and human modes', async () => {
    ws = createTempWorkspace('kb-quality-check-layers-');
    ws.addPackage({
      relDir: 'core/runtime',
      name: '@kb-labs/core-runtime',
      files: {
        'src/cli.ts': "import '@kb-labs/studio';\nexport const value = 1;\n",
      },
    });
    ws.addPackage({
      relDir: 'studio/app',
      name: '@kb-labs/studio',
      files: {
        'src/index.ts': 'export const studio = true;\n',
      },
    });

    const jsonResult = await checkLayersCommand.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { json: true } }),
    );
    const humanResult = await checkLayersCommand.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: {} }),
    );

    expect(jsonResult).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        hint: 'Review the reported imports, then rerun `kb quality check layers run`.',
        diagnostics: [{
          code: 'KB_QUALITY_LAYERING_VIOLATION',
          severity: 'error',
          path: expect.stringContaining('src/cli.ts'),
        }],
      },
    });
    expect(humanResult).toEqual(jsonResult);
    expect(jsonResult).not.toHaveProperty('result');
  });
});
