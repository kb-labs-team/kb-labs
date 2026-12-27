import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCache } from '@kb-labs/sdk/adapters';
import { createTestContext } from '@kb-labs/sdk/testing';
import { saveState } from '../../src/core/index.js';
import planCommand from '../../src/cli/commands/plan.js';

function seedWorkspace(rootDir: string, options: { depVersion: string; mode?: 'npm' | 'local' }): void {
  const repoA = join(rootDir, 'repo-a');
  const repoB = join(rootDir, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });

  writeFileSync(
    join(rootDir, '.gitmodules'),
    [
      '[submodule "repo-a"]',
      '\tpath = repo-a',
      '\turl = https://example.com/repo-a.git',
      '[submodule "repo-b"]',
      '\tpath = repo-b',
      '\turl = https://example.com/repo-b.git',
      '',
    ].join('\n'),
    'utf-8',
  );

  writeFileSync(
    join(repoA, 'package.json'),
    JSON.stringify({ name: '@kb-labs/pkg-a', version: '1.2.3' }, null, 2),
    'utf-8',
  );

  writeFileSync(
    join(repoB, 'package.json'),
    JSON.stringify(
      {
        name: '@kb-labs/pkg-b',
        version: '0.5.0',
        dependencies: { '@kb-labs/pkg-a': options.depVersion },
      },
      null,
      2,
    ),
    'utf-8',
  );

  if (options.mode) {
    saveState(rootDir, {
      currentMode: options.mode,
      lastApplied: '2026-12-01T00:00:00.000Z',
      frozenAt: null,
    });
  }
}

describe('@kb-labs/devlink plan CLI command', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => void> = [];

  function makeRootDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-devlink-plan-'));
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

  // audit: devlink plan computes real link: changes from npm deps without invoking npm
  it('plans switching cross-repo npm dependency to local link path and renders sideBox', async () => {
    const rootDir = makeRootDir();
    seedWorkspace(rootDir, { depVersion: '^1.2.3', mode: 'npm' });

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/devlink',
      host: 'cli',
      cwd: rootDir,
      platform: { cache: new InMemoryCache() },
    });
    cleanups.push(cleanup);

    const jsonPlan = await planCommand.execute(ctx, {
      argv: [],
      flags: { mode: 'local', json: true },
    });

    expect(jsonPlan).toMatchObject({
      mode: 'local',
      items: [
        expect.objectContaining({
          monorepo: 'repo-b',
          depName: '@kb-labs/pkg-a',
          from: '^1.2.3',
          to: 'link:../repo-a',
          section: 'dependencies',
        }),
      ],
    });
    expect(ctx.ui.sideBox).not.toHaveBeenCalled();

    await planCommand.execute(ctx, {
      argv: [],
      flags: { json: false },
    });
    expect(ctx.ui.sideBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'DevLink — Plan',
        summary: expect.objectContaining({
          Mode: 'npm → local',
          Packages: 1,
          'Files affected': 1,
          'Total changes': 1,
        }),
      }),
    );
  });

  // audit: devlink plan resolves npm target version from cache and respects --repos scope filter
  it('plans switching to npm mode from cached registry version and honors repos filter', async () => {
    const rootDir = makeRootDir();
    seedWorkspace(rootDir, { depVersion: 'link:../repo-a', mode: 'local' });

    const cache = new InMemoryCache();
    await cache.set('devlink:npm-version:@kb-labs/pkg-a', '1.4.0');
    await cache.set('devlink:npm-version:@kb-labs/pkg-b', '0.5.0');

    const { ctx, cleanup } = createTestContext({
      pluginId: '@kb-labs/devlink',
      host: 'cli',
      cwd: rootDir,
      platform: { cache },
    });
    cleanups.push(cleanup);

    const scopedEmpty = await planCommand.execute(ctx, {
      argv: [],
      flags: { mode: 'npm', repos: 'repo-a', json: false },
    });
    expect(scopedEmpty).toMatchObject({ mode: 'npm', items: [], scopedRepos: ['repo-a'] });
    expect(ctx.ui.info).toHaveBeenCalledWith('No changes needed — already in the target mode.');

    const fullPlan = await planCommand.execute(ctx, {
      argv: [],
      flags: { mode: 'npm', json: true },
    });
    expect(fullPlan).toMatchObject({
      mode: 'npm',
      items: [
        expect.objectContaining({
          monorepo: 'repo-b',
          depName: '@kb-labs/pkg-a',
          from: 'link:../repo-a',
          to: '^1.4.0',
        }),
      ],
    });
  });
});
