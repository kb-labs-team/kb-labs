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
import qaGateCommand from '../../src/cli/commands/qa-gate.js';
import type { QaGateFlags } from '../../src/cli/commands/flags.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-gate-cli-'));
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
  return { ctx, captured };
}

describe('qa:gate', () => {
  // audit: qa-gate-pass-ui
  it('passes gate, reports staged file count to UI, and saves only when --save is set', async () => {
    const { ctx, captured } = makeContext({
      ok: true,
      data: { staged_files: 4, violations: [] },
    }, 0);

    const res = await qaGateCommand.execute(ctx, mockCLIInput<QaGateFlags>({ flags: { save: true, json: false } }));

    expect(res).toMatchObject({ ok: true, staged_files: 4, violations: [] });
    expect(captured.success.some((s) => s.message.includes('4'))).toBe(true);
    expect(new SnapshotStore(cwd).loadGateHistory()).toHaveLength(1);
  });

  // audit: qa-gate-violations
  it('returns KB_RUNTIME_COMMAND_FAILED with violation diagnostics when gate fails', async () => {
    const { ctx } = makeContext({
      ok: false,
      data: {
        staged_files: 2,
        violations: [{ package: 'pkg-a', check: 'lint', severity: 'error', message: 'unused var' }],
      },
    }, 1);

    const res = await qaGateCommand.execute(ctx, mockCLIInput<QaGateFlags>({ flags: { save: false, json: true } }));

    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        diagnostics: [expect.objectContaining({ code: 'KB_QA_GATE_VIOLATION', path: 'pkg-a', message: 'lint: unused var' })],
      },
    });
    expect(new SnapshotStore(cwd).loadGateHistory()).toHaveLength(0);
  });
});
