import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { resolveMindConfig } from '../../src/contracts/index.js';
import { createMind } from '../../src/core/index.js';
import { makeTestWorkspace } from '../../src/core/testing.js';
import syncListCommand from '../../src/cli/commands/sync-list.js';

describe('@kb-labs/mind sync-list CLI command', () => {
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

  // audit: mind sync-list warns when an index has no synced documents
  it('warns when the target index is empty', async () => {
    const ws = makeTestWorkspace({});
    tempDirs.push(ws.cwd);

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const result = await syncListCommand.execute(ctx, {
      argv: [],
      flags: { index: 'docs', json: false },
    });

    expect(result).toEqual({ indexId: 'docs', documents: [] });
    expect(ctx.ui.warn).toHaveBeenCalledWith('Index "docs" has no documents.');
  });

  // audit: mind sync-list lists real manifest documents in json and text modes
  it('lists indexed documents with chunk counts', async () => {
    const ws = makeTestWorkspace({
      'src/a.ts': 'export const alpha = 1;',
      'src/b.ts': 'export const beta = 2;',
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

    const jsonResult = await syncListCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: true },
    });
    expect(jsonResult).toMatchObject({
      indexId: 'code',
      documents: expect.arrayContaining([
        expect.objectContaining({ path: 'src/a.ts' }),
        expect.objectContaining({ path: 'src/b.ts' }),
      ]),
    });
    expect(ctx.ui.success).not.toHaveBeenCalled();

    await syncListCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: false },
    });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      '"code" — 2 document(s)',
      expect.objectContaining({
        sections: [
          expect.objectContaining({
            header: 'Documents',
            items: expect.arrayContaining([
              expect.stringContaining('src/a.ts'),
              expect.stringContaining('src/b.ts'),
            ]),
          }),
        ],
      }),
    );
  });
});
