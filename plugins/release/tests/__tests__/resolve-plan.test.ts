import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ReleaseConfig, ReleasePlan } from '../../src/core/index.js';
import { resolvePlan, releasePlanPath } from '../../src/shared/resolve-plan.js';
import { createLoopbackRegistry, initTempGitRepo, type LoopbackServer, type TempGitRepo } from './helpers/fixture-helpers.js';

let repo: TempGitRepo;
let repoRoot: string;
let registryServer: LoopbackServer;
let baseConfig: ReleaseConfig;

async function writePackage(dir: string, name: string, version: string): Promise<string> {
  const path = join(repoRoot, dir);
  await mkdir(path, { recursive: true });
  await writeFile(join(path, 'package.json'), JSON.stringify({ name, version }), 'utf-8');
  return path;
}

async function writePlan(plan: ReleasePlan, scope?: string): Promise<void> {
  const path = releasePlanPath(repoRoot, scope);
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(plan, null, 2), 'utf-8');
}

function makePlan(packagePath: string, overrides: Partial<ReleasePlan> = {}): ReleasePlan {
  return {
    packages: [{
      name: '@kb-labs/a',
      path: packagePath,
      gitRoot: repoRoot,
      currentVersion: '2.116.14',
      nextVersion: '2.117.0',
      bump: 'minor',
      isPublished: false,
    }],
    strategy: 'semver',
    registry: registryServer.url,
    rollbackEnabled: true,
    channel: 'stable',
    flow: 'platform',
    ...overrides,
  } as ReleasePlan;
}

function commitAll(message: string): void {
  execFileSync('git', ['add', '-A'], { cwd: repoRoot, stdio: 'pipe' });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: repoRoot, stdio: 'pipe' });
}

beforeEach(async () => {
  registryServer = await createLoopbackRegistry((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  repo = initTempGitRepo('kb-resolve-plan-', {
    workspaceGlobs: ['pkg-a'],
    packages: [{ dir: 'pkg-a', name: '@kb-labs/a', version: '2.116.14' }],
  });
  repoRoot = repo.root;
  baseConfig = {
    registry: registryServer.url,
    bump: 'minor',
    flows: {
      platform: { packages: { include: ['@kb-labs/a'] } },
      sdk: { packages: { include: ['@kb-labs/a'] } },
    },
  };
});

afterEach(async () => {
  repo.cleanup();
  await registryServer.close();
});

describe('resolvePlan', () => {
  it('reuses the persisted plan when disk still sits at currentVersion (pre-bump)', async () => {
    const pkgPath = repo.packagePaths['@kb-labs/a']!;
    await writePlan(makePlan(pkgPath));

    const { plan, source } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      stage: 'pre-bump',
    });

    expect(source).toBe('artifact');
    expect(plan.packages[0]!.nextVersion).toBe('2.117.0');
  });

  it('reuses the persisted plan when disk already sits at nextVersion (post-bump)', async () => {
    const pkgPath = await writePackage('pkg-a', '@kb-labs/a', '2.117.0');
    await writePlan(makePlan(pkgPath));

    const { plan, source } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      stage: 'post-bump',
    });

    expect(source).toBe('artifact');
    // The whole point: the git step tags 2.117.0, not a re-derived 2.118.0.
    expect(plan.packages[0]!.nextVersion).toBe('2.117.0');
  });

  it('rejects a plan belonging to a different flow', async () => {
    const pkgPath = repo.packagePaths['@kb-labs/a']!;
    await writePlan(makePlan(pkgPath, { flow: 'sdk' }));

    const { plan, source, reason } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      stage: 'pre-bump',
    });

    expect(source).toBe('computed');
    expect(reason).toMatch(/flow "sdk"/);
    expect(plan.flow).toBe('platform');
    expect(plan.packages[0]!.nextVersion).toBe('2.117.0');
  });

  it('rejects a stale plan whose versions no longer match the working tree', async () => {
    const pkgPath = await writePackage('pkg-a', '@kb-labs/a', '2.120.0');
    commitAll('chore: bump fixture to 2.120.0');
    await writePlan(makePlan(pkgPath));

    const { plan, source, reason } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      stage: 'pre-bump',
    });

    expect(source).toBe('computed');
    expect(reason).toMatch(/does not match working tree/);
    expect(plan.packages[0]!.currentVersion).toBe('2.120.0');
  });

  it('rejects a pre-bump plan when the bump was already applied (and vice versa)', async () => {
    const pkgPath = await writePackage('pkg-a', '@kb-labs/a', '2.117.0');
    await writePlan(makePlan(pkgPath));

    const preBump = await resolvePlan({ repoRoot, config: baseConfig, flow: 'platform', stage: 'pre-bump' });
    expect(preBump.source).toBe('computed');

    const postBump = await resolvePlan({ repoRoot, config: baseConfig, flow: 'platform', stage: 'post-bump' });
    expect(postBump.source).toBe('artifact');
  });

  it('plans fresh when no artifact exists', async () => {
    const { plan, source } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      stage: 'pre-bump',
    });

    expect(source).toBe('computed');
    expect(plan.flow).toBe('platform');
    expect(plan.packages[0]!.nextVersion).toBe('2.117.0');
  });

  it('forwards the caller channel into a fresh replan of a stale artifact', async () => {
    const pkgPath = await writePackage('pkg-a', '@kb-labs/a', '2.120.0');
    commitAll('chore: bump fixture to 2.120.0');
    await writePlan(makePlan(pkgPath, { channel: 'canary' }));

    const { plan, source } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      channel: 'canary',
      stage: 'pre-bump',
    });

    expect(source).toBe('computed');
    expect(plan.channel).toBe('canary');
    expect(plan.packages[0]!.nextVersion).toMatch(/^2\.121\.0-canary\./);
  });

  it('rejects a plan belonging to a different channel', async () => {
    const pkgPath = repo.packagePaths['@kb-labs/a']!;
    await writePlan(makePlan(pkgPath, { channel: 'stable' }));

    const { plan, source, reason } = await resolvePlan({
      repoRoot,
      config: baseConfig,
      flow: 'platform',
      channel: 'canary',
      stage: 'pre-bump',
    });

    expect(source).toBe('computed');
    expect(reason).toMatch(/channel "stable"/);
    expect(plan.channel).toBe('canary');
    expect(plan.packages[0]!.nextVersion).toMatch(/^2\.117\.0-canary\./);
  });
});
