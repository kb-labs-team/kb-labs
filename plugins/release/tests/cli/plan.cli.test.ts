import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let activeRepoRoot = '';
const sdkMocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useConfig: sdkMocks.useConfig,
    useLoader: vi.fn(() => ({
      start: vi.fn(),
      stop: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
      update: vi.fn(),
    })),
  };
});

import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { createCapturedUI, mockCLIInput } from '@kb-labs/sdk/testing';
import planCommand from '../../src/cli/commands/plan.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-plan-cli-'));
  activeRepoRoot = cwd;
  sdkMocks.useConfig.mockResolvedValue({
    versioningStrategy: 'lockstep',
    packages: { paths: ['packages/*'] },
  });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function makeContext() {
  const { ui } = createCapturedUI();
  const sideBox = vi.fn();
  ui.sideBox = sideBox;
  const ctx = {
    host: 'cli',
    cwd,
    ui,
    runtime: {
      fs: {
        join,
        mkdir: (p: string, opts?: { recursive?: boolean }) => mkdir(p, opts),
        writeFile: (p: string, data: string, opts?: { encoding?: BufferEncoding }) => writeFile(p, data, opts),
        stat: (p: string) => stat(p),
      },
    },
    platform: {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    },
  } as unknown as PluginCommandContextV3;
  return { ctx, sideBox };
}

describe('release:plan', () => {
  // audit: release-plan-persists-json
  it('plans lockstep package bump and persists plan.json to .kb/release/plans/root/current', async () => {
    const pkgDir = join(cwd, 'packages', 'pkg-a');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/pkg-a', version: '1.0.0' }));

    const { ctx, sideBox } = makeContext();
    const res = (await planCommand.execute(
      ctx,
      mockCLIInput({ flags: { bump: 'patch', json: false } }),
    )) as { plan: { packages: Array<{ name: string; currentVersion: string; nextVersion: string }> } };

    expect(res.plan.packages).toHaveLength(1);
    expect(res.plan.packages[0]).toMatchObject({
      name: '@acme/pkg-a',
      currentVersion: '1.0.0',
      nextVersion: '1.0.1',
    });
    const planPath = join(cwd, '.kb', 'release', 'plans', 'root', 'current', 'plan.json');
    expect(existsSync(planPath)).toBe(true);
    const saved = JSON.parse(readFileSync(planPath, 'utf-8')) as { packages: Array<{ nextVersion: string }> };
    expect(saved.packages[0]?.nextVersion).toBe('1.0.1');
    expect(sideBox).toHaveBeenCalled();
  });

  // audit: release-plan-empty-json
  it('writes empty plan when no packages are discovered and returns plan directly for --json', async () => {
    const { ctx } = makeContext();
    const res = (await planCommand.execute(
      ctx,
      mockCLIInput({ flags: { json: true } }),
    )) as { packages: unknown[] };

    expect(res.packages).toEqual([]);
    const planPath = join(cwd, '.kb', 'release', 'plans', 'root', 'current', 'plan.json');
    expect(existsSync(planPath)).toBe(true);
  });
});
