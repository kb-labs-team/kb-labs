import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { createMockContext } from '@kb-labs/sdk/testing';

let activeRepoRoot = '';
let activeConfig: Record<string, unknown> | undefined;
const discoverSpy = vi.fn();

vi.mock('../../../src/shared/utils.js', () => ({
  findRepoRoot: vi.fn(async () => activeRepoRoot),
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    findRepoRoot: vi.fn(async () => activeRepoRoot),
    useConfig: vi.fn(async () => activeConfig),
  };
});

vi.mock('../../../src/core/reliability-sync.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    discoverGitHubWorkflows: (...args: unknown[]) => discoverSpy(...args),
  };
});

import settingsDiscoverWorkflowsHandler from '../../../src/rest/handlers/settings-discover-workflows-handler.js';

const tempDirs: string[] = [];

afterEach(() => {
  activeConfig = undefined;
  discoverSpy.mockReset();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeRoot(): string {
  const root = join(tmpdir(), `kb-rel-discover-${randomBytes(4).toString('hex')}`);
  tempDirs.push(root);
  mkdirSync(root, { recursive: true });
  activeRepoRoot = root;
  return root;
}

describe('POST /settings/discover-workflows handler (S-466.1)', () => {
  // case: S-466.1
  it('discovers workflows for explicit or configured repository with suggestions', async () => {
    const root = makeRoot();
    activeConfig = { repository: 'acme/from-config' };
    discoverSpy.mockResolvedValue({
      repo: 'acme/explicit',
      workflows: [
        {
          id: 10,
          name: 'Release Publish',
          path: '.github/workflows/release-publish.yml',
          state: 'active',
          suggestedOperation: 'publish',
          suggestedTrack: 'npm',
          suggestedChannel: 'stable',
        },
      ],
    });

    const ctx = createMockContext({ cwd: root });
    const res = await settingsDiscoverWorkflowsHandler.execute(
      ctx as never,
      { body: { repo: 'acme/explicit' } } as never,
    );

    expect(discoverSpy).toHaveBeenCalledWith({ repo: 'acme/explicit' });
    expect(res.repo).toBe('acme/explicit');
    expect(res.workflows).toHaveLength(1);
    expect(res.workflows[0]?.suggestedOperation).toBe('publish');
  });

  // case: S-466.1
  it('rejects credential keys in request body', async () => {
    const root = makeRoot();
    const ctx = createMockContext({ cwd: root });

    await expect(
      settingsDiscoverWorkflowsHandler.execute(
        ctx as never,
        { body: { repo: 'acme/explicit', githubToken: 'nope' } } as never,
      ),
    ).rejects.toThrow(/githubToken/i);
  });
});
