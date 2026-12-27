import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import verifyCommand from '../../src/cli/commands/verify.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-verify-cli-'));
  activeRepoRoot = cwd;
  sdkMocks.useConfig.mockResolvedValue({
    versioningStrategy: 'lockstep',
    packages: { paths: ['packages/*'] },
  });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:verify', () => {
  // audit: release-verify-fail-if-empty
  it('blocks verification when --fail-if-empty is set and no packages exist', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await verifyCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { 'fail-if-empty': true, json: false } }),
    );

    expect(res).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED' } });
    expect(sideBox).toHaveBeenCalled();
  });

  // audit: release-verify-fail-on-breaking
  it('reports breaking change violation when --fail-on-breaking sees a major bump', async () => {
    const pkgDir = join(cwd, 'packages', 'pkg-a');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/pkg-a', version: '1.0.0' }));

    const { ui } = createCapturedUI();
    const res = await verifyCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { bump: 'major', 'fail-on-breaking': true, json: true } }),
    );

    expect(res).toMatchObject({
      valid: false,
      hasPackages: true,
      hasBreaking: true,
      issues: ['Breaking changes detected (--fail-on-breaking)'],
    });
  });

  // audit: release-verify-valid-patch
  it('passes verification for a non-breaking patch bump', async () => {
    const pkgDir = join(cwd, 'packages', 'pkg-a');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name: '@acme/pkg-a', version: '1.2.0' }));

    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = await verifyCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput({ flags: { bump: 'patch', 'fail-on-breaking': true, json: false } }),
    );

    expect(res).toMatchObject({ valid: true, issues: [], breakingDetected: false });
    expect(sideBox).toHaveBeenCalled();
  });
});
