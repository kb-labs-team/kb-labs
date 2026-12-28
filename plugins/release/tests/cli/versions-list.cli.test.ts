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
import { upsertChannelPointers, upsertPublishedVersions } from '../../src/core/versions-db.js';
import versionsListCommand, { type VersionsListFlags } from '../../src/cli/commands/versions-list.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'rel-versions-list-'));
  mkdirSync(cwd, { recursive: true });
  activeRepoRoot = cwd;
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

describe('release:versions:list', () => {
  // audit: release-versions-list-empty
  it('returns empty versions and channels with UI sideBox when cache is empty', async () => {
    const { ui } = createCapturedUI();
    const sideBox = vi.fn();
    ui.sideBox = sideBox;
    const res = (await versionsListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<VersionsListFlags>({ flags: { json: false } }),
    )) as { versions: unknown[]; channels: unknown[] };

    expect(res.versions).toEqual([]);
    expect(res.channels).toEqual([]);
    expect(sideBox).toHaveBeenCalled();
  });

  // audit: release-versions-list-filtered
  it('returns synced versions filtered by channel alongside channel pointers', async () => {
    const now = new Date().toISOString();
    await upsertPublishedVersions({ repoRoot: cwd }, [
      {
        version: '2.1.0',
        channel: 'stable',
        scope: 'platform',
        npmDistTag: 'latest',
        smokeStatus: 'passed',
        publishedAt: now,
        syncedAt: now,
        artifacts: { npm: true },
      },
      {
        version: '2.2.0-canary.1',
        channel: 'canary',
        scope: 'platform',
        npmDistTag: 'canary',
        smokeStatus: 'pending',
        publishedAt: now,
        syncedAt: now,
        artifacts: { npm: true },
      },
    ]);
    await upsertChannelPointers({ repoRoot: cwd }, [
      { channel: 'stable', currentVersion: '2.1.0', npmDistTag: 'latest', updatedAt: now, syncedAt: now },
    ]);

    const { ui } = createCapturedUI();
    const res = (await versionsListCommand.execute(
      createMockContext({ ui, cwd }) as never,
      mockCLIInput<VersionsListFlags>({ flags: { channel: 'stable', json: true } }),
    )) as {
      versions: Array<{ version: string; channel: string }>;
      channels: Array<{ channel: string; currentVersion: string }>;
    };

    expect(res.versions).toHaveLength(1);
    expect(res.versions[0]).toMatchObject({ version: '2.1.0', channel: 'stable' });
    expect(res.channels[0]).toMatchObject({ channel: 'stable', currentVersion: '2.1.0' });
  });
});
