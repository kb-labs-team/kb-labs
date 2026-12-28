import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import { saveState } from '../../src/core/index.js';
import statusCommand from '../../src/cli/commands/status.js';

describe('@kb-labs/devlink status CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  function makeRootDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-devlink-status-'));
    tempDirs.push(dir);
    return dir;
  }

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

  // audit: devlink status counts real link, npm, and workspace cross-repo deps across discovered repos
  it('reports real mode, cross-repo dependency counts, and diagnostics in json and text modes', async () => {
    const rootDir = makeRootDir();
    const repoA = join(rootDir, 'repo-a');
    const repoB = join(rootDir, 'repo-b');
    const repoC = join(rootDir, 'repo-c');
    const repoD = join(rootDir, 'repo-d');
    for (const dir of [repoA, repoB, repoC, repoD]) {
      mkdirSync(dir, { recursive: true });
    }

    writeFileSync(
      join(rootDir, '.gitmodules'),
      ['repo-a', 'repo-b', 'repo-c', 'repo-d']
        .map((name) => `[submodule "${name}"]\n\tpath = ${name}\n\turl = https://example.com/${name}.git`)
        .join('\n') + '\n',
      'utf-8',
    );

    writeFileSync(
      join(repoA, 'package.json'),
      JSON.stringify({ name: '@kb-labs/pkg-a', version: '1.0.0' }, null, 2),
      'utf-8',
    );
    writeFileSync(
      join(repoB, 'package.json'),
      JSON.stringify({ name: '@kb-labs/pkg-b', version: '1.0.0' }, null, 2),
      'utf-8',
    );
    writeFileSync(
      join(repoC, 'package.json'),
      JSON.stringify({ name: '@kb-labs/pkg-c', version: '1.0.0' }, null, 2),
      'utf-8',
    );
    writeFileSync(
      join(repoD, 'package.json'),
      JSON.stringify(
        {
          name: '@kb-labs/pkg-d',
          version: '1.0.0',
          dependencies: {
            '@kb-labs/pkg-a': 'link:../repo-a',
            '@kb-labs/pkg-b': '^1.0.0',
            '@kb-labs/pkg-c': 'workspace:*',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    saveState(rootDir, {
      currentMode: 'local',
      lastApplied: '2026-12-10T12:00:00.000Z',
      frozenAt: null,
    });

    const cache = new InMemoryCache();
    for (const pkg of ['@kb-labs/pkg-a', '@kb-labs/pkg-b', '@kb-labs/pkg-c', '@kb-labs/pkg-d']) {
      await cache.set(`devlink:npm-version:${pkg}`, '1.0.0');
    }

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/devlink',
      host: 'cli',
      cwd: rootDir,
      platform: { cache },
    });
    cleanups.push(cleanup);

    const jsonResult = await statusCommand.execute(ctx, {
      argv: [],
      flags: { json: true },
    });
    expect(jsonResult).toMatchObject({
      currentMode: 'local',
      lastApplied: '2026-12-10T12:00:00.000Z',
      linkCount: 1,
      npmCount: 1,
      workspaceCount: 1,
      discrepancies: [],
    });
    expect(ctx.ui.success).not.toHaveBeenCalled();

    await statusCommand.execute(ctx, {
      argv: [],
      flags: { json: false },
    });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      'Dependency status',
      expect.objectContaining({
        title: 'DevLink — Status',
        sections: expect.arrayContaining([
          expect.objectContaining({
            header: 'Dependency counts',
            items: [
              'link: (local)   : 1',
              'npm (^version)  : 1',
              'workspace:*     : 1',
            ],
          }),
        ]),
      }),
    );
  });

  // audit: devlink status reports zero counts and healthy state on an empty workspace
  it('returns empty counts and healthy output when no sub-repos exist', async () => {
    const rootDir = makeRootDir();
    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/devlink',
      host: 'cli',
      cwd: rootDir,
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    const result = await statusCommand.execute(ctx, {
      argv: [],
      flags: { json: false },
    });

    expect(result).toEqual({
      currentMode: null,
      lastApplied: null,
      linkCount: 0,
      npmCount: 0,
      workspaceCount: 0,
      discrepancies: [],
      diagnostics: [],
    });
    expect(ctx.ui.success).toHaveBeenCalledWith(
      'Dependency status',
      expect.objectContaining({
        sections: expect.arrayContaining([
          expect.objectContaining({ header: '✅ Health', items: ['No issues detected'] }),
        ]),
      }),
    );
  });
});
