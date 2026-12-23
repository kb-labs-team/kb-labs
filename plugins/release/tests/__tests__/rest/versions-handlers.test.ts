import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMockContext } from '@kb-labs/sdk/testing';
import { createInMemoryReleaseDb } from '../helpers/in-memory-db.js';
import type { IDocumentDatabase } from '@kb-labs/sdk';

let activeRepoRoot = '';
let activeDb: IDocumentDatabase | undefined;

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useDocumentDatabase: vi.fn(() => activeDb),
  };
});

import versionsHandler from '../../../src/rest/handlers/versions-handler.js';
import runsHandler from '../../../src/rest/handlers/runs-handler.js';
import versionPromoteHandler from '../../../src/rest/handlers/version-promote-handler.js';
import { upsertCiRuns, upsertPublishedVersions } from '../../../src/core/versions-db.js';
import { sha256Hex } from '../../../src/core/train/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup() {
  const root = join(tmpdir(), `kb-rel-rest-ver-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  activeDb = createInMemoryReleaseDb();
  return { root, db: activeDb };
}

describe('REST control plane handlers (S-407.1..S-407.4)', () => {
  // case: S-407.1
  it('lists published versions and CI runs from documentDatabase', async () => {
    const { root, db } = setup();
    const now = '2026-12-24T00:00:00.000Z';

    await upsertPublishedVersions({ repoRoot: root, db }, [
      {
        version: '2.120.1',
        channel: 'stable',
        scope: 'platform',
        smokeStatus: 'passed',
        publishedAt: '2026-10-15T10:00:00.000Z',
        syncedAt: now,
        artifacts: { npm: true, binaries: true },
      },
    ]);
    await upsertCiRuns({ repoRoot: root, db }, [
      {
        runId: '51224047962',
        workflow: 'Release — build immutable candidate',
        status: 'completed',
        conclusion: 'success',
        runUrl: 'https://github.com/kb-labs-team/kb-labs/actions/runs/51224047962',
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const ctx = createMockContext({ cwd: root });
    const verRes = await versionsHandler.execute(ctx as never, { query: { channel: 'stable' } } as never);
    expect(verRes.source).toBe('db');
    expect(verRes.versions).toHaveLength(1);
    expect(verRes.versions[0]?.version).toBe('2.120.1');

    const runsRes = await runsHandler.execute(ctx as never, { query: {} } as never);
    expect(runsRes.runs).toHaveLength(1);
    expect(runsRes.runs[0]?.runId).toBe('51224047962');
  });

  // case: S-407.3
  it('rejects version promotion without approval or with credential fields', async () => {
    const { root } = setup();
    const ctx = createMockContext({ cwd: root });

    await expect(
      versionPromoteHandler.execute(
        ctx as never,
        {
          params: { version: '2.122.0' },
          body: {
            target: 'stable',
            candidateRunId: '51224047962',
            candidateId: 'platform-2.122.0-stable-abc123456789',
            commit: 'a'.repeat(40),
            expectedDigest: sha256Hex('bundle'),
            npmToken: 'secret-token',
          },
        } as never,
      ),
    ).rejects.toThrow();

    await expect(
      versionPromoteHandler.execute(
        ctx as never,
        {
          params: { version: '2.122.0' },
          body: {
            target: 'stable',
            candidateRunId: '51224047962',
            candidateId: 'platform-2.122.0-stable-abc123456789',
            commit: 'a'.repeat(40),
            expectedDigest: sha256Hex('bundle'),
          },
        } as never,
      ),
    ).rejects.toThrow();
  });
});
