import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import type { ShellAPI } from '@kb-labs/sdk';
import { computeFlowReleaseStatus } from '../../src/core/status.js';
import { initTempGitRepo } from './helpers/fixture-helpers.js';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()!();
  }
});

function createRealGitShell(): ShellAPI {
  return {
    async exec(command: string, args: string[] = [], options?: { cwd?: string }) {
      const stdout = execFileSync(command, args, {
        cwd: options?.cwd,
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { ok: true, code: 0, stdout, stderr: '' };
    },
  };
}

describe('release status', () => {
  // case: S-377.2
  it('reports the latest RC as Git evidence only', async () => {
    const repo = initTempGitRepo('kb-status-rc-', {
      tags: [
        'release/platform/1.2.3/published',
        'release/platform/1.3.0-rc.2/published',
        'release/platform/1.3.0-rc.10/published',
      ],
    });
    cleanups.push(repo.cleanup);
    const expectedCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo.root,
      encoding: 'utf-8',
    }).trim();

    const status = await computeFlowReleaseStatus({
      cwd: repo.root,
      flow: 'platform',
      config: { flows: { platform: { tagPattern: 'release/{flow}/{version}/published' } } },
      shell: createRealGitShell(),
    });
    expect(status.gitRc).toEqual({
      source: 'git',
      validation: 'unknown',
      stableDecision: 'unknown',
      tag: 'release/platform/1.3.0-rc.10/published',
      commit: expectedCommit,
    });
  });

  // case: S-377.1
  it('reports the last stable tag with a custom suffix even when a newer RC exists', async () => {
    const repo = initTempGitRepo('kb-status-stable-', {
      tags: [
        'release/platform/1.2.3/published',
        'release/platform/1.3.0-rc.1/published',
        'release/platform/1.4.0/other',
      ],
    });
    cleanups.push(repo.cleanup);
    const expectedCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo.root,
      encoding: 'utf-8',
    }).trim();
    const expectedDate = execFileSync('git', ['log', '-1', '--format=%cI', 'release/platform/1.2.3/published'], {
      cwd: repo.root,
      encoding: 'utf-8',
    }).trim();

    const status = await computeFlowReleaseStatus({
      cwd: repo.root,
      flow: 'platform',
      config: { flows: { platform: { tagPattern: 'release/{flow}/{version}/published' } } },
      shell: createRealGitShell(),
    });
    expect(status.git).toEqual({
      tag: 'release/platform/1.2.3/published',
      version: '1.2.3',
      commit: expectedCommit,
      committedAt: expectedDate,
    });
  });
});
