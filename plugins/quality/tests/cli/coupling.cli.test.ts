import { afterEach, describe, expect, it } from 'vitest';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { defaultQualityConfig } from '../../src/contracts/index.js';
import couplingCmd from '../../src/cli/commands/coupling.js';
import { createTempWorkspace, withQualityConfig, type TempWorkspace } from '../helpers/temp-workspace.js';

let ws: TempWorkspace | undefined;

afterEach(() => {
  ws?.cleanup();
  ws = undefined;
});

describe('quality:coupling', () => {
  it('returns raw report in JSON mode and sorts/renders packages in human mode', async () => {
    ws = createTempWorkspace('kb-quality-coupling-');
    ws.addPackage({ relDir: 'core/core', name: '@kb-labs/core' });
    ws.addPackage({
      relDir: 'sdk/sdk',
      name: '@kb-labs/sdk',
      dependencies: { '@kb-labs/core': 'workspace:*' },
    });

    await withQualityConfig(
      { ...defaultQualityConfig, thresholds: { ...defaultQualityConfig.thresholds, instability: 0.8 } },
      async () => {
        const jsonResult = await couplingCmd.execute(
          createMockContext({ ui: createCapturedUI().ui, cwd: ws!.rootDir }) as never,
          mockCLIInput({ flags: { json: true, top: 2 } }),
        );
        expect(jsonResult).toMatchObject({
          avgInstability: 0.5,
          packages: expect.arrayContaining([
            { name: '@kb-labs/core', afferent: 1, efferent: 0, instability: 0 },
            { name: '@kb-labs/sdk', afferent: 0, efferent: 1, instability: 1 },
          ]),
        });

        const { ui, captured } = createCapturedUI();
        const humanResult = await couplingCmd.execute(
          createMockContext({ ui, cwd: ws!.rootDir }) as never,
          mockCLIInput({ flags: { sort: 'coupled', top: 2 } }),
        );
        expect(humanResult).toEqual({});
        expect(captured.success.some((entry) => entry.message.includes('avg instability: 0.5'))).toBe(true);
      },
    );
  });
});
