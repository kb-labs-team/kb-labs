import { describe, it, expect } from 'vitest';
import { RELEASE_VERSIONS_MCP_TOOLS, invokeReleaseControlPlaneMcpTool } from '../../../src/mcp/tools.js';

describe('MCP control plane version tools (S-407.1, S-407.3, S-407.4)', () => {
  // case: S-407.1
  it('registers read/sync/smoke tools as non-mutating and promote as approval-gated', () => {
    const names = RELEASE_VERSIONS_MCP_TOOLS.map((t) => t.name);
    expect(names).toEqual([
      'release_versions_list',
      'release_versions_sync',
      'release_runs_list',
      'release_version_smoke',
      'release_version_promote',
    ]);

    const promote = RELEASE_VERSIONS_MCP_TOOLS.find((t) => t.name === 'release_version_promote');
    expect(promote?.mutating).toBe(true);
    expect(promote?.requiresHumanApproval).toBe(true);

    const smoke = RELEASE_VERSIONS_MCP_TOOLS.find((t) => t.name === 'release_version_smoke');
    expect(smoke?.mutating).toBe(false);
    expect(smoke?.requiresHumanApproval).toBe(false);
  });

  // case: S-407.3
  it('rejects raw credential fields on MCP control plane tools', async () => {
    await expect(
      invokeReleaseControlPlaneMcpTool(
        'release_version_promote',
        { repoRoot: '/tmp' },
        { version: '2.122.0', target: 'stable', githubToken: 'ghp_secret' },
      ),
    ).rejects.toThrow();
  });
});
