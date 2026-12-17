import { describe, expect, it, vi } from 'vitest';
import type { ShellAPI } from '@kb-labs/sdk';
import { computeFlowReleaseStatus } from '../../src/core/status.js';

vi.mock('../../src/core/planner.js', () => ({
  mergeConfigWithFlow: () => ({}),
  discoverCurrentPackages: async () => [],
}));

describe('release status', () => {
  // case: S-377.2
  it('reports the latest RC as Git evidence only', async () => {
    const exec = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === 'tag') return { ok: true, stdout: 'release/platform/1.3.0-rc.2/published\nrelease/platform/1.3.0-rc.10/published\nrelease/platform/1.2.3/published\n' };
      if (args[0] === 'rev-list') return { ok: true, stdout: (args[3]?.includes('rc.10') ? 'b' : 'a').repeat(40) };
      if (args[0] === 'log') return { ok: true, stdout: '2026-12-18T00:00:00Z' };
      throw new Error('Unexpected git command');
    });
    const status = await computeFlowReleaseStatus({
      cwd: '/tmp', flow: 'platform',
      config: { flows: { platform: { tagPattern: 'release/{flow}/{version}/published' } } },
      shell: { exec } as unknown as ShellAPI,
    });
    expect(status.gitRc).toEqual({ source: 'git', validation: 'unknown', stableDecision: 'unknown', tag: 'release/platform/1.3.0-rc.10/published', commit: 'b'.repeat(40) });
  });

  // case: S-377.1
  it('reports the last stable tag with a custom suffix even when a newer RC exists', async () => {
    const exec = vi.fn(async (_command: string, args: string[]) => {
      if (args[0] === 'tag') return { ok: true, stdout: 'release/platform/1.2.3/published\nrelease/platform/1.3.0-rc.1/published\nrelease/platform/1.4.0/other\n' };
      if (args[0] === 'rev-list') return { ok: true, stdout: 'a'.repeat(40) };
      if (args[0] === 'log') return { ok: true, stdout: '2026-12-18T00:00:00Z' };
      throw new Error('Unexpected git command');
    });
    const status = await computeFlowReleaseStatus({
      cwd: '/tmp',
      flow: 'platform',
      config: { flows: { platform: { tagPattern: 'release/{flow}/{version}/published' } } },
      shell: { exec } as unknown as ShellAPI,
    });
    expect(status.git).toEqual({
      tag: 'release/platform/1.2.3/published', version: '1.2.3',
      commit: 'a'.repeat(40), committedAt: '2026-12-18T00:00:00Z',
    });
    expect(exec).toHaveBeenCalledWith('git', ['rev-list', '-n', '1', 'release/platform/1.2.3/published'], { cwd: '/tmp' });
  });
});
