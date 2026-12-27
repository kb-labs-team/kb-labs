import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue(null),
  };
});

import type { PluginCommandContextV3 } from '@kb-labs/sdk';
import { createCapturedUI, mockCLIInput } from '@kb-labs/sdk/testing';
import { SnapshotStore } from '../../src/core/index.js';
import qaCheckCommand from '../../src/cli/commands/qa-check.js';
import type { QaCheckFlags } from '../../src/cli/commands/flags.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-check-cli-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

function makeContext(envelope: unknown, code: number) {
  const { ui, captured } = createCapturedUI();
  const exec = vi.fn().mockImplementation(async (bin: string, args: string[]) => {
    if (bin === 'git') {
      const value = args.includes('--short') ? 'abc123' : args.includes('--abbrev-ref') ? 'main' : 'msg';
      return { ok: true, code: 0, stdout: value, stderr: '' };
    }
    return { ok: code === 0, code, stdout: JSON.stringify(envelope), stderr: '' };
  });
  const ctx = { host: 'cli', cwd, ui, api: { shell: { exec } } } as unknown as PluginCommandContextV3;
  return { ctx, captured, exec };
}

describe('qa:check', () => {
  // audit: qa-check-pass-saves-snapshot
  it('runs devkit check, saves snapshot by default, and returns JSON report', async () => {
    const { ctx } = makeContext({
      ok: true,
      data: { packages: { 'pkg-a': { ok: true, issues: [] } } },
    }, 0);

    const res = await qaCheckCommand.execute(ctx, mockCLIInput<QaCheckFlags>({ flags: { save: true, json: true } }));

    expect(res).toBeDefined();
    expect(res).not.toHaveProperty('ok', false);
    expect(new SnapshotStore(cwd).latestCheck()).not.toBeNull();
  });

  // audit: qa-check-fail-diagnostics
  it('returns failure diagnostics and respects --no-save', async () => {
    const { ctx } = makeContext({
      ok: false,
      data: {
        packages: {
          'pkg-a': {
            ok: false,
            issues: [{ check: 'readme-check', severity: 'error', file: 'README.md', message: 'missing section' }],
          },
        },
      },
    }, 1);

    const res = await qaCheckCommand.execute(ctx, mockCLIInput<QaCheckFlags>({ flags: { save: false, json: true } }));

    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        diagnostics: [expect.objectContaining({ code: 'KB_QA_README_CHECK', path: 'README.md', severity: 'error' })],
      },
    });
    expect(new SnapshotStore(cwd).latestCheck()).toBeNull();
  });
});
