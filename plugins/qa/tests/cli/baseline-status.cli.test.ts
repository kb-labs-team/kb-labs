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
import baselineStatusCommand from '../../src/cli/commands/baseline-status.js';
import type { BaselineStatusFlags } from '../../src/cli/commands/flags.js';

const check: DevkitCheckOutput = {
  ok: true,
  packages: { 'pkg-a': { ok: true, issues: [] } },
};

const stats: DevkitStatsOutput = {
  ok: true,
  score: 92,
  grade: 'A',
  summary: { total: 1, healthy: 1, warning: 0, error: 0, total_errors: 0, total_warnings: 0 },
  by_category: {},
  issues_by_type: {},
  coverage: {},
};

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-baseline-status-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:baseline:status', () => {
  // audit: qa-baseline-status-empty-json
  it('returns null when --json is set and no baseline exists', async () => {
    const { ui } = createCapturedUI();
    const res = await baselineStatusCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineStatusFlags>({ flags: { json: true } }),
    );

    expect(res).toBeNull();
  });

  // audit: qa-baseline-status-saved-json
  it('returns saved baseline data when --json is set', async () => {
    const store = new SnapshotStore(cwd);
    const saved = store.saveBaseline(check, stats);

    const { ui } = createCapturedUI();
    const res = await baselineStatusCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineStatusFlags>({ flags: { json: true } }),
    );

    expect(res).toMatchObject({ timestamp: saved.timestamp });
  });

  // audit: qa-baseline-status-text
  it('renders baseline report sections to UI when --json is false', async () => {
    const store = new SnapshotStore(cwd);
    store.saveBaseline(check, stats);

    const { ui, captured } = createCapturedUI();
    const res = await baselineStatusCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<BaselineStatusFlags>({ flags: { json: false } }),
    );

    expect(res).toEqual({});
    expect(captured.success.length).toBeGreaterThan(0);
  });
});
