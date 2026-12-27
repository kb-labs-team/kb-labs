import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let activeRepoRoot = '';

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { upsertCiRuns } from '../../src/core/versions-db.js';
import runsListCommand, { type RunsListFlags } from '../../src/cli/commands/runs-list.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-runs-list-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:runs:list', () => {
  // audit: release-runs-list-empty-ui
  it('renders empty message to UI when no runs have been recorded', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = (await runsListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<RunsListFlags>({ flags: { json: false } }),
    )) as { runs: unknown[] };

    expect(res.runs).toEqual([]);
    expect(sideBox).toHaveBeenCalled();
  });

  // audit: release-runs-list-filters
  it('lists and filters recorded CI runs by version and limit', async () => {
    const now = new Date().toISOString();
    await upsertCiRuns({ repoRoot: cwd }, [
      {
        runId: '1001',
        workflow: 'release-build-candidate.yml',
        version: '1.2.0',
        status: 'completed',
        conclusion: 'success',
        runUrl: 'https://github.com/kb-labs-team/kb-labs/actions/runs/1001',
        createdAt: now,
        updatedAt: now,
      },
      {
        runId: '1002',
        workflow: 'release-public-canary.yml',
        version: '1.3.0',
        status: 'completed',
        conclusion: 'success',
        runUrl: 'https://github.com/kb-labs-team/kb-labs/actions/runs/1002',
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const { ui } = createCapturedUI();
    const res = (await runsListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<RunsListFlags>({ flags: { version: '1.3.0', limit: 5, json: true } }),
    )) as { runs: Array<{ runId: string; version?: string }> };

    expect(res.runs).toHaveLength(1);
    expect(res.runs[0]?.runId).toBe('1002');
    expect(res.runs[0]?.version).toBe('1.3.0');
  });
});
