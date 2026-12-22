import { describe, expect, it, vi } from 'vitest'
import type { IEntityRegistry } from '@kb-labs/plugin-contracts'
import type { ExecutionBackend } from '@kb-labs/plugin-execution'
import { SandboxRunner } from '../sandbox-runner.js'
import type { StepExecutionRequest } from '../../types.js'

describe('SandboxRunner — CLI command workspace routing', () => {
  function createRunner() {
    const execute = vi.fn<ExecutionBackend['execute']>()
    const backend: ExecutionBackend = {
      health: vi.fn().mockResolvedValue({
        healthy: true, backend: 'in-process', executionMode: 'in-process',
      }),
      executionMode: 'in-process',
      stats: vi.fn().mockResolvedValue({
        totalExecutions: 0, successCount: 0, errorCount: 0, avgExecutionTimeMs: 0,
      }),
      shutdown: vi.fn().mockResolvedValue(undefined),
      execute: execute.mockResolvedValue({
        ok: true,
        data: { ok: true, result: { cases: [] } },
        executionTimeMs: 1,
      } as Awaited<ReturnType<ExecutionBackend['execute']>>),
    }
    const runner = new SandboxRunner({
      backend,
      cliApi: {
        snapshot: () => ({ manifests: [{
          pluginId: '@kb-labs/qa',
          pluginRoot: '/plugins/qa',
          manifest: {
            version: '1.0.0',
            configSection: 'qa',
            cli: { commands: [{ path: 'qa cases list', handler: './cli/list.js#default' }] },
          },
        }] }),
      } as unknown as IEntityRegistry,
      workspaceRoot: '/runner/workspace',
    })
    return { execute, runner }
  }

  function makeRequest(
    input: StepExecutionRequest['spec']['with'],
    env: Record<string, string>,
  ): StepExecutionRequest {
    return {
      spec: { name: 'Run plugin CLI command', uses: 'command:qa cases list', with: input },
      context: {
        runId: 'run-1', jobId: 'job-1', stepId: 'cli-step', attempt: 1,
        env, secrets: {},
        logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      },
      workspace: '/platform/workspace',
    }
  }

  // case: S-359.4
  it('passes the trusted project and tenant identity with the step activity', async () => {
    const { runner, execute } = createRunner()
    const request = makeRequest({ json: true }, { KB_PROJECT_ID: 'untrusted-project' })
    request.context = { ...request.context,
      projectId: 'prj_0000000000000001',
      tenantId: 'trusted-tenant',
      activityId: 'act-step',
    }

    await runner.execute(request)

    expect(execute.mock.calls[0]?.[0].descriptor).toMatchObject({
      projectId: 'prj_0000000000000001',
      tenantId: 'trusted-tenant',
      hostContext: { host: 'workflow', activityId: 'act-step' },
    })
  })

  // case: S-379.7
  it('propagates explicit local and secured execution mode to the plugin descriptor', async () => {
    const { runner, execute } = createRunner()
    const localRequest = makeRequest({ json: true }, {})
    localRequest.context = { ...localRequest.context, mode: 'local', tenantId: 'local' }
    await runner.execute(localRequest)

    const securedRequest = makeRequest({ json: true }, {})
    securedRequest.context = { ...securedRequest.context, mode: 'secured' }
    await runner.execute(securedRequest)

    expect(execute.mock.calls[0]?.[0].descriptor).toMatchObject({
      mode: 'local',
      tenantId: 'local',
    })
    expect(execute.mock.calls[1]?.[0].descriptor).toMatchObject({
      mode: 'secured',
    })
    expect(execute.mock.calls[1]?.[0].descriptor.tenantId).toBeUndefined()
  })

  // case: S-327.1
  it('uses the task worktree for direct flags and existing CLI input objects', async () => {
    const { runner, execute } = createRunner()
    const env = {
      KB_PLATFORM_ROOT: '/platform/workspace',
      KB_WORKSPACE_ROOT: '/task/worktree',
    }

    const directFlags = await runner.execute(makeRequest({ json: true }, env))
    const cliInput = await runner.execute(makeRequest({
      argv: ['argument'], flags: { json: true },
    }, env))

    expect(directFlags.status).toBe('success')
    expect(cliInput.status).toBe('success')
    expect(execute.mock.calls.map(([request]) => request.workspace)).toEqual([
      { type: 'local', cwd: '/task/worktree' },
      { type: 'local', cwd: '/task/worktree' },
    ])
    expect(execute.mock.calls.map(([request]) => request.input)).toEqual([
      { argv: [], flags: { json: true }, cwd: '/task/worktree' },
      { argv: ['argument'], flags: { json: true }, cwd: '/task/worktree' },
    ])
  })

  // case: S-327.2
  it('falls back to the supplied workspace when there is no task worktree', async () => {
    const { runner, execute } = createRunner()

    await runner.execute(makeRequest({ json: true }, {}))

    const request = execute.mock.calls[0]?.[0]
    expect(request?.workspace).toEqual({ type: 'local', cwd: '/platform/workspace' })
    expect(request?.input).toMatchObject({ cwd: '/platform/workspace' })
  })

  // case: S-327.3
  it('preserves an explicit CLI input cwd while routing the handler to the task worktree', async () => {
    const { runner, execute } = createRunner()

    await runner.execute(makeRequest({
      argv: [], flags: { json: true }, cwd: '/explicit/path',
    }, { KB_WORKSPACE_ROOT: '/task/worktree' }))

    const request = execute.mock.calls[0]?.[0]
    expect(request?.workspace).toEqual({ type: 'local', cwd: '/task/worktree' })
    expect(request?.input).toMatchObject({ cwd: '/explicit/path' })
  })
})
