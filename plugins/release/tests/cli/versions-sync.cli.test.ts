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
import { listPublishedVersions } from '../../src/core/versions-db.js';
import versionsSyncCommand, { type VersionsSyncFlags } from '../../src/cli/commands/versions-sync.js';

let cwd: string;
const origFetch = globalThis.fetch;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-versions-sync-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;

  globalThis.fetch = vi.fn().mockResolvedValue(
    new Response(
      JSON.stringify({
        'dist-tags': { latest: '2.5.0', canary: '2.6.0-canary.1' },
        time: {
          '2.5.0': '2026-05-01T10:00:00.000Z',
          '2.6.0-canary.1': '2026-05-02T10:00:00.000Z',
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  ) as unknown as typeof fetch;

  childProcessMock.execFile.mockImplementation(
    (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, res: { stdout: string; stderr: string }) => void) => {
      if (args[0] === 'release' && args[1] === 'list') {
        cb(null, {
          stdout: JSON.stringify([
            {
              tagName: 'v2.5.0',
              publishedAt: '2026-05-01T10:00:00.000Z',
              isPrerelease: false,
              url: 'https://github.com/kb-labs-team/kb-labs/releases/tag/v2.5.0',
            },
          ]),
          stderr: '',
        });
        return;
      }
      cb(null, { stdout: '[]', stderr: '' });
    },
  );
});

afterEach(() => {
  globalThis.fetch = origFetch;
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:versions:sync', () => {
  // audit: release-versions-sync-merges-sources
  it('syncs npm dist-tags and GitHub releases into the local registry cache', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = (await versionsSyncCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<VersionsSyncFlags>({
        flags: { repo: 'kb-labs-team/kb-labs', package: '@kb-labs/cli-bin', limit: 10, json: false },
      }),
    )) as { versionsSynced: number; channelsSynced: number; warnings: string[] };

    expect(res.versionsSynced).toBeGreaterThanOrEqual(2);
    expect(res.channelsSynced).toBeGreaterThanOrEqual(1);
    expect(res.warnings).toEqual([]);
    expect(sideBox).toHaveBeenCalled();

    const listed = await listPublishedVersions({ repoRoot: cwd }, { limit: 10 });
    expect(listed.versions.some((v) => v.version === '2.5.0')).toBe(true);
  });
});
