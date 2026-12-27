import { describe, it, expect, vi, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue(null),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { PATHS, type BaselineData, type DevkitCheckOutput, type DevkitStatsOutput } from '../../../src/contracts/index.js';
import baselineUpdateCommand from '../../../src/cli/commands/baseline-update.js';
import type { BaselineUpdateFlags } from '../../../src/cli/commands/flags.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'qa-baseline-update-'));
  roots.push(root);
  return root;
}

const sampleCheck: Omit<DevkitCheckOutput, 'ok'> = {
  packages: {
    '@kb-labs/sample': { ok: true, issues: null },
  },
};

const sampleStats: Omit<DevkitStatsOutput, 'ok'> = {
  score: 85,
  grade: 'B',
  summary: { total: 1, healthy: 1, warning: 0, error: 0, total_errors: 0, total_warnings: 0 },
  by_category: { core: { total: 1, healthy: 1, issues: 0, grade: 'B' } },
  issues_by_type: {},
  coverage: {},
};

function stubShell(execMock: ReturnType<typeof vi.fn>) {
  execMock.mockImplementation(async (cmd: string, args: string[]) => {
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
    if (args[0] === 'check') {
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, data: sampleCheck }), stderr: '' };
    }
    if (args[0] === 'stats') {
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, data: sampleStats }), stderr: '' };
    }
    return { ok: false, code: 1, stdout: '', stderr: `unexpected command: ${cmd} ${args.join(' ')}` };
  });
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('qa:baseline:update', () => {
  it('QBU-01: runs check+stats and saves baseline', async () => {
    const cwd = makeRoot();
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    stubShell(vi.mocked(ctx.api.shell.exec));

    const result = await baselineUpdateCommand.execute(ctx as never, mockCLIInput<BaselineUpdateFlags>());

    expect(result).not.toHaveProperty('ok');
    const baselinePath = join(cwd, PATHS.BASELINE);
    expect(existsSync(baselinePath)).toBe(true);
    const saved = JSON.parse(readFileSync(baselinePath, 'utf-8')) as BaselineData;
    expect(saved).toMatchObject({
      git: { commit: 'abc123', branch: 'main', message: 'test' },
      check: { ok: true, ...sampleCheck },
      stats: { ok: true, ...sampleStats },
    });
    expect(captured.success.length).toBeGreaterThan(0);
  });

  it('QBU-02: --json outputs baseline data', async () => {
    const cwd = makeRoot();
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    stubShell(vi.mocked(ctx.api.shell.exec));

    const result = await baselineUpdateCommand.execute(
      ctx as never,
      mockCLIInput<BaselineUpdateFlags>({ flags: { json: true } }),
    );

    expect(result).toMatchObject({
      timestamp: expect.any(String),
      git: { commit: 'abc123', branch: 'main', message: 'test' },
      check: { ok: true, ...sampleCheck },
      stats: { ok: true, score: 85, grade: 'B' },
    });
  });

  it('QBU-03: --dry-run shows intent, no checks run', async () => {
    const cwd = makeRoot();
    const { ui, captured } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    const execMock = vi.mocked(ctx.api.shell.exec);
    stubShell(execMock);

    const result = await baselineUpdateCommand.execute(
      ctx as never,
      mockCLIInput<BaselineUpdateFlags>({ flags: { 'dry-run': true } }),
    );

    expect(result).not.toHaveProperty('ok');
    expect(execMock).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, PATHS.BASELINE))).toBe(false);
    expect(captured.infos[0]?.message).toContain('Dry-run');
  });
});
