import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createToolRegistry } from '../../src/tools/index.js';
import { createCoreToolPack } from '../../src/core/tools/core-tool-pack.js';
import { authorizeTool } from '../../src/core/tools/tool-authority.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('plugin_propose_enable built-in agent tool (S-416.4)', () => {
  // case: S-416.4
  it('registers as a proposal-only tool and posts strictly { projectId, packageId, reason? } to Host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-agent-propose-'));
    roots.push(root);

    const calls: Array<{ url: string; method?: string; headers?: unknown; body?: string }> = [];
    const fetchImpl: typeof fetch = vi.fn(async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method,
        headers: init?.headers,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            proposalId: 'prop-42',
            activityId: 'act-42',
            interactionId: 'req-42',
            packageId: '@kb-labs/commit',
            status: 'pending',
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    });

    const registry = createToolRegistry({
      workingDir: root,
      sessionId: 'session-1',
      pluginEnableEndpoint: {
        projectId: 'proj-42',
        gatewayUrl: 'http://127.0.0.1:4000',
        headers: {
          authorization: 'Bearer kbl_pat_agent',
          'x-kb-internal-secret': 'must-not-forward',
        },
        fetchImpl,
      },
    });

    expect(registry.getToolNames()).toContain('plugin_propose_enable');
    const pack = createCoreToolPack(registry);
    const tool = pack.tools.find((t) => t.definition.function.name === 'plugin_propose_enable');
    expect(tool?.capability).toBe('mcp_settings');

    for (const mode of ['ask', 'auto', 'full'] as const) {
      expect(
        (await authorizeTool({ name: 'plugin_propose_enable', readOnly: false, capability: 'mcp_settings', input: {} }, mode)).allowed,
      ).toBe(true);
    }

    const ok = await registry.execute('plugin_propose_enable', {
      packageId: '@kb-labs/commit',
      reason: 'Draft commits from staged changes',
    });
    expect(ok.success).toBe(true);
    expect(JSON.parse(ok.output ?? '')).toMatchObject({
      proposalId: 'prop-42',
      interactionId: 'req-42',
      status: 'pending',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://127.0.0.1:4000/api/v1/plugins/propose-enable');
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers).toEqual({
      authorization: 'Bearer kbl_pat_agent',
      'content-type': 'application/json',
    });
    expect(JSON.parse(calls[0]!.body ?? '')).toEqual({
      projectId: 'proj-42',
      packageId: '@kb-labs/commit',
      reason: 'Draft commits from staged changes',
    });

    // Spoofed permission arguments are rejected before any HTTP call.
    const rejected = await registry.execute('plugin_propose_enable', {
      packageId: '@kb-labs/commit',
      permissions: ['SPOOFED'],
    });
    expect(rejected.success).toBe(false);
    expect(rejected.error).toContain('Unsupported arguments');
    expect(calls).toHaveLength(1);
  });
});
