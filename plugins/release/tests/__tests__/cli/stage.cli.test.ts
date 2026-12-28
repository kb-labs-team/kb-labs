import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLoader: vi.fn(() => ({
      start: vi.fn(),
      stop: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
    })),
    useConfig: vi.fn(),
  };
});

vi.mock('../../../src/shared/dep-rewrite.js', () => ({
  rewriteWorkspaceDeps: vi.fn(() => () => {}),
}));

import { useConfig } from '@kb-labs/sdk';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { rewriteWorkspaceDeps } from '../../../src/shared/dep-rewrite.js';
import stageCommand from '../../../src/cli/commands/stage.js';
import {
  createFixtureTarball,
  initTempGitRepo,
  installPathShim,
  type TempGitRepo,
  type TempPackageSpec,
} from '../helpers/fixture-helpers.js';

let repo: TempGitRepo;
let restorePnpm: () => void;
let restoreNpm: () => void;
let packLogPath: string;

function setupRepo(packages: TempPackageSpec[]): void {
  restoreNpm?.();
  restorePnpm?.();
  repo?.cleanup();

  repo = initTempGitRepo('kb-stage-cli-', {
    workspaceGlobs: ['sdk/*', 'core/*', 'pkgs/*'],
    packages,
  });
  packLogPath = join(repo.root, 'pack-calls.jsonl');
  const fixtureMap: Record<string, string> = {};
  for (const pkg of packages) {
    const slug = pkg.dir.split('/').pop() ?? 'pkg';
    const tgzName = `kb-labs-${slug}.tgz`;
    const tgzPath = join(repo.root, '.fixture-tarballs', tgzName);
    createFixtureTarball(tgzPath, { name: pkg.name, version: pkg.version });
    fixtureMap[pkg.name] = tgzPath;
  }

  const binDir = join(repo.root, '.test-bin');
  const commonScript = (tool: 'pnpm' | 'npm') => `
const { appendFileSync, copyFileSync, readFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const args = process.argv.slice(2);
const fixtureMap = ${JSON.stringify(fixtureMap)};
if (args[0] === 'pack') {
  appendFileSync(${JSON.stringify(packLogPath)}, JSON.stringify({ tool: ${JSON.stringify(tool)}, args, cwd: process.cwd() }) + '\\n');
  const manifest = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf-8'));
  const srcTgz = fixtureMap[manifest.name];
  if (!srcTgz) {
    process.stderr.write('No fixture tarball for ' + manifest.name);
    process.exit(1);
  }
  const destIdx = args.indexOf('--pack-destination');
  const destDir = destIdx >= 0 ? args[destIdx + 1] : process.cwd();
  const filename = basename(srcTgz);
  copyFileSync(srcTgz, join(destDir, filename));
  if (${JSON.stringify(tool)} === 'pnpm') {
    process.stdout.write(join(destDir, filename) + '\\n');
  } else {
    process.stdout.write(JSON.stringify([{ filename }]));
  }
  process.exit(0);
}
process.exit(1);
`;
  restorePnpm = installPathShim(binDir, 'pnpm', commonScript('pnpm'));
  restoreNpm = installPathShim(binDir, 'npm', commonScript('npm'));
}

function readPackCalls(): Array<{ tool: string; args: string[]; cwd: string }> {
  try {
    return readFileSync(packLogPath, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { tool: string; args: string[]; cwd: string });
  } catch {
    return [];
  }
}

const defaultPackages: TempPackageSpec[] = [
  { dir: 'sdk/sdk', name: '@kb-labs/sdk', version: '2.115.0' },
  { dir: 'core/retry', name: '@kb-labs/core-retry', version: '2.114.0' },
];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(rewriteWorkspaceDeps).mockReturnValue(() => {});
  setupRepo(defaultPackages);
  vi.mocked(useConfig).mockResolvedValue({
    flows: {
      sdk: { packages: { include: ['@kb-labs/sdk'] } },
      empty: { packages: { include: ['@kb-labs/nonexistent'] } },
      many: { packages: { include: ['@scope/*'] } },
    },
  } as never);
});

afterEach(() => {
  restoreNpm?.();
  restorePnpm?.();
  repo?.cleanup();
});

describe('release:stage — default packageManager (pnpm)', () => {
  // case: S-203.1
  it('returns the same no-packages failure in human and JSON modes', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const humanResult = await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'empty' } }));
    const jsonResult = await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'empty', json: true } }));

    expect(humanResult).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(jsonResult).toEqual(humanResult);
  });

  it('packs and verifies via pnpm while leaving workspace resolution to pnpm', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'sdk' } }));

    expect(result).not.toHaveProperty('result');
    expect(vi.mocked(rewriteWorkspaceDeps)).toHaveBeenCalledOnce();
    expect(vi.mocked(rewriteWorkspaceDeps).mock.calls[0]![2]).toBe('pnpm');
    const calls = readPackCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      tool: 'pnpm',
      cwd: repo.packagePaths['@kb-labs/sdk'],
    });
  });

  it('parses the tarball filename from pnpm pack\'s last stdout line', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'sdk', json: true } }));

    expect(result).not.toHaveProperty('result');
    const payload = result as { artifacts: Array<{ tarball: string }> };
    expect(payload.artifacts[0]!.tarball).toBe('kb-labs-sdk.tgz');
  });

  it('stages every package exactly once when there are more packages than the concurrency limit', async () => {
    const manyPackages: TempPackageSpec[] = Array.from({ length: 8 }, (_, i) => ({
      dir: `pkgs/pkg-${i}`,
      name: `@scope/pkg-${i}`,
      version: '1.0.0',
    }));
    setupRepo(manyPackages);

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'many', json: true } }));

    expect(result).not.toHaveProperty('result');
    const payload = result as { artifacts: Array<{ name: string }> };
    expect(payload.artifacts).toHaveLength(8);
    expect(new Set(payload.artifacts.map(a => a.name)).size).toBe(8);
  });
});

describe('release:stage — packageManager: npm (opt-in)', () => {
  beforeEach(() => {
    vi.mocked(useConfig).mockResolvedValue({
      publish: { packageManager: 'npm' },
      flows: {
        sdk: { packages: { include: ['@kb-labs/sdk'] } },
      },
    } as never);
  });

  it('includes a dependency owned by a different flow in the versionMap passed to rewriteWorkspaceDeps', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'sdk' } }));

    expect(result).not.toHaveProperty('result');
    expect(vi.mocked(rewriteWorkspaceDeps)).toHaveBeenCalledOnce();

    const versionMap = vi.mocked(rewriteWorkspaceDeps).mock.calls[0]![1] as Map<string, string>;
    expect(versionMap.get('@kb-labs/core-retry')).toBe('2.114.0');
    expect(versionMap.get('@kb-labs/sdk')).toBe('2.115.0');
  });

  it('still only packs the flow-scoped packages, not the whole workspace', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    await stageCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'sdk' } }));

    expect(vi.mocked(rewriteWorkspaceDeps)).toHaveBeenCalledTimes(1);
    const pkgArg = vi.mocked(rewriteWorkspaceDeps).mock.calls[0]![0] as { path: string; version: string };
    expect(pkgArg.path).toBe(repo.packagePaths['@kb-labs/sdk']);
  });
});
