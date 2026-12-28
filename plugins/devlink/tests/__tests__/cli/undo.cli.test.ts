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
    })),
  };
});

import { createBackup, loadState } from '../../../src/core/index.js';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import undoCommand from '../../../src/cli/commands/undo.js';

interface UndoFlags {
  json?: boolean;
  'dry-run'?: boolean;
}

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'devlink-undo-'));
  roots.push(root);
  return root;
}

function seedBackup(root: string): { pkgPath: string; original: string; mutated: string; backupId: string } {
  const pkgDir = join(root, 'packages', 'app');
  mkdirSync(pkgDir, { recursive: true });
  const pkgPath = join(pkgDir, 'package.json');
  const original = JSON.stringify({ name: '@kb-labs/app', dependencies: { '@kb-labs/sdk': '^1.0.0' } }, null, 2);
  const mutated = JSON.stringify({ name: '@kb-labs/app', dependencies: { '@kb-labs/sdk': '^9.9.9' } }, null, 2);
  writeFileSync(pkgPath, original, 'utf-8');
  const backup = createBackup(root, [pkgPath], 'pre-switch', 'local');
  writeFileSync(pkgPath, mutated, 'utf-8');
  return { pkgPath, original, mutated, backupId: backup.id };
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('devlink:undo', () => {
  it('UNDO-01: restores from backup and prints success', async () => {
    const root = makeRoot();
    const { pkgPath, original, backupId } = seedBackup(root);
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await undoCommand.execute(ctx as never, mockCLIInput<UndoFlags>());

    expect(result).toMatchObject({ restored: 1, backupId, errors: [] });
    expect(readFileSync(pkgPath, 'utf-8')).toBe(original);
    expect(loadState(root).currentMode).toBe('local');
    expect(captured.success.length).toBeGreaterThan(0);
  });

  it('UNDO-02: no backup exits 1', async () => {
    const root = makeRoot();
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await undoCommand.execute(ctx as never, mockCLIInput<UndoFlags>());

    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_INPUT_INVALID',
        message: expect.stringContaining('No backups found'),
        hint: expect.any(String),
      },
    });
  });

  it('UNDO-03: --json outputs structured result', async () => {
    const root = makeRoot();
    const { pkgPath, original, backupId } = seedBackup(root);
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await undoCommand.execute(ctx as never, mockCLIInput<UndoFlags>({ flags: { json: true } }));

    expect(result).toMatchObject({ backupId, restored: 1, errors: [] });
    expect(readFileSync(pkgPath, 'utf-8')).toBe(original);
  });

  it('UNDO-04: --dry-run shows intent, backup is NOT restored', async () => {
    const root = makeRoot();
    const { pkgPath, mutated } = seedBackup(root);
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd: root });

    const result = await undoCommand.execute(ctx as never, mockCLIInput<UndoFlags>({ flags: { 'dry-run': true } }));

    expect(result).toMatchObject({
      summary: expect.stringContaining('Restore previous dependency state'),
      operations: expect.any(Array),
    });
    expect(readFileSync(pkgPath, 'utf-8')).toBe(mutated);
    expect(captured.infos[0]?.message).toContain('Dry-run');
  });
});
