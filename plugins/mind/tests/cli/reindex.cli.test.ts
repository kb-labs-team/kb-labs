import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { makeTestWorkspace } from '../../src/core/testing.js';
import reindexCommand from '../../src/cli/commands/reindex.js';

describe('@kb-labs/mind reindex CLI command', () => {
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

  // audit: mind reindex rebuilds index from real disk files via buildMind and reports counts
  it('rebuilds the index from workspace files in json and text modes', async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function authenticate(user: string) { return user.length > 0; }',
      'src/cart.ts': 'export function addItem(items: string[], id: string) { return [...items, id]; }',
    });
    tempDirs.push(ws.cwd);

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const jsonResult = await reindexCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', full: true, json: true },
    });

    expect(jsonResult).toMatchObject({
      indexId: 'code',
      filesIndexed: 2,
      chunks: expect.any(Number),
      durationMs: expect.any(Number),
    });
    expect(await ws.services.vectorStore.count('mind:code')).toBeGreaterThan(0);
    expect(ctx.ui.success).not.toHaveBeenCalled();

    const newFile = join(ws.cwd, 'src/orders.ts');
    mkdirSync(dirname(newFile), { recursive: true });
    writeFileSync(newFile, 'export function createOrder(id: string) { return { id }; }', 'utf8');

    const textResult = await reindexCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', full: true, json: false },
    });

    expect(textResult).toMatchObject({ indexId: 'code', filesIndexed: 3 });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      expect.stringMatching(/^Reindexed "code": 3 file\(s\), \d+ chunk\(s\) \(\d+ms\)$/),
    );
  });
});
