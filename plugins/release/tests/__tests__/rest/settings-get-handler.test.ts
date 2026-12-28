import { afterEach, describe, expect, it, vi } from 'vitest';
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

import settingsGetHandler from '../../../src/rest/handlers/settings-get-handler.js';

const tempDirs: string[] = [];
const originalGitHubToken = process.env.GITHUB_TOKEN;

afterEach(() => {
  activeDb = undefined;
  activeConfig = undefined;
  if (originalGitHubToken === undefined) {
    delete process.env.GITHUB_TOKEN;
  } else {
    process.env.GITHUB_TOKEN = originalGitHubToken;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-settings-get-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

describe('GET /settings handler (S-466.1)', () => {
  // case: S-466.1
  it('returns merged settings, readiness booleans, and read-only checks/flows summaries', async () => {
    const root = makeRoot();
    process.env.GITHUB_TOKEN = 'test-token';
    activeDb = createInMemoryReleaseDb();
    activeConfig = {
      repository: 'acme/app',
      checks: [
        { id: 'lint', name: 'Lint', optional: true },
        { id: 'typecheck', name: 'Typecheck', blocking: true },
      ],
      flows: {
        main: { tagPattern: 'v{version}', versioningStrategy: 'lockstep', checks: [{ id: 'smoke' }] },
      },
    };

    const ctx = createMockContext({ cwd: root });
    const res = await settingsGetHandler.execute(ctx as never, {} as never);

    expect(res.settings.repository).toBe('acme/app');
    expect(res.settings.reliability.cfrScope).toBe('production');
    expect(res.readiness).toEqual({
      githubAuthAvailable: true,
      documentDatabaseAvailable: true,
    });
    expect(res.checksSummary).toEqual([
      { id: 'lint', name: 'Lint', optional: true },
      { id: 'typecheck', name: 'Typecheck', blocking: true },
    ]);
    expect(res.flowsSummary).toEqual([
      { id: 'main', tagPattern: 'v{version}', versioningStrategy: 'lockstep', checksCount: 1 },
    ]);
    expect(res.updatedAt).toBeNull();
  });
});
