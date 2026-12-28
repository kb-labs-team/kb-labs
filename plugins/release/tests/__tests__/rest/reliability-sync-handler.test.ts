import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMockContext } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/sdk';
import { createInMemoryReleaseDb } from '../helpers/in-memory-db.js';

let activeRepoRoot = '';
let activeDb: IDocumentDatabase | undefined;
let activeConfig: Record<string, unknown> | undefined;

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useDocumentDatabase: vi.fn(() => activeDb),
    useConfig: vi.fn(async () => activeConfig),
  };
});

import reliabilitySyncHandler from '../../../src/rest/handlers/reliability-sync-handler.js';

const tempDirs: string[] = [];

afterEach(() => {
  activeDb = undefined;
  activeConfig = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-rest-sync-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

describe('POST /reliability/sync handler (S-465.2, S-465.4)', () => {
  it('rejects request bodies containing credential fields', async () => {
    const root = makeRoot();
    activeDb = createInMemoryReleaseDb();
    const ctx = createMockContext({ cwd: root });

    await expect(
      reliabilitySyncHandler.execute(
        ctx as never,
        { body: { repo: 'acme/demo', github_token: 'redacted-test-value' } } as never,
      ),
    ).rejects.toThrow(/github_token/i);

    await expect(
      reliabilitySyncHandler.execute(
        ctx as never,
        { body: { repo: 'acme/demo', githubToken: 'redacted-test-value' } } as never,
      ),
    ).rejects.toThrow(/githubToken/i);

    await expect(
      reliabilitySyncHandler.execute(
        ctx as never,
        { body: { repo: 'acme/demo', npm_token: 'redacted-test-value' } } as never,
      ),
    ).rejects.toThrow(/npm_token/i);

    await expect(
      reliabilitySyncHandler.execute(
        ctx as never,
        { body: { repo: 'acme/demo', npmToken: 'redacted-test-value' } } as never,
      ),
    ).rejects.toThrow(/npmToken/i);

    await expect(
      reliabilitySyncHandler.execute(
        ctx as never,
        { body: { repo: 'acme/demo', note: `ghp_${'a'.repeat(24)}` } } as never,
      ),
    ).rejects.toThrow(/credential/i);
  });

  // case: S-465.2
  it('returns honest unavailable degraded sync response when documentDatabase is missing', async () => {
    const root = makeRoot();
    activeDb = undefined;
    activeConfig = {};
    const ctx = createMockContext({ cwd: root });

    const res = await reliabilitySyncHandler.execute(
      ctx as never,
      { body: { repo: 'acme/demo', limit: 10 } } as never,
    );

    expect(res.ok).toBe(false);
    expect(res.storageStatus).toBe('unavailable');
    expect(res.healthState).toBe('degraded');
    expect(res.repo).toBe('acme/demo');
    expect(res.executionsSynced).toBe(0);
    expect(res.warnings.length).toBeGreaterThan(0);
  });

  it('rejects invalid repo format in sync request body', async () => {
    const root = makeRoot();
    activeDb = createInMemoryReleaseDb();
    const ctx = createMockContext({ cwd: root });

    await expect(
      reliabilitySyncHandler.execute(
        ctx as never,
        { body: { repo: 'not-owner-slash-repo' } } as never,
      ),
    ).rejects.toThrow();
  });
});
