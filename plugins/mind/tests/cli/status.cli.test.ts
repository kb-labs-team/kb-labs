import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { resolveMindConfig } from '../../src/contracts/index.js';
import { createMind } from '../../src/core/index.js';
import { makeTestWorkspace } from '../../src/core/testing.js';
import statusCommand from '../../src/cli/commands/status.js';

describe('@kb-labs/mind status CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // audit: mind status reports real indexed document and chunk counts via buildMind
  it('returns real index summary in json mode and renders formatted output in text mode', async () => {
    const ws = makeTestWorkspace({
      'src/service.ts': 'export class UserService { find(id: string) { return id; } }',
    });
    tempDirs.push(ws.cwd);

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 1_000 });
    await mind.index({ indexId: 'code', scope: 'src/' });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const jsonResult = await statusCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: true },
    });

    expect(jsonResult).toMatchObject({
      healthy: true,
      indexes: [
        expect.objectContaining({
          indexId: 'code',
          documents: 1,
        }),
      ],
    });
    expect(ctx.ui.success).not.toHaveBeenCalled();

    await statusCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: false },
    });

    expect(ctx.ui.success).toHaveBeenCalledWith(
      'Mind indexes',
      expect.objectContaining({
        sections: [
          expect.objectContaining({
            header: '1 index(es)',
            items: [expect.stringContaining('code')],
          }),
        ],
      }),
    );
  });
});
