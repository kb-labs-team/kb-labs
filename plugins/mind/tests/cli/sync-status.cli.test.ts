import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { resolveMindConfig } from '../../src/contracts/index.js';
import { createMind } from '../../src/core/index.js';
import { makeTestWorkspace } from '../../src/core/testing.js';
import syncStatusCommand from '../../src/cli/commands/sync-status.js';

describe('@kb-labs/mind sync-status CLI command', () => {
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

  // audit: mind sync-status returns manifest metrics in json mode and prints summary in text mode
  it('reports real sync health metrics in json mode and formats summary in text mode', async () => {
    const ws = makeTestWorkspace({
      'src/auth.ts': 'export function verify() { return true; }',
    });
    tempDirs.push(ws.cwd);

    const mind = createMind(ws.services, resolveMindConfig({}), { cwd: ws.cwd, now: () => 2_000 });
    await mind.index({ indexId: 'code', scope: 'src/' });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const jsonResult = await syncStatusCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: true },
    });

    expect(jsonResult).toMatchObject({
      indexId: 'code',
      documents: 1,
      chunks: expect.any(Number),
      stale: false,
    });
    expect(ctx.ui.success).not.toHaveBeenCalled();

    const textResult = await syncStatusCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', json: false },
    });

    expect(textResult).toEqual({});
    expect(ctx.ui.success).toHaveBeenCalledWith(
      expect.stringMatching(/^"code": 1 doc\(s\), \d+ chunk\(s\)/),
    );
  });
});
