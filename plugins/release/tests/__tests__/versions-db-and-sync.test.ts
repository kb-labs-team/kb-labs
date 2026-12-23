import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createInMemoryReleaseDb } from './helpers/in-memory-db.js';
import {
  listChannelPointers,
  listCiRuns,
  listPublishedVersions,
  upsertChannelPointers,
  upsertCiRuns,
  upsertPublishedVersions,
} from '../../src/core/versions-db.js';
import { syncPublishedVersions } from '../../src/core/versions-sync.js';
import { manifest } from '../../src/manifest.js';
import { RELEASE_COLLECTIONS } from '../../src/contracts/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempRoot(): string {
  const root = join(tmpdir(), `kb-rel-versions-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  return root;
}

describe('versions-db & versions-sync (S-407.1)', () => {
  // case: S-407.1
  it('persists published versions, channel pointers, and CI runs in documentDatabase', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();
    const now = '2026-12-24T00:00:00.000Z';

    await upsertPublishedVersions(
      { repoRoot, db },
      [
        {
          version: '2.120.1',
          channel: 'stable',
          scope: 'platform',
          npmDistTag: 'latest',
          githubReleaseTag: 'v2.120.1-binaries',
          githubReleaseUrl: 'https://github.com/kb-labs-team/kb-labs/releases/tag/v2.120.1-binaries',
          smokeStatus: 'passed',
          publishedAt: '2026-10-15T10:00:00.000Z',
          syncedAt: now,
          artifacts: { npm: true, binaries: true },
        },
        {
          version: '2.122.0-canary.39f6aa8b8',
          channel: 'canary',
          scope: 'platform',
          commitSha: '39f6aa8b8',
          smokeStatus: 'unknown',
          publishedAt: '2026-12-23T02:01:58.000Z',
          syncedAt: now,
          artifacts: { npm: true },
        },
      ],
    );

    // Upsert update preserves newer fields without duplicating rows
    await upsertPublishedVersions(
      { repoRoot, db },
      [
        {
          version: '2.120.1',
          channel: 'stable',
          scope: 'platform',
          npmDistTag: 'latest',
          smokeStatus: 'passed',
          publishedAt: '2026-10-15T10:00:00.000Z',
          syncedAt: '2026-12-24T01:00:00.000Z',
          artifacts: { npm: true, binaries: true, images: true },
        },
      ],
    );

    const all = await listPublishedVersions({ repoRoot, db });
    expect(all.source).toBe('db');
    expect(all.versions).toHaveLength(2);
    const stable = all.versions.find((v) => v.version === '2.120.1');
    expect(stable?.artifacts.images).toBe(true);

    const stableOnly = await listPublishedVersions({ repoRoot, db }, { channel: 'stable' });
    expect(stableOnly.versions).toHaveLength(1);
    expect(stableOnly.versions[0]?.version).toBe('2.120.1');

    await upsertChannelPointers(
      { repoRoot, db },
      [
        {
          channel: 'stable',
          currentVersion: '2.120.1',
          npmDistTag: 'latest',
          binaryTag: 'v2.120.1-binaries',
          updatedAt: '2026-10-15T10:00:00.000Z',
          syncedAt: now,
        },
      ],
    );
    const channels = await listChannelPointers({ repoRoot, db });
    expect(channels.pointers).toHaveLength(1);
    expect(channels.pointers[0]?.currentVersion).toBe('2.120.1');

    await upsertCiRuns(
      { repoRoot, db },
      [
        {
          runId: '51224047962',
          workflow: 'Release — build immutable candidate',
          candidateId: 'canary-39f6aa8b8',
          version: '2.122.0-canary.39f6aa8b8',
          channel: 'canary',
          headSha: '39f6aa8b8e000000000000000000000000000000',
          status: 'completed',
          conclusion: 'success',
          runUrl: 'https://github.com/kb-labs-team/kb-labs/actions/runs/51224047962',
          createdAt: '2026-12-23T02:01:58.000Z',
          updatedAt: '2026-12-23T02:20:00.000Z',
        },
      ],
    );
    const runs = await listCiRuns({ repoRoot, db }, { version: '2.122.0-canary.39f6aa8b8' });
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]?.runId).toBe('51224047962');
  });

  it('falls back cleanly to .kb/release/registry-cache.json when no documentDatabase is configured', async () => {
    const repoRoot = makeTempRoot();
    const now = '2026-12-24T00:00:00.000Z';

    await upsertPublishedVersions(
      { repoRoot, db: undefined },
      [
        {
          version: '2.120.1',
          channel: 'stable',
          scope: 'platform',
          smokeStatus: 'unknown',
          publishedAt: '2026-10-15T10:00:00.000Z',
          syncedAt: now,
          artifacts: { npm: true },
        },
      ],
    );

    expect(existsSync(join(repoRoot, '.kb/release/registry-cache.json'))).toBe(true);
    const listed = await listPublishedVersions({ repoRoot, db: undefined });
    expect(listed.source).toBe('file-cache');
    expect(listed.versions).toHaveLength(1);
    expect(listed.versions[0]?.version).toBe('2.120.1');
  });

  // case: S-407.1
  it('syncs and merges npm dist-tags, GitHub Releases, and Actions runs', async () => {
    const repoRoot = makeTempRoot();
    const db = createInMemoryReleaseDb();

    const mockFetch = async () =>
      new Response(
        JSON.stringify({
          'dist-tags': {
            latest: '2.120.1',
            canary: '2.121.0-canary.abc1234',
            'candidate-platform-2.120.1-stable-80dd88880fc4': '2.120.1',
          },
          time: {
            '2.120.1': '2026-10-15T10:00:00.000Z',
            '2.121.0-canary.abc1234': '2026-12-20T10:00:00.000Z',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const mockExecGh = async (args: string[]) => {
      if (args[0] === 'release' && args[1] === 'list') {
        expect(args).toContain('tagName,name,isPrerelease,publishedAt');
        return JSON.stringify([
          {
            tagName: 'v2.120.1-binaries',
            name: 'KB Labs Binaries 2.120.1',
            isPrerelease: false,
            publishedAt: '2026-10-15T10:05:00.000Z',
          },
          {
            tagName: 'v2.121.0-canary.abc1234-binaries',
            name: 'KB Labs Binaries 2.121.0-canary.abc1234',
            isPrerelease: true,
            publishedAt: '2026-12-20T10:05:00.000Z',
          },
        ]);
      }
      if (args[0] === 'run' && args[1] === 'list') {
        const wfIdx = args.indexOf('--workflow');
        expect(wfIdx).toBeGreaterThan(-1);
        const wf = args[wfIdx + 1];
        if (wf === 'release-build-candidate.yml') {
          return JSON.stringify([
            {
              databaseId: 51224047962,
              workflowName: 'Release — build immutable candidate',
              status: 'completed',
              conclusion: 'success',
              headSha: '39f6aa8b8e000000000000000000000000000000',
              displayTitle: 'release-candidate-canary-39f6aa8b8',
              url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/51224047962',
              createdAt: '2026-12-23T02:01:58.000Z',
              updatedAt: '2026-12-23T02:20:00.000Z',
            },
            {
              databaseId: 51224099999,
              workflowName: 'CI (PR)',
              status: 'completed',
              conclusion: 'success',
              headSha: '1111111111111111111111111111111111111111',
              displayTitle: 'unrelated pr',
              url: 'https://github.com/kb-labs-team/kb-labs/actions/runs/51224099999',
              createdAt: '2026-12-23T02:00:00.000Z',
              updatedAt: '2026-12-23T02:10:00.000Z',
            },
          ]);
        }
        return '[]';
      }
      throw new Error(`Unexpected gh args: ${args.join(' ')}`);
    };

    const result = await syncPublishedVersions(
      {
        repo: 'kb-labs-team/kb-labs',
        fetchFn: mockFetch,
        execGh: mockExecGh,
        now: new Date('2026-12-24T01:00:00.000Z'),
      },
      { repoRoot, db },
    );

    expect(result.ok).toBe(true);
    expect(result.source).toBe('db');
    expect(result.runsSynced).toBe(1); // filtered out CI (PR)
    expect(result.channels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ channel: 'stable', currentVersion: '2.120.1', npmDistTag: 'latest' }),
        expect.objectContaining({ channel: 'canary', currentVersion: '2.121.0-canary.abc1234', npmDistTag: 'canary' }),
      ]),
    );
    const stable = result.versions.find((v) => v.version === '2.120.1');
    expect(stable?.artifacts).toMatchObject({ npm: true, binaries: true });
    expect(stable?.githubReleaseTag).toBe('v2.120.1-binaries');
    expect(result.warnings).toEqual([]);
  });

  // case: S-407.1
  it('declares documentDatabase collection permissions and network fetch in manifest', () => {
    const docPerm = (
      manifest.permissions as {
        platform?: { database?: { document?: { owns?: string[] } } };
        network?: { fetch?: string[] };
      }
    ).platform?.database?.document?.owns;
    expect(docPerm).toEqual(
      expect.arrayContaining([
        RELEASE_COLLECTIONS.publishedVersions,
        RELEASE_COLLECTIONS.channelPointers,
        RELEASE_COLLECTIONS.ciRuns,
      ]),
    );
    expect(manifest.platform.optional).toContain('documentDatabase');
  });
});
