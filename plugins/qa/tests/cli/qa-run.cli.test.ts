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
import qaRunCommand from '../../src/cli/commands/qa-run.js';
import type { QaRunFlags } from '../../src/cli/commands/flags.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-run-cli-'));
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

describe('qa:run', () => {
  // audit: qa-run-success-saves-snapshot
  it('runs requested tasks via devkit and persists run snapshot', async () => {
    const { ctx, exec } = makeContext({
      ok: true,
      data: {
        elapsed: '1s',
        results: [{ Package: 'pkg-a', Task: 'test', OK: true, Cached: false, Elapsed: 100, ExitCode: 0, Stdout: 'ok', Stderr: '', Error: '' }],
        summary: { scheduled: 1, passed: 1, failed: 0, cached: 0, blocked: 0, notAffected: 0, skippedManual: 0, blockedTasks: [] },
      },
    }, 0);

    const res = await qaRunCommand.execute(
      ctx,
      mockCLIInput<QaRunFlags>({ flags: { tasks: 'test', packages: 'pkg-a', save: true, json: true } }),
    );

    expect(res).not.toHaveProperty('ok', false);
    expect(new SnapshotStore(cwd).loadRunHistory()).toHaveLength(1);
    const devkitCall = exec.mock.calls.find(([bin]) => bin !== 'git') as [string, string[]] | undefined;
    expect(devkitCall?.[1]).toContain('test');
  });

  // audit: qa-run-failure-no-save
  it('returns failed task diagnostics and skips snapshot when --no-save', async () => {
    const { ctx } = makeContext({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'task failed', hint: 'Fix failing test.' },
      data: {
        elapsed: '1s',
        results: [{ Package: 'pkg-a', Task: 'test', OK: false, Cached: false, Elapsed: 80, ExitCode: 1, Stdout: '', Stderr: 'boom', Error: 'exit 1' }],
        summary: { scheduled: 1, passed: 0, failed: 1, cached: 0, blocked: 0, notAffected: 0, skippedManual: 0, blockedTasks: [] },
      },
    }, 1);

    const res = await qaRunCommand.execute(
      ctx,
      mockCLIInput<QaRunFlags>({ flags: { tasks: 'test', save: false, json: true } }),
    );

    expect(res).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        diagnostics: [expect.objectContaining({ code: 'KB_QA_TASK_FAILED', path: 'pkg-a', severity: 'error' })],
      },
    });
    expect(new SnapshotStore(cwd).loadRunHistory()).toHaveLength(0);
  });
});
