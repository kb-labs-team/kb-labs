import { chmodSync, readFileSync } from 'node:fs';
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
import versionCommand from '../../../src/cli/commands/version.js';
import { initTempGitRepo, type TempGitRepo } from '../helpers/fixture-helpers.js';

let repo: TempGitRepo;
const chmodRestore: string[] = [];

function readVersion(pkgDir: string): string {
  return (JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf-8')) as { version: string }).version;
}

beforeEach(() => {
  vi.resetAllMocks();
  repo = initTempGitRepo('kb-version-cli-', {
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
  while (chmodRestore.length > 0) {
    chmodSync(chmodRestore.pop()!, 0o644);
  }
  repo.cleanup();
});

describe('release:version', () => {
  it('VB-01: bumps versions — exitCode 0, package.json updated on disk', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await versionCommand.execute(ctx as never, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: true, updated: 2 });
    expect(readVersion(repo.packagePaths['@kb-labs/sdk']!)).toBe('1.1.0');
    expect(readVersion(repo.packagePaths['@kb-labs/core']!)).toBe('2.1.0');
  });

  it('VB-02: no packages found — exitCode 0, message shown', async () => {
    repo.cleanup();
    repo = initTempGitRepo('kb-version-cli-empty-');

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await versionCommand.execute(ctx as never, mockCLIInput({ flags: {} }));

    expect(result).toMatchObject({ ok: true, updated: 0, updates: [] });
  });

  it('VB-03: --json outputs updates array', async () => {
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await versionCommand.execute(ctx as never, mockCLIInput({ flags: { json: true } }));

    expect(result).toMatchObject({ ok: true, updates: expect.any(Array) });
    expect(result).not.toHaveProperty('result');
    expect(readVersion(repo.packagePaths['@kb-labs/sdk']!)).toBe('1.1.0');
  });

  it('VB-04: --dry-run shows intent without modifying package.json', async () => {
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: repo.root });

    const result = await versionCommand.execute(ctx as never, mockCLIInput({ flags: { 'dry-run': true } }));

    expect(result).toMatchObject({ summary: expect.stringContaining('2 package(s)'), operations: expect.any(Array) });
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('2 package');
    expect(readVersion(repo.packagePaths['@kb-labs/sdk']!)).toBe('1.0.0');
    expect(readVersion(repo.packagePaths['@kb-labs/core']!)).toBe('2.0.0');
  });

  it('VB-05: reports failed updates as the same typed failure in human and JSON modes', async () => {
    repo.cleanup();
    repo = initTempGitRepo('kb-version-cli-fail-', {
      packages: [{ dir: 'packages/sdk', name: '@kb-labs/sdk', version: '1.0.0' }],
    });
    const sdkPkgJson = join(repo.packagePaths['@kb-labs/sdk']!, 'package.json');
    chmodSync(sdkPkgJson, 0o444);
    chmodRestore.push(sdkPkgJson);

    const jsonContext = createMockContext({ ui: createCapturedUI().ui, cwd: repo.root });
    const textContext = createMockContext({ ui: createCapturedUI().ui, cwd: repo.root });
    const jsonResult = await versionCommand.execute(jsonContext as never, mockCLIInput({ flags: { json: true } }));
    const textResult = await versionCommand.execute(textContext as never, mockCLIInput({ flags: {} }));

    expect(jsonResult).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(jsonResult).toEqual(textResult);
  });
});
