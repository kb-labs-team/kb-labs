import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

import { useConfig } from '@kb-labs/sdk';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import gitCommand from '../../../src/cli/commands/git.js';
import { initTempGitRepo, type TempGitRepo } from '../helpers/fixture-helpers.js';

let repo: TempGitRepo;

function bumpOnDisk(pkgDir: string, version: string): void {
  const pkgPath = join(pkgDir, 'package.json');
  const manifest = JSON.parse(readFileSync(pkgPath, 'utf-8')) as Record<string, unknown>;
  manifest.version = version;
  writeFileSync(pkgPath, JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
}

beforeEach(() => {
  vi.resetAllMocks();
  repo = initTempGitRepo('kb-git-cli-', {
    withRemote: true,
    packages: [
      { dir: 'packages/sdk', name: '@kb-labs/sdk', version: '1.0.0' },
      { dir: 'packages/core', name: '@kb-labs/core', version: '2.0.0' },
    ],
  });
  vi.mocked(useConfig).mockResolvedValue({
    registry: 'http://127.0.0.1:1',
    bump: 'minor',
  } as never);
});

afterEach(() => {
  repo.cleanup();
});

describe('release:git', () => {
  it('GB-01: commits, tags, pushes — exitCode 0, real git commit and tags created', async () => {
    bumpOnDisk(repo.packagePaths['@kb-labs/sdk']!, '1.1.0');
    bumpOnDisk(repo.packagePaths['@kb-labs/core']!, '2.1.0');
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await gitCommand.execute(ctx as never, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ committed: true, pushed: true });
    const tags = execFileSync('git', ['tag'], { cwd: repo.root, encoding: 'utf-8' });
    expect(tags.trim().length).toBeGreaterThan(0);
  });

  it('GB-02: no packages found — exitCode 0, nothing committed or tagged', async () => {
    repo.cleanup();
    repo = initTempGitRepo('kb-git-cli-empty-', { withRemote: true });
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await gitCommand.execute(ctx as never, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ committed: false, tagged: [], pushed: false });
  });

  it('GB-03: --json outputs committed/tagged/pushed', async () => {
    bumpOnDisk(repo.packagePaths['@kb-labs/sdk']!, '1.1.0');
    bumpOnDisk(repo.packagePaths['@kb-labs/core']!, '2.1.0');
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await gitCommand.execute(ctx as never, mockCLIInput({ flags: { json: true } }));

    expect(result).not.toHaveProperty('result');
    expect(result).toMatchObject({ committed: true, tagged: expect.any(Array), pushed: true });
  });

  it('GB-05: --flow creates tags with the flow tagPattern', async () => {
    repo.cleanup();
    repo = initTempGitRepo('kb-git-cli-flow-', {
      withRemote: true,
      packages: [{ dir: 'packages/sdk', name: '@kb-labs/sdk', version: '1.0.0' }],
    });
    bumpOnDisk(repo.packagePaths['@kb-labs/sdk']!, '1.1.0');
    vi.mocked(useConfig).mockResolvedValue({
      registry: 'http://127.0.0.1:1',
      bump: 'minor',
      flows: { platform: { tagPattern: '{flow}-v{version}' } },
    } as never);

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await gitCommand.execute(ctx as never, mockCLIInput({ flags: { flow: 'platform' } }));

    expect(result).toMatchObject({ committed: true, tagged: ['platform-v1.1.0'], pushed: true });
    const tags = execFileSync('git', ['tag'], { cwd: repo.root, encoding: 'utf-8' });
    expect(tags).toContain('platform-v1.1.0');
  });

  it('GB-04: --dry-run shows intent without committing or tagging', async () => {
    const headBefore = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.root, encoding: 'utf-8' }).trim();
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await gitCommand.execute(ctx as never, mockCLIInput({ flags: { 'dry-run': true } }));

    expect(result).toMatchObject({ summary: expect.stringContaining('2 package(s)'), operations: expect.any(Array) });
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('2 package');
    const headAfter = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.root, encoding: 'utf-8' }).trim();
    expect(headAfter).toBe(headBefore);
    const tags = execFileSync('git', ['tag'], { cwd: repo.root, encoding: 'utf-8' }).trim();
    expect(tags).toBe('');
  });
});
