import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';

const mocks = vi.hoisted(() => ({
  useConfig: vi.fn(),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return { ...actual, useConfig: mocks.useConfig };
});

import type { DevkitCheckOutput, DevkitGateOutput, DevkitRunOutput, DevkitStatsOutput } from '../../../src/contracts/index.js';
import { SnapshotStore } from '../../../src/core/index.js';
import qaGate from '../../../src/cli/commands/qa-gate.js';
import qaCheck from '../../../src/cli/commands/qa-check.js';
import qaRun from '../../../src/cli/commands/qa-run.js';
import baselineDiff from '../../../src/cli/commands/baseline-diff.js';
import qaRegressions from '../../../src/cli/commands/qa-regressions.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'qa-json-parity-'));
  roots.push(root);
  return root;
}

const statsBase: DevkitStatsOutput = {
  ok: true,
  score: 85,
  grade: 'B',
  summary: { total: 1, healthy: 1, warning: 0, error: 0, total_errors: 0, total_warnings: 0 },
  by_category: { core: { total: 1, healthy: 1, issues: 0, grade: 'B' } },
  issues_by_type: {},
  coverage: {},
};

const failingGateData: Omit<DevkitGateOutput, 'ok'> = {
  staged_files: 1,
  violations: [{ package: '@kb-labs/test', check: 'manifest', severity: 'error', message: 'invalid manifest' }],
};

const failingCheckData: Omit<DevkitCheckOutput, 'ok'> = {
  packages: {
    '@kb-labs/test': { ok: false, issues: [{ check: 'manifest', severity: 'error', message: 'invalid manifest' }] },
  },
};

const failingRunData: Omit<DevkitRunOutput, 'ok' | 'error'> = {
  elapsed: '1s',
  results: [{ Package: '@kb-labs/test', Task: 'build', OK: false, Cached: false, Elapsed: 1, ExitCode: 1, Stdout: '', Stderr: 'build failed', Error: 'build failed' }],
  summary: { total: 1, scheduled: 1, passed: 0, failed: 1, cached: 0, blocked: 0, notAffected: 0, skippedManual: 0, blockedTasks: [] },
};

