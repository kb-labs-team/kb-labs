import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useLoader: vi.fn(() => ({
      start: vi.fn(),
      stop: vi.fn(),
      succeed: vi.fn(),
      fail: vi.fn(),
      update: vi.fn(),
    })),
  };
});

import { listBackups, loadState } from '../../../src/core/index.js';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import switchCommand from '../../../src/cli/commands/switch.js';

const roots: string[] = [];

function createWorkspace(sdkDep = '^1.0.0'): { root: string; appPkgPath: string; coreWsPath: string } {
  const root = mkdtempSync(join(tmpdir(), 'devlink-switch-'));
  roots.push(root);
  writeFileSync(
    join(root, '.gitmodules'),
    [
      '[submodule "kb-labs-core"]',
      '\tpath = kb-labs-core',
      '\turl = https://example.invalid/core.git',
      '[submodule "kb-labs-app"]',
      '\tpath = kb-labs-app',
      '\turl = https://example.invalid/app.git',
    ].join('\n'),
    'utf-8',
  );
  const coreWsPath = join(root, 'kb-labs-core', 'pnpm-workspace.yaml');
  mkdirSync(join(root, 'kb-labs-core', 'packages', 'sdk'), { recursive: true });
  writeFileSync(coreWsPath, 'packages:\n  - "packages/*"\n', 'utf-8');
  writeFileSync(
    join(root, 'kb-labs-core', 'packages', 'sdk', 'package.json'),
    JSON.stringify({ name: '@kb-labs/sdk', version: '1.0.0' }, null, 2),
    'utf-8',
  );
  const appPkgPath = join(root, 'kb-labs-app', 'packages', 'app', 'package.json');
  mkdirSync(join(root, 'kb-labs-app', 'packages', 'app'), { recursive: true });
  writeFileSync(join(root, 'kb-labs-app', 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
  writeFileSync(
    appPkgPath,
    JSON.stringify({ name: '@kb-labs/app', version: '1.0.0', dependencies: { '@kb-labs/sdk': sdkDep } }, null, 2),
    'utf-8',
  );
  return { root, appPkgPath, coreWsPath };
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('devlink:switch', () => {
  it('SW-01: switches mode — exitCode 0, success message', async () => {
    const { root, appPkgPath } = createWorkspace('^1.0.0');
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await switchCommand.execute(ctx as never, mockCLIInput({ flags: { mode: 'local' } }));

    expect(result).not.toHaveProperty('ok');
    expect(result).toMatchObject({ mode: 'local', changed: 1, backupId: expect.any(String) });
    expect(captured.success.length).toBeGreaterThan(0);
    const updated = JSON.parse(readFileSync(appPkgPath, 'utf-8')) as { dependencies: Record<string, string> };
    expect(updated.dependencies['@kb-labs/sdk']).toBe('link:../../../kb-labs-core/packages/sdk');
    expect(loadState(root).currentMode).toBe('local');
    expect(listBackups(root)).toHaveLength(1);
  });

  it('SW-02: no changes needed — exitCode 0, info shown', async () => {
    const { root } = createWorkspace('link:../../../kb-labs-core/packages/sdk');
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await switchCommand.execute(ctx as never, mockCLIInput({ flags: { mode: 'local' } }));

    expect(result).toEqual({ mode: 'local', changed: 0 });
    expect(listBackups(root)).toHaveLength(0);
    expect(captured.infos.length).toBeGreaterThan(0);
  });

  it('SW-03: discovery fails — exitCode 1, error shown', async () => {
    const { root, coreWsPath } = createWorkspace('^1.0.0');
    writeFileSync(coreWsPath, 'packages: [\n  unclosed', 'utf-8');
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await switchCommand.execute(ctx as never, mockCLIInput({ flags: { mode: 'local' } }));

    expect(result).toMatchObject({
      ok: false,
      error: { code: expect.stringMatching(/^KB_/), message: expect.any(String), hint: expect.any(String) },
    });
  });

  it('SW-04: --dry-run shows intent, package.json is NOT modified', async () => {
    const { root, appPkgPath } = createWorkspace('^1.0.0');
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await switchCommand.execute(ctx as never, mockCLIInput({ flags: { mode: 'local', 'dry-run': true } }));

    expect(result).toMatchObject({ summary: expect.stringContaining('Switch'), operations: expect.any(Array) });
    const after = JSON.parse(readFileSync(appPkgPath, 'utf-8')) as { dependencies: Record<string, string> };
    expect(after.dependencies['@kb-labs/sdk']).toBe('^1.0.0');
    expect(listBackups(root)).toHaveLength(0);
    expect(captured.infos[0]?.message).toContain('Dry-run');
    expect(captured.infos[0]?.message).toContain('local');
  });
});
