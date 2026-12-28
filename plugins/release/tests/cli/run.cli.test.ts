import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let activeRepoRoot = '';

const sdkMocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
  useEnv: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useConfig: sdkMocks.useConfig,
    useEnv: sdkMocks.useEnv,
    useLLM: vi.fn(() => undefined),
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
import runCommand from '../../src/cli/commands/run.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-run-cli-'));
  activeRepoRoot = cwd;
  sdkMocks.useConfig.mockResolvedValue({
    versioningStrategy: 'lockstep',
    packages: { paths: ['packages/*'] },
    flows: { platform: { packages: ['packages/*'] } },
  });
  sdkMocks.useEnv.mockReturnValue(undefined);
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:run', () => {
  // audit: release-run-preflight-missing-token
  it('fails pre-flight when npm token is missing and --skip-publish is not set', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await runCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { yes: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(sideBox).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('pre-flight failed') }),
    );
  });

  // audit: release-run-preflight-unknown-flow
  it('fails pre-flight when --flow is not defined in release.flows', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await runCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { 'skip-publish': true, flow: 'unknown-flow', yes: true } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(sideBox).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining('pre-flight failed') }),
    );
  });

  // audit: release-run-dry-run-empty
  it('skips npm credential pre-flight under --dry-run and exits cleanly when no packages exist', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await runCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { 'dry-run': true, json: true } }),
    );

    expect(res).toEqual({});
    expect(sideBox).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Release',
        sections: [{ items: [expect.stringContaining('No packages to release')] }],
      }),
    );
  });
});