interface ShellResponse {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

function makeShellStub(handlers: {
  gate?: ShellResponse;
  check?: ShellResponse;
  run?: ShellResponse;
}) {
  return async (cmd: string, args: string[]): Promise<ShellResponse> => {
    if (cmd === 'git') {
      if (args[0] === 'rev-parse' && args[1] === '--short') {
        return { ok: true, code: 0, stdout: 'abc123\n', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
        return { ok: true, code: 0, stdout: 'main\n', stderr: '' };
      }
      if (args[0] === 'log') {
        return { ok: true, code: 0, stdout: 'test\n', stderr: '' };
      }
    }
    if (args[0] === 'gate' && handlers.gate) { return handlers.gate; }
    if (args[0] === 'check' && handlers.check) { return handlers.check; }
    if (args[0] === 'run' && handlers.run) { return handlers.run; }
    return { ok: false, code: 1, stdout: '', stderr: `unexpected command: ${cmd} ${args.join(' ')}` };
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.useConfig.mockResolvedValue(null);
});

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

async function execute(
  command: { execute: (context: never, input: never) => unknown },
  cwd: string,
  flags: Record<string, unknown>,
  shellImpl?: (cmd: string, args: string[]) => Promise<ShellResponse>,
): Promise<{ result: unknown; execMock: ReturnType<typeof vi.fn> }> {
  const { ui } = createCapturedUI();
  const ctx = createMockContext({ ui, cwd });
  const execMock = vi.mocked(ctx.api.shell.exec);
  execMock.mockImplementation(shellImpl ?? makeShellStub({
    gate: { ok: false, code: 1, stdout: JSON.stringify({ ok: false, data: failingGateData }), stderr: '' },
    check: { ok: false, code: 1, stdout: JSON.stringify({ ok: false, data: failingCheckData }), stderr: '' },
    run: { ok: false, code: 1, stdout: JSON.stringify({ ok: false, data: failingRunData }), stderr: '' },
  }));
  const result = await command.execute(ctx as never, mockCLIInput({ flags }) as never);
  return { result, execMock };
}

describe('QA command failure parity', () => {
  // case: S-203.1
  it('maps gate findings before choosing JSON or human presentation', async () => {
    const cwd = makeRoot();
    const { result: json } = await execute(qaGate, cwd, { json: true });
    const { result: human } = await execute(qaGate, cwd, {});
    expect(json).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', diagnostics: [{ code: 'KB_QA_GATE_VIOLATION' }] },
    });
    expect(human).toEqual(json);
  });

  // case: S-203.1
  it('maps check findings before choosing JSON or human presentation', async () => {
    const cwd = makeRoot();
    const { result: json } = await execute(qaCheck, cwd, { json: true, save: false });
    const { result: human } = await execute(qaCheck, cwd, { save: false });
    expect(json).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', diagnostics: [{ code: 'KB_QA_MANIFEST' }] },
    });
    expect(human).toEqual(json);
  });

  // case: S-203.1
  it('maps run failures before choosing JSON or human presentation', async () => {
    const cwd = makeRoot();
    const { result: json } = await execute(qaRun, cwd, { json: true, save: false });
    const { result: human } = await execute(qaRun, cwd, { save: false });
    expect(json).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', diagnostics: [{ code: 'KB_QA_TASK_FAILED' }] },
    });
    expect(human).toEqual(json);
  });

  // case: S-330.1
  it('forwards an optional package scope to kb-devkit', async () => {
    const cwd = makeRoot();
    const { execMock } = await execute(
      qaRun,
      cwd,
      { json: true, save: false, tasks: 'test', packages: 'kb-create' },
      makeShellStub({
        run: {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              elapsed: '1s',
              results: [{ Package: 'kb-create', Task: 'test', OK: true, Cached: false, Elapsed: 1, ExitCode: 0, Stdout: '', Stderr: '', Error: '' }],
              summary: { total: 1, scheduled: 1, passed: 1, failed: 0, cached: 0 },
            },
          }),
          stderr: '',
        },
      }),
    );

    expect(execMock).toHaveBeenCalledWith(
      expect.any(String),
      ['run', 'test', '--packages', 'kb-create', '--json'],
      expect.anything(),
    );
  });

  // case: S-326.2
  it('saves and presents the original DevKit failure with its blocked-task snapshot', async () => {
    const cwd = makeRoot();
    const error = {
      code: 'KB_DEVKIT_TASK_FAILED',
      message: 'Task build failed for @fixture/core',
      hint: 'Inspect the task log.',
      details: { package: '@fixture/core', task: 'build' },
    };
    const data = {
      elapsed: '1s',
      results: [{ Package: '@fixture/core', Task: 'build', OK: false, Cached: false, Elapsed: 1, ExitCode: 1, Stdout: '', Stderr: 'failed', Error: 'failed' }],
      summary: {
        scheduled: 3, passed: 0, failed: 1, cached: 0, blocked: 2,
        blockedTasks: [
          { package: '@fixture/middle', task: 'build', blockedByPackage: '@fixture/core', blockedByTask: 'build' },
          { package: '@fixture/app', task: 'build', blockedByPackage: '@fixture/core', blockedByTask: 'build' },
        ],
      },
    };
    const { result } = await execute(
      qaRun,
      cwd,
      { json: true },
      makeShellStub({
        run: { ok: false, code: 1, stdout: JSON.stringify({ ok: false, error, data }), stderr: '' },
      }),
    );

    const saved = new SnapshotStore(cwd).latestRun();
    expect(saved).toMatchObject({
      kind: 'run',
      tasks: ['build', 'lint', 'type-check', 'test'],
      git: { commit: 'abc123', branch: 'main', message: 'test' },
      raw: {
        ok: false,
        error,
        summary: { blockedTasks: data.summary.blockedTasks },
      },
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_DEVKIT_TASK_FAILED',
        message: error.message,
        hint: error.hint,
        details: error.details,
      },
    });
  });

  // case: S-203.1
  it('maps baseline differences before choosing JSON or human presentation', async () => {
    const cwd = makeRoot();
    const store = new SnapshotStore(cwd);
    store.saveBaseline({ ok: true, packages: {} }, statsBase);
    store.saveCheck({ ok: false, ...failingCheckData }, 10);
    store.saveStats(statsBase, 10);

    const { result: json } = await execute(baselineDiff, cwd, { json: true });
    const { result: human } = await execute(baselineDiff, cwd, {});
    expect(json).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'New issues found' } });
    expect(human).toEqual(json);
  });

  // case: S-203.1
  it('maps regression findings before choosing JSON or human presentation', async () => {
    const cwd = makeRoot();
    const store = new SnapshotStore(cwd);
    store.saveRun({
      elapsed: '1s',
      ok: true,
      results: [{ Package: '@kb-labs/test', Task: 'build', OK: true, Cached: false, Elapsed: 1, ExitCode: 0, Stdout: '', Stderr: '', Error: '' }],
      summary: { scheduled: 1, total: 1, passed: 1, failed: 0, cached: 0 },
    }, ['build'], 10);
    store.saveRun({ ok: false, ...failingRunData }, ['build'], 10);

    const { result: json } = await execute(qaRegressions, cwd, { json: true });
    const { result: human } = await execute(qaRegressions, cwd, {});
    expect(json).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Regressions found' } });
    expect(human).toEqual(json);
  });
});
