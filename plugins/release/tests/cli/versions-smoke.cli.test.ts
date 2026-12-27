import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let activeRepoRoot = '';

const childProcessMock = vi.hoisted(() => ({
  execFile: vi.fn(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: childProcessMock.execFile,
  };
});

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb-labs/sdk')>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
  };
});

import { createCapturedUI, createMockContext, mockCLIInput } from '@kb-labs/sdk/testing';
import { listCiRuns } from '../../src/core/versions-db.js';
import versionsSmokeCommand, { type VersionsSmokeFlags } from '../../src/cli/commands/versions-smoke.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-versions-smoke-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
  let runListCalls = 0;
  childProcessMock.execFile.mockImplementation(
    (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
      if (args[0] === 'run' && args[1] === 'list') {
        runListCalls += 1;
        if (runListCalls === 1) {
          cb(null, { stdout: '[]', stderr: '' });
          return;
        }
        const now = new Date().toISOString();
        cb(null, {
          stdout: JSON.stringify([
            {
              databaseId: 9001,
              status: 'queued',
              conclusion: null,
              url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/9001',
              createdAt: now,
              updatedAt: now,
            },
          ]),
          stderr: '',
        });
        return;
      }
      cb(null, { stdout: '', stderr: '' });
    },
  );
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:versions:smoke', () => {
  // audit: release-versions-smoke-dispatch
  it('dispatches public canary smoke workflow via gh and records the CI run', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = (await versionsSmokeCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<VersionsSmokeFlags>({
        flags: { version: '2.3.0', repo: 'kb-labs-team/kb-labs', 'live-llm': false, json: false },
      }),
    )) as { version: string; runId: string; workflow: string };

    expect(res.version).toBe('2.3.0');
    expect(res.runId).toBe('9001');
    expect(res.workflow).toBe('release-public-canary.yml');
    expect(sideBox).toHaveBeenCalled();

    const runs = await listCiRuns({ repoRoot: cwd }, { limit: 10 });
    expect(runs.runs.some((r) => r.runId === '9001')).toBe(true);
  });

  // audit: release-versions-smoke-invalid-version
  it('rejects invalid version strings before invoking gh', async () => {
    childProcessMock.execFile.mockClear();
    const { ui } = createCapturedUI();
    await expect(
      versionsSmokeCommand.execute(
        createMockContext({ ui, cwd }) as never,
        mockCLIInput<VersionsSmokeFlags>({ flags: { version: 'invalid!!version', json: true } }),
      ),
    ).rejects.toThrow(/Invalid version/i);
    expect(childProcessMock.execFile).not.toHaveBeenCalled();
  });
});
