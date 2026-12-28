import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import visualizeCmd from '../../src/cli/commands/visualize.js';
import { createTempWorkspace, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:visualize', () => {
  it('writes DOT edges and returns the dependency graph', async () => {
    ws = createTempWorkspace('kb-quality-visualize-dot-');
    ws.addPackage({ relDir: 'kb-labs-core/packages/core', name: '@kb-labs/core' });
    ws.addPackage({
      relDir: 'kb-labs-app/packages/app',
      name: '@kb-labs/app',
      dependencies: { '@kb-labs/core': 'workspace:*' },
    });

    const { ui, captured } = createCapturedUI();
    const res = await visualizeCmd.execute(
      createMockContext({ ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { dot: true } }) as never,
    );

    expect(res).toMatchObject({ graph: { nodes: expect.any(Map) } });
    expect(captured.writes.some((line) => line.includes('digraph dependencies'))).toBe(true);
    expect(captured.writes.some((line) => line.includes('"_kb-labs_app" -> "_kb-labs_core"'))).toBe(true);
  });

  it('supports stats and reverse dependency modes', async () => {
    ws = createTempWorkspace('kb-quality-visualize-stats-');
    ws.addPackage({ relDir: 'kb-labs-core/packages/core', name: '@kb-labs/core' });
    ws.addPackage({
      relDir: 'kb-labs-app/packages/app',
      name: '@kb-labs/app',
      dependencies: { '@kb-labs/core': 'workspace:*' },
    });

    const statsUi = createCapturedUI();
    await visualizeCmd.execute(
      createMockContext({ ui: statsUi.ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { stats: true } }) as never,
    );
    expect(statsUi.captured.success.some((entry) => entry.message.includes('Graph statistics calculated'))).toBe(true);

    const revUi = createCapturedUI();
    await visualizeCmd.execute(
      createMockContext({ ui: revUi.ui, cwd: ws.rootDir }) as never,
      mockCLIInput({ flags: { reverse: true, package: '@kb-labs/core' } }) as never,
    );
    expect(revUi.captured.success.some((entry) => entry.message.includes('Reverse dependencies found'))).toBe(true);
  });
});
