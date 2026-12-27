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
import type { DevkitRunOutput } from '../../src/contracts/index.js';
import qaTrendsCommand from '../../src/cli/commands/qa-trends.js';
import type { QaTrendsFlags } from '../../src/cli/commands/flags.js';

function makeRun(ok: boolean): DevkitRunOutput {
  return {
    elapsed: '1s',
    ok,
    results: [{ Package: 'pkg-a', Task: 'test', OK: ok, Cached: false, Elapsed: 50, ExitCode: ok ? 0 : 1, Stdout: '', Stderr: '', Error: '' }],
    summary: {
      total: 1,
      scheduled: 1,
      passed: ok ? 1 : 0,
      failed: ok ? 0 : 1,
      cached: 0,
      blocked: 0,
      notAffected: 0,
      skippedManual: 0,
      blockedTasks: [],
    },
  };
}

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'qa-trends-cli-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:trends', () => {
  // audit: qa-trends-json-analysis
  it('analyzes run history over the requested --window when --json is set', async () => {
    const store = new SnapshotStore(cwd);
    store.saveRun(makeRun(true), ['test'], 100);
    store.saveRun(makeRun(true), ['test'], 120);

    const { ui } = createCapturedUI();
    const res = await qaTrendsCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaTrendsFlags>({ flags: { window: 5, json: true } }),
    );

    expect(res).toMatchObject({ window: 5, historyCount: 2 });
  });

  // audit: qa-trends-text-ui
  it('renders trends report sections when --json is false', async () => {
    const store = new SnapshotStore(cwd);
    store.saveRun(makeRun(true), ['test'], 100);

    const { ui, captured } = createCapturedUI();
    const res = await qaTrendsCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaTrendsFlags>({ flags: { window: 10, json: false } }),
    );

    expect(res).toEqual({});
    expect(captured.success.length).toBeGreaterThan(0);
  });
});
