import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CommandFailure } from '@kb-labs/sdk/contracts';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    useConfig: vi.fn().mockResolvedValue(null),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { SnapshotStore } from '../../../src/core/index.js';
import e2eFlakyCommand from '../../../src/cli/commands/qa-e2e-flaky.js';
import type { QaE2eFlakyFlags } from '../../../src/cli/commands/flags.js';
import { PATHS, type E2eFlakySnapshot } from '../../../src/contracts/index.js';

function snap(ts: string, cases: E2eFlakySnapshot['cases']): E2eFlakySnapshot {
  return { kind: 'e2e-flaky', id: ts, timestamp: ts, durationMs: 1000, cases };
}

const HISTORY: E2eFlakySnapshot[] = [
  snap('t1', [
    { suite: 'gw', spec: 'a.spec.ts', testId: 'A-1', title: 'A-1 title', outcome: 'passed', attempts: [{ status: 'passed', retry: 0, durationMs: 100 }] },
  ]),
  snap('t2', [
    {
      suite: 'gw', spec: 'a.spec.ts', testId: 'A-1', title: 'A-1 title', outcome: 'flaky',
      attempts: [
        { status: 'failed', retry: 0, durationMs: 9000, errorCategory: 'infra-timeout', errorMessage: 'ECONNREFUSED' },
        { status: 'passed', retry: 1, durationMs: 100 },
      ],
    },
  ]),
];

const roots: string[] = [];

function makeRoot(seedHistory = false): string {
  const root = mkdtempSync(join(tmpdir(), 'qa-e2e-flaky-'));
  roots.push(root);
  if (seedHistory) {
    const file = join(root, PATHS.SNAPSHOTS_E2E_FLAKY);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(HISTORY, null, 2), 'utf-8');
  }
  return root;
}

