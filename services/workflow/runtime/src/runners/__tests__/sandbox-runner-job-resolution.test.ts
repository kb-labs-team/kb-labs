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
  // case: S-185.6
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

  // case: S-185.6
  it('rejects reserved builtin: and workflow: prefixes instead of treating them as implicit job handlers', async () => {
    const execute = vi.fn(async (_req: ExecutionRequest) => ({
      ok: true as const,
      data: { ok: true },
      executionTimeMs: 5,
    }));
    const cliApi = {
      snapshot: () => ({
        manifests: [
          {
            pluginId: 'builtin',
            pluginRoot: '/plugins/builtin',
            manifest: {
              schema: 'kb.plugin/3',
              id: 'builtin',
              version: '0.1.0',
              jobs: { handlers: [{ id: 'custom', describe: 'Should not match', handler: './job.js#default' }] },
            },
          },
          {
            pluginId: 'workflow',
            pluginRoot: '/plugins/workflow',
            manifest: {
              schema: 'kb.plugin/3',
              id: 'workflow',
              version: '0.1.0',
              jobs: { handlers: [{ id: 'custom', describe: 'Should not match', handler: './job.js#default' }] },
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

    for (const uses of ['builtin:custom', 'workflow:custom']) {
      const res = await runner.execute(makeRequest(uses));
      expect(res.status).toBe('failed');
      if (res.status === 'failed') {
        expect(res.error?.message).toContain(`Unsupported uses format: ${uses}`);
      }
    }
    expect(execute).not.toHaveBeenCalled();
  });

  // case: S-185.6
  it('passes configSection when resolving plugin:<pluginId>/<workflowHandler>', async () => {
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
              permissions: {},
              workflows: {
                handlers: [{ id: 'sync', describe: 'Sync workflow', handler: './workflows/sync.js#default' }],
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

    const res = await runner.execute(makeRequest('plugin:@kb-labs/ops/sync'));
    expect(res.status).toBe('success');
    expect(execute).toHaveBeenCalledTimes(1);
    const req = execute.mock.calls[0]?.[0];
    expect(req?.descriptor.configSection).toBe('ops');
    expect(req?.handlerRef).toBe('./workflows/sync.js#default');
    expect(req?.workspace).toEqual({ type: 'local', cwd: '/project' });
  });

  // case: S-185.6
  it('falls back to request.workspace when KB_WORKSPACE_ROOT is unset', async () => {
    const { runner, execute } = makeRunner();
    const request = {
      spec: { id: 'execute', name: 'Execute handler', uses: '@kb-labs/ops:ops-fast-collect', with: {} },
      workspace: '/fallback-project',
      context: {
        runId: 'run-1',
        jobId: 'main',
        stepId: 'execute',
        attempt: 1,
        env: {},
        secrets: {},
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
    } as never;

    const res = await runner.execute(request);
    expect(res.status).toBe('success');
    expect(execute.mock.calls[0]?.[0]?.workspace).toEqual({ type: 'local', cwd: '/fallback-project' });
  });

  it('fails with Job handler not found when plugin exists but job id does not', async () => {
    const { runner } = makeRunner();
    const res = await runner.execute(makeRequest('@kb-labs/ops:missing-job'));
    expect(res.status).toBe('failed');
    if (res.status === 'failed') {
      expect(res.error?.message).toContain('Job handler not found: missing-job in plugin @kb-labs/ops');
    }
  });

  it('fails with Unsupported uses format when prefix does not match any plugin', async () => {
    const { runner } = makeRunner();
    const res = await runner.execute(makeRequest('unknown:foo'));
    expect(res.status).toBe('failed');
    if (res.status === 'failed') {
      expect(res.error?.message).toContain('Unsupported uses format: unknown:foo');
    }
  });
});
