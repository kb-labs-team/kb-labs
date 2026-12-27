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

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { SnapshotStore } from '../../src/core/index.js';
import type { DevkitCheckOutput, DevkitStatsOutput } from '../../src/contracts/index.js';
import baselineDiffCommand from '../../src/cli/commands/baseline-diff.js';
import type { BaselineDiffFlags } from '../../src/cli/commands/flags.js';

const cleanCheck: DevkitCheckOutput = {
  ok: true,
  packages: { 'pkg-a': { ok: true, issues: [] } },
};

const regressedCheck: DevkitCheckOutput = {
  ok: false,
  packages: {
    'pkg-a': {
      ok: false,
      issues: [{ check: 'readme', severity: 'error', message: 'missing README' }],
    },
  },
};

const stats: DevkitStatsOutput = {
  ok: true,
  score: 90,
  grade: 'A',
  summary: { total: 1, healthy: 1, warning: 0, error: 0, total_errors: 0, total_warnings: 0 },
  by_category: {},
  issues_by_type: {},
  coverage: {},
};

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-baseline-diff-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:baseline:diff', () => {
  // audit: qa-baseline-diff-no-baseline
  it('returns input-invalid failure when no baseline exists', async () => {
    const { ui } = createCapturedUI();
    const res = await baselineDiffCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineDiffFlags>({ flags: { json: true } }),
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  // audit: qa-baseline-diff-no-snapshots
  it('returns input-invalid failure when baseline exists without check/stats snapshots', async () => {
    const store = new SnapshotStore(cwd);
    store.saveBaseline(cleanCheck, stats);

    const { ui } = createCapturedUI();
    const res = await baselineDiffCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineDiffFlags>({ flags: { json: true } }),
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_INPUT_INVALID' },
    });
  });

  // audit: qa-baseline-diff-clean
  it('returns diff with zero new issues when latest snapshots match baseline', async () => {
    const store = new SnapshotStore(cwd);
    store.saveBaseline(cleanCheck, stats);
    store.saveCheck(cleanCheck, 50);
    store.saveStats(stats, 40);

    const { ui, captured } = createCapturedUI();
    const res = await baselineDiffCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineDiffFlags>({ flags: { json: false } }),
    );

    expect(res).toMatchObject({ newIssueCount: 0 });
    expect(captured.success.length).toBeGreaterThan(0);
  });

  // audit: qa-baseline-diff-new-issues
  it('returns command failure when latest check introduces new issues', async () => {
    const store = new SnapshotStore(cwd);
    store.saveBaseline(cleanCheck, stats);
    store.saveCheck(regressedCheck, 50);
    store.saveStats(stats, 40);

    const { ui } = createCapturedUI();
    const res = await baselineDiffCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineDiffFlags>({ flags: { json: true } }),
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED' },
    });
  });
});