function stubGit(execMock: ReturnType<typeof vi.fn>) {
  execMock.mockImplementation(async (cmd: string, args: string[]) => {
    if (cmd === 'git' && args[0] === 'show') {
      return { ok: true, code: 0, stdout: '[]', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--short') {
      return { ok: true, code: 0, stdout: 'abc123\n', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
      return { ok: true, code: 0, stdout: 'main\n', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'log') {
      return { ok: true, code: 0, stdout: 'test\n', stderr: '' };
    }
    return { ok: true, code: 0, stdout: '', stderr: '' };
  });
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe('qa:e2e-flaky', () => {
  it('QEF-01: --agent returns a compact overview, not full per-attempt detail', async () => {
    const cwd = makeRoot(true);
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });

    const result = await e2eFlakyCommand.execute(ctx as never, mockCLIInput<QaE2eFlakyFlags>({ flags: { agent: true } }));

    const overview = result as { top: unknown[]; totalCases: number };
    expect(overview.totalCases).toBe(1);
    expect(Array.isArray(overview.top)).toBe(true);
    // Overview must stay compact — no raw per-attempt payload leaking into the default view.
    expect(JSON.stringify(overview)).not.toContain('ECONNREFUSED');
  });

  it('QEF-02: --case drills into full attempt history for one case', async () => {
    const cwd = makeRoot(true);
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });

    const result = await e2eFlakyCommand.execute(
      ctx as never,
      mockCLIInput<QaE2eFlakyFlags>({ flags: { agent: true, case: 'gw/a.spec.ts#A-1' } }),
    );

    const timeline = result as { caseKey: string; history: unknown[] };
    expect(timeline.caseKey).toBe('gw/a.spec.ts#A-1');
    expect(timeline.history).toHaveLength(2);
    expect(JSON.stringify(timeline)).toContain('ECONNREFUSED');
  });

  it('QEF-03: --case for an unknown case errors with exitCode 1', async () => {
    const cwd = makeRoot(true);
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });

    const result = await e2eFlakyCommand.execute(
      ctx as never,
      mockCLIInput<QaE2eFlakyFlags>({ flags: { case: 'gw/unknown.spec.ts#X-1' } }),
    );

    expect(result as CommandFailure).toMatchObject({ ok: false, error: { message: expect.stringContaining('No history was found') } });
  });

  it('QEF-04: --ingest merges shard flaky-report.json files and saves a snapshot', async () => {
    const cwd = makeRoot();
    // Mirrors `actions/download-artifact` with merge-multiple: false — each shard's
    // flaky-report.json lands in its own artifact-named subdirectory.
    const dir = makeRoot();
    mkdirSync(join(dir, 'flaky-report-gateway-12345'));
    writeFileSync(
      join(dir, 'flaky-report-gateway-12345', 'flaky-report.json'),
      JSON.stringify([{ suite: 'gw', spec: 'a.spec.ts', testId: 'A-1', title: 'A-1', outcome: 'passed', attempts: [] }]),
    );
    mkdirSync(join(dir, 'flaky-report-mcp-12345'));
    writeFileSync(
      join(dir, 'flaky-report-mcp-12345', 'flaky-report.json'),
      JSON.stringify([{ suite: 'mcp', spec: 'b.spec.ts', testId: 'B-1', title: 'B-1', outcome: 'passed', attempts: [] }]),
    );

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    stubGit(vi.mocked(ctx.api.shell.exec));

    const result = await e2eFlakyCommand.execute(ctx as never, mockCLIInput<QaE2eFlakyFlags>({ flags: { ingest: dir } }));

    expect(result).toMatchObject({ kind: 'e2e-flaky', cases: expect.any(Array) });
    const history = new SnapshotStore(cwd).loadE2eFlakyHistory();
    expect(history).toHaveLength(1);
    expect(history[0]!.cases.map(c => c.testId).sort()).toEqual(['A-1', 'B-1']);
  });

  it('QEF-05: --sync surfaces a clear error when the ci-data branch does not exist yet', async () => {
    const cwd = makeRoot();
    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    vi.mocked(ctx.api.shell.exec).mockResolvedValueOnce({ ok: false, code: 1, stdout: '', stderr: 'unknown ref' } as never);

    const result = await e2eFlakyCommand.execute(ctx as never, mockCLIInput<QaE2eFlakyFlags>({ flags: { sync: true } }));

    expect(result as CommandFailure).toMatchObject({
      ok: false,
      error: { code: 'KB_RUNTIME_COMMAND_FAILED', message: 'Flaky report sync failed.', hint: expect.any(String) },
    });
  });

  it('QEF-06: --sync and --ingest compose — sync runs instead of being silently skipped by ingest', async () => {
    const cwd = makeRoot();
    const dir = makeRoot();
    mkdirSync(join(dir, 'flaky-report-gateway-1'));
    writeFileSync(
      join(dir, 'flaky-report-gateway-1', 'flaky-report.json'),
      JSON.stringify([{ suite: 'gw', spec: 'a.spec.ts', testId: 'A-1', title: 'A-1', outcome: 'passed', attempts: [] }]),
    );

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });
    stubGit(vi.mocked(ctx.api.shell.exec));

    const result = await e2eFlakyCommand.execute(
      ctx as never,
      mockCLIInput<QaE2eFlakyFlags>({ flags: { sync: true, ingest: dir } }),
    );

    expect(result).toMatchObject({ kind: 'e2e-flaky', cases: expect.any(Array) });
    // Both must have run: sync (git fetch) and ingest (saved snapshot) — sync
    // must not be silently dropped just because --ingest was also passed.
    expect(ctx.api.shell.exec).toHaveBeenCalledWith('git', ['fetch', 'origin', 'ci-data'], expect.anything());
    const history = new SnapshotStore(cwd).loadE2eFlakyHistory();
    expect(history).toHaveLength(1);
    expect(history[0]!.cases.map(c => c.testId)).toEqual(['A-1']);
  });

  it('QEF-07: --ingest with no shard files found errors instead of saving an empty snapshot', async () => {
    const cwd = makeRoot();
    const dir = makeRoot();

    const { ui } = createCapturedUI();
    const ctx = createMockContext({ ui, cwd });

    const result = await e2eFlakyCommand.execute(ctx as never, mockCLIInput<QaE2eFlakyFlags>({ flags: { ingest: dir } }));

    expect(result as CommandFailure).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('No flaky-report.json files were found') },
    });
    expect(new SnapshotStore(cwd).loadE2eFlakyHistory()).toHaveLength(0);
  });
});
