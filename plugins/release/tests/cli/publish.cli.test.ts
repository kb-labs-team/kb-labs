import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let activeRepoRoot = '';

const spawnMock = vi.hoisted(() => vi.fn());
const sdkMocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
  useEnv: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: spawnMock,
  };
});

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useConfig: sdkMocks.useConfig,
    useEnv: sdkMocks.useEnv,
    useLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })),
    useLoader: vi.fn(() => ({
      start: vi.fn(),
      stop: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
      update: vi.fn(),
    })),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import publishCommand from '../../src/cli/commands/publish.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-publish-cli-'));
  activeRepoRoot = cwd;
  sdkMocks.useConfig.mockResolvedValue({
    versioningStrategy: 'lockstep',
    packages: { paths: ['packages/*'] },
  });
  sdkMocks.useEnv.mockReturnValue(undefined);
  spawnMock.mockReset();
  spawnMock.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    queueMicrotask(() => child.emit('close', 0));
    return child;
  });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:publish', () => {
  // audit: release-publish-empty-error
  it('returns command failure when no packages match to publish', async () => {
    const { ui } = createCapturedUI();
    const res = await publishCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { 'dry-run': true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  // audit: release-publish-empty-json
  it('returns error message object when --json is set and no packages match', async () => {
    const { ui } = createCapturedUI();
    const res = await publishCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { 'dry-run': true, json: true } }),
    );

    expect(res).toMatchObject({ error: expect.stringContaining('No packages found') });
  });

  // audit: release-publish-dry-run-programmatic
  it('runs programmatic publish with --dry-run when token is supplied', async () => {
    const pkgDir = join(cwd, 'packages', 'pkg-a');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/pkg-a', version: '1.0.0' }));

    const syntheticToken = ['fixture', 'publish', 'token'].join('-');
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await publishCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { token: syntheticToken, 'dry-run': true, json: false } }),
    );

    expect(res).toMatchObject({
      success: true,
      summary: { total: 1, successful: 1, failed: 0 },
    });
    expect(spawnMock).toHaveBeenCalledOnce();
    const [, spawnArgs] = spawnMock.mock.calls[0] as [string, string[]];
    expect(spawnArgs).toContain('--dry-run');
    expect(sideBox).toHaveBeenCalled();
  });
});
