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
import qaHistoryCommand from '../../src/cli/commands/qa-history.js';
import type { QaHistoryFlags } from '../../src/cli/commands/flags.js';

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
  cwd = mkdtempSync(join(tmpdir(), 'qa-history-cli-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:history', () => {
  // audit: qa-history-reverse-limit-json
  it('returns saved run snapshots newest-first respecting --limit', async () => {
    const store = new SnapshotStore(cwd);
    const first = store.saveRun(makeRun(true), ['test'], 100);
    const second = store.saveRun(makeRun(false), ['test'], 200);
    const third = store.saveRun(makeRun(true), ['test'], 300);

    const { ui } = createCapturedUI();
    const res = (await qaHistoryCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaHistoryFlags>({ flags: { limit: 2, json: true } }),
    )) as Array<{ id: string }>;

    expect(res).toHaveLength(2);
    expect(res.map((r) => r.id)).toEqual([third.id, second.id]);
    expect(res.some((r) => r.id === first.id)).toBe(false);
  });

  // audit: qa-history-text-ui
  it('renders history table sections when --json is false', async () => {
    const store = new SnapshotStore(cwd);
    store.saveRun(makeRun(true), ['test'], 100);

    const { ui, captured } = createCapturedUI();
    const res = await qaHistoryCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaHistoryFlags>({ flags: { limit: 10, json: false } }),
    );

    expect(res).toEqual({});
    expect(captured.success.length).toBeGreaterThan(0);
  });
});
