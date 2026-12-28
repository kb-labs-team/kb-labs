import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import cyclesCmd from '../../src/cli/commands/cycles.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:cycles', () => {
  it('returns empty cycles array and success message when graph is acyclic', async () => {
    ws = createTempWorkspace('kb-quality-cycles-ok-');
    ws.addPackage({ relDir: 'kb-labs-core/packages/a', name: '@kb-labs/a' });
    ws.addPackage({
      relDir: 'kb-labs-core/packages/b',
      name: '@kb-labs/b',
      dependencies: { '@kb-labs/a': 'workspace:*' },
    });

    const { ui, captured } = createCapturedUI();
    const result = await cyclesCmd.execute(
      createMockContext({ ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: {} }) as never,
    );

    expect(result).toEqual({ cycles: [] });
    expect(captured.success.some((entry) => entry.message.includes('No circular dependencies found'))).toBe(true);
  });

  it('returns typed failure with diagnostics when cycles exist', async () => {
    ws = createTempWorkspace('kb-quality-cycles-fail-');
    ws.addPackage({
      relDir: 'kb-labs-core/packages/a',
      name: '@kb-labs/a',
      dependencies: { '@kb-labs/b': 'workspace:*' },
    });
    ws.addPackage({
      relDir: 'kb-labs-core/packages/b',
      name: '@kb-labs/b',
      dependencies: { '@kb-labs/a': 'workspace:*' },
    });

    const result = await cyclesCmd.execute(
      createMockContext({ ui: createCapturedUI().ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { json: true } }) as never,
    );

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: 'Circular dependencies found',
        diagnostics: [
          expect.objectContaining({
            code: 'KB_QUALITY_DEPENDENCY_CYCLE',
            severity: 'error',
            message: expect.stringContaining('@kb-labs/a'),
          }),
        ],
      },
    });
  });
});
