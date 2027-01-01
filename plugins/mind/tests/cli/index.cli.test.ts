import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestContext } from '@kb-labs/sdk/testing';
import { makeTestWorkspace } from '../../src/core/testing.js';
import indexCommand from '../../src/cli/commands/index.js';

describe('@kb-labs/mind index CLI command', () => {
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

  // case: S-199.2
  it('logs structured failure details when mind.index throws', async () => {
    const ws = makeTestWorkspace({
      'src/service.ts': 'export const ok = true;',
    });
    tempDirs.push(ws.cwd);

    const failingError = Object.assign(new Error('vector upsert failed'), { code: 'VECTOR_WRITE_FAILED' });
    const errorSpy = vi.spyOn(ws.services.logger, 'error');
    vi.spyOn(ws.services.vectorStore, 'upsert').mockRejectedValue(failingError);

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/mind',
      host: 'cli',
      cwd: ws.cwd,
      platform: ws.services,
    });
    cleanups.push(cleanup);

    const result = await indexCommand.execute(ctx, {
      argv: [],
      flags: { index: 'code', scope: undefined, root: undefined, full: false, json: true },
    });

    expect(result).toMatchObject({ ok: false });
    expect(errorSpy).toHaveBeenCalledWith('mind index update failed', failingError, {
      error: 'vector upsert failed',
      code: 'VECTOR_WRITE_FAILED',
      indexId: 'code',
    });
  });
});
