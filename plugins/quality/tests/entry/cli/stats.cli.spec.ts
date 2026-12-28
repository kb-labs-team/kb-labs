import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createTestContext, mockCache } from '@kb-labs/sdk/testing';
import statsHandler from '../../../src/rest/handlers/stats-handler.js';
import { createTempWorkspace, type TempWorkspace } from '../../helpers/temp-workspace.js';

const cleanups: Array<() => void> = [];
let ws: TempWorkspace | undefined;

function makeWorkspaceWithGit(): TempWorkspace {
  const dir = createTempWorkspace('kb-quality-stats-');
  dir.addPackage({
    relDir: 'core/sample',
    name: '@kb-labs/sample',
    files: {
      'src/index.ts': 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n',
    },
  });
  execFileSync('git', ['init', '-q', dir.rootDir]);
  execFileSync('git', ['-C', dir.rootDir, 'add', '.']);
  return dir;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  ws?.cleanup();
  ws = undefined;
});

describe('stats-handler', () => {
  describe('cache hit', () => {
    it('STATS-01: returns cached result without recomputing stats', async () => {
      const cached = { packages: 206, loc: 540_000, size: '16.10 MB' };
      const cache = mockCache();
      vi.mocked(cache.get).mockResolvedValueOnce(cached);
      const { ctx, cleanup } = createTestContext({ cwd: '/nonexistent-cache-hit', host: 'rest', platform: { cache } });
      cleanups.push(cleanup);

      const result = await statsHandler.execute(ctx, {});

      expect(result).toEqual(cached);
      expect(cache.set).not.toHaveBeenCalled();
    });
  });

  describe('cache miss', () => {
    it('STATS-02: computes real stats from git workspace, stores in cache with 5min TTL, returns result', async () => {
      ws = makeWorkspaceWithGit();
      const cache = mockCache();
      vi.mocked(cache.get).mockResolvedValueOnce(null);
      const { ctx, cleanup } = createTestContext({ cwd: ws.rootDir, host: 'rest', platform: { cache } });
      cleanups.push(cleanup);

      const result = await statsHandler.execute(ctx, {}) as { packages: number; loc: number; size: string };

      expect(result.packages).toBe(1);
      expect(result.loc).toBeGreaterThan(0);
      expect(typeof result.size).toBe('string');
      expect(cache.set).toHaveBeenCalledWith('quality:stats', result, 5 * 60 * 1000);
    });

    it('STATS-03: result shape has packages, loc, size (string)', async () => {
      ws = makeWorkspaceWithGit();
      const cache = mockCache();
      vi.mocked(cache.get).mockResolvedValueOnce(null);
      const { ctx, cleanup } = createTestContext({ cwd: ws.rootDir, host: 'rest', platform: { cache } });
      cleanups.push(cleanup);

      const result = await statsHandler.execute(ctx, {}) as { packages: number; loc: number; size: string };

      expect(typeof result.packages).toBe('number');
      expect(typeof result.loc).toBe('number');
      expect(typeof result.size).toBe('string');
    });
  });

  describe('no cache adapter', () => {
    it('STATS-04: computes and returns stats without caching when cache unavailable', async () => {
      ws = makeWorkspaceWithGit();
      const { ctx, cleanup } = createTestContext({ cwd: ws.rootDir, host: 'rest', platform: { cache: undefined } });
      cleanups.push(cleanup);

      const result = await statsHandler.execute(ctx, {}) as { packages: number; loc: number; size: string };

      expect(result.packages).toBe(1);
      expect(result.loc).toBeGreaterThan(0);
      expect(typeof result.size).toBe('string');
    });
  });
});
