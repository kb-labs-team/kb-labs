import { describe, expect, it, vi } from 'vitest';
import type { IEntityRegistry } from '@kb-labs/plugin-contracts';
import type { ExecutionBackend, ExecutionRequest } from '@kb-labs/plugin-execution';
import { SandboxRunner } from '../sandbox-runner.js';

function makeRunner() {
  const execute = vi.fn(async (_req: ExecutionRequest) => ({
    ok: true as const,
    data: { ok: true },
    executionTimeMs: 5,
  }));

  const cliApi = {
    snapshot: () => ({
      manifests: [
        {
          pluginId: '@kb-labs/ops',
          pluginRoot: '/plugins/ops',
          manifest: {
            schema: 'kb.plugin/3',
            id: '@kb-labs/ops',
            version: '0.1.0',
            configSection: 'ops',
            permissions: {
              shell: { allow: ['ssh'] },
              quotas: { timeoutMs: 60_000 },
            },
            cron: {
              schedules: [
                {
                  id: 'ops-fast-collect',
                  schedule: '*/5 * * * *',
                  job: { type: 'ops-fast-collect', payload: {} },
                  permissions: { env: { read: ['KB_OPS_*'] } },
                },
              ],
            },
            jobs: {
              handlers: [
                {
                  id: 'ops-fast-collect',
                  describe: 'Fast collect',
                  handler: './jobs/fast-collect.js#default',
                  permissions: { network: { fetch: ['*'] } },
                },
              ],
            },
          },
        },
      ],
    }),
  } as unknown as IEntityRegistry;

  const runner = new SandboxRunner({
    backend: { execute } as unknown as ExecutionBackend,
    cliApi,
    workspaceRoot: '/platform',
  });

  return { runner, execute };
}

function makeRequest(uses: string) {
  return {
    spec: { id: 'execute', name: 'Execute handler', uses, with: { mode: 'fast' } },
    workspace: '/project',
    context: {
      runId: 'run-1',
      jobId: 'main',
      stepId: 'execute',
      attempt: 1,
      env: { KB_WORKSPACE_ROOT: '/project' },
      secrets: {},
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    },
  } as never;
}

describe('SandboxRunner — plugin job handler resolution', () => {
  it('resolves <pluginId>:<jobId> and job:<pluginId>:<jobId> with configSection and merged permissions', async () => {
    const { runner, execute } = makeRunner();

    for (const uses of ['@kb-labs/ops:ops-fast-collect', 'job:@kb-labs/ops:ops-fast-collect']) {
      const res = await runner.execute(makeRequest(uses));
      expect(res.status).toBe('success');
    }

    expect(execute).toHaveBeenCalledTimes(2);
    const req = execute.mock.calls[0]?.[0];
    expect(req?.handlerRef).toBe('./jobs/fast-collect.js#default');
    expect(req?.pluginRoot).toBe('/plugins/ops');
    expect(req?.descriptor.configSection).toBe('ops');
    expect(req?.descriptor.pluginId).toBe('@kb-labs/ops');
    expect(req?.descriptor.permissions).toMatchObject({
      shell: { allow: ['ssh'] },
      env: { read: ['KB_OPS_*'] },
      network: { fetch: ['*'] },
    });
    expect(req?.workspace).toEqual({ type: 'local', cwd: '/project' });
  });

  it('fails with Job handler not found when plugin exists but job id does not', async () => {
    const { runner } = makeRunner();
    const res = await runner.execute(makeRequest('@kb-labs/ops:missing-job'));
    expect(res.status).toBe('failed');
    expect(res.error?.message).toContain('Job handler not found: missing-job in plugin @kb-labs/ops');
  });

  it('fails with Unsupported uses format when prefix does not match any plugin', async () => {
    const { runner } = makeRunner();
    const res = await runner.execute(makeRequest('unknown:foo'));
    expect(res.status).toBe('failed');
    expect(res.error?.message).toContain('Unsupported uses format: unknown:foo');
  });
});
