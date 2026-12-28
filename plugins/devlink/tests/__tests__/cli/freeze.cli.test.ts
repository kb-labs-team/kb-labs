import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    })),
  };
});

import { saveState, type LockFile } from '../../../src/core/index.js';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import freezeCommand from '../../../src/cli/commands/freeze.js';

interface FreezeFlags {
  json?: boolean;
  'dry-run'?: boolean;
}

const roots: string[] = [];

function createWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'devlink-freeze-'));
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
  mkdirSync(join(root, 'kb-labs-core', 'packages', 'sdk'), { recursive: true });
  writeFileSync(join(root, 'kb-labs-core', 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
  writeFileSync(
    join(root, 'kb-labs-core', 'packages', 'sdk', 'package.json'),
    JSON.stringify({ name: '@kb-labs/sdk', version: '1.0.0' }, null, 2),
    'utf-8',
  );
  mkdirSync(join(root, 'kb-labs-app', 'packages', 'app'), { recursive: true });
  writeFileSync(join(root, 'kb-labs-app', 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
  writeFileSync(
    join(root, 'kb-labs-app', 'packages', 'app', 'package.json'),
    JSON.stringify({ name: '@kb-labs/app', version: '1.0.0', dependencies: { '@kb-labs/sdk': '^1.0.0' } }, null, 2),
    'utf-8',
  );
  saveState(root, { currentMode: 'local', lastApplied: null, frozenAt: null });
  return root;
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('devlink:freeze', () => {
  it('FREEZE-01: freezes state and prints success', async () => {
    const root = createWorkspace();
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await freezeCommand.execute(ctx as never, mockCLIInput<FreezeFlags>());

    expect(result).toMatchObject({ frozenAt: expect.any(String), plan: { mode: 'local', items: expect.any(Array) } });
    const lockPath = join(root, '.kb', 'devlink', 'lock.json');
    expect(existsSync(lockPath)).toBe(true);
    const saved = JSON.parse(readFileSync(lockPath, 'utf-8')) as LockFile;
    expect(saved.plan.mode).toBe('local');
    expect(captured.success.length).toBeGreaterThan(0);
  });

  it('FREEZE-02: --json outputs lock data', async () => {
    const root = createWorkspace();
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await freezeCommand.execute(ctx as never, mockCLIInput<FreezeFlags>({ flags: { json: true } }));

    expect(result).toMatchObject({ frozenAt: expect.any(String), plan: { mode: 'local' } });
    expect(existsSync(join(root, '.kb', 'devlink', 'lock.json'))).toBe(true);
  });

  it('FREEZE-03: --dry-run shows intent, lock file is NOT written', async () => {
    const root = createWorkspace();
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await freezeCommand.execute(ctx as never, mockCLIInput<FreezeFlags>({ flags: { 'dry-run': true } }));

    expect(result).toMatchObject({
      summary: expect.stringContaining('Freeze current dependency state'),
      operations: expect.any(Array),
    });
    expect(existsSync(join(root, '.kb', 'devlink', 'lock.json'))).toBe(false);
    expect(captured.infos[0]?.message).toContain('Dry-run');
  });
});
