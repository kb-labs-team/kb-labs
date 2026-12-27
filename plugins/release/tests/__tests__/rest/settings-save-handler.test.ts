import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMockContext } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/sdk';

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

vi.mock('../../../src/core/reliability-sync.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    hasGitHubAuth: vi.fn(async () => false),
  };
});

import settingsSaveHandler from '../../../src/rest/handlers/settings-save-handler.js';

const tempDirs: string[] = [];

afterEach(() => {
  activeDb = undefined;
  activeConfig = undefined;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-settings-save-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

describe('PUT /settings handler (S-462.1)', () => {
  // case: S-462.1
  it('persists valid settings and returns updated response with updatedAt', async () => {
    const root = makeRoot();
    const ctx = createMockContext({ cwd: root });

    const res = await settingsSaveHandler.execute(
      ctx as never,
      {
        body: {
          repository: 'acme/widgets',
          channels: {
            stableTag: 'latest',
            canaryTag: 'next',
            requireApproval: true,
            requireSmokeBeforePromote: true,
          },
          reliability: {
            minSampleSize: 10,
            staleAfterHours: 6,
            maxSyncRuns: 30,
            maxJobDetailFetches: 15,
            cfrScope: 'all',
            eligibleRerunJobs: [],
            workflowMappings: [],
          },
        },
      } as never,
    );

    expect(existsSync(join(root, '.kb/release/settings.json'))).toBe(true);
    expect(res.settings.repository).toBe('acme/widgets');
    expect(res.settings.reliability.cfrScope).toBe('all');
    expect(res.updatedAt).toBeTruthy();
    expect(res.readiness).toEqual({
      githubAuthAvailable: false,
      documentDatabaseAvailable: false,
    });
  });

  // case: S-462.1
  it('rejects both snake_case and camelCase credential keys', async () => {
    const root = makeRoot();
    const ctx = createMockContext({ cwd: root });

    for (const key of [
      'github_token',
      'githubToken',
      'npm_token',
      'npmToken',
      'node_auth_token',
      'nodeAuthToken',
      'gh_token',
      'ghToken',
      'auth_token',
      'authToken',
      'access_token',
      'accessToken',
      'api_key',
      'apiKey',
      'private_key',
      'privateKey',
      'secret',
      'password',
      'authorization',
      'bearer',
      'otp',
    ]) {
      await expect(
        settingsSaveHandler.execute(
          ctx as never,
          { body: { repository: 'acme/widgets', [key]: 'redacted-test-value' } } as never,
        ),
      ).rejects.toThrow();
    }
  });
});
