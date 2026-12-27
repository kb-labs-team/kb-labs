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
import qaRegressionsCommand from '../../src/cli/commands/qa-regressions.js';
import type { QaRegressionsFlags } from '../../src/cli/commands/flags.js';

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
  cwd = mkdtempSync(join(tmpdir(), 'qa-regressions-cli-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('qa:regressions', () => {
  // audit: qa-regressions-none
  it('returns hasRegressions: false when consecutive runs pass', async () => {
    const store = new SnapshotStore(cwd);
    store.saveRun(makeRun(true), ['test'], 100);
    store.saveRun(makeRun(true), ['test'], 100);

    const { ui, captured } = createCapturedUI();
    const res = await qaRegressionsCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaRegressionsFlags>({ flags: { json: false } }),
    );

    expect(res).toMatchObject({ hasRegressions: false });
    expect(captured.success.length).toBeGreaterThan(0);
  });

  // audit: qa-regressions-detected
  it('returns KB_RUNTIME_COMMAND_FAILED when a previously passing task fails', async () => {
    const store = new SnapshotStore(cwd);
    store.saveRun(makeRun(true), ['test'], 100);
    store.saveRun(makeRun(false), ['test'], 100);

    const { ui } = createCapturedUI();
    const res = await qaRegressionsCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<QaRegressionsFlags>({ flags: { json: true } }),
    );

    expect(res).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Regressions found' },
    });
  });
});
