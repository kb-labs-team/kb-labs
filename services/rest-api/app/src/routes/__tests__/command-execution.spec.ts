import Fastify from 'fastify';
import { mkdtemp, mkdir, symlink, writeFile, rm, realpath } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IEntityRegistry, ManifestV3 } from '@kb-labs/plugin-contracts';
import { forwardedIdentityHeaders } from '@kb-labs/gateway-contracts';
import { createProjectCommandExecutionProof, PROJECT_COMMAND_EXECUTION_PROOF_HEADER, PROJECT_RUNTIME_TOKEN_ENV } from '@kb-labs/shared-daemon';
import { createProjectRegistry } from '@kb-labs/core-project-registry';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { registerProjectCommandExecutionRoute } from '../command-execution.js';

const { execute, getConfigMock } = vi.hoisted(() => ({
  execute: vi.fn(),
  getConfigMock: vi.fn<(_section: string) => Promise<unknown>>(async () => undefined),
}));
vi.mock('@kb-labs/core-runtime', async () => {
  const { NoOpLogger } = await import('@kb-labs/core-platform/noop');
  return {
    platform: {
      config: { getConfig: getConfigMock },
      executionBackend: { executionMode: 'worker-pool', execute },
      logger: new NoOpLogger(),
    },
  };
});

const roots: string[] = [];
let app: ReturnType<typeof Fastify>;
let pluginRoot: string;
let registry: IEntityRegistry;
const runtimeToken = 'runtime-proof-test-secret-0123456789';
const manifest: ManifestV3 = {
  schema: 'kb.plugin/3', id: '@kb-labs/fixture', version: '1.2.3',
  configSection: 'commit',
  permissions: { quotas: { timeoutMs: 1500 } },
  cli: { commands: [{ path: 'commit preview', describe: 'fixture command', handler: './commands/run.js#default', flags: [{ name: 'dry-run', type: 'boolean' }, { name: 'secret', type: 'string', secret: true }], permissions: { quotas: { timeoutMs: 2000 } } }] },
};

async function setup(handler = manifest.cli!.commands[0]!.handler) {
  app = Fastify();
  pluginRoot = await mkdtemp(path.join(os.tmpdir(), 'project-command-'));
  roots.push(pluginRoot);
  await mkdir(path.join(pluginRoot, 'dist', 'commands'), { recursive: true });
  await writeFile(path.join(pluginRoot, 'dist', 'commands', 'run.js'), 'export default {}');
  const selectedManifest = { ...manifest, cli: { commands: [{ ...manifest.cli!.commands[0]!, handler }] } };
  registry = { snapshot: () => ({ partial: false, stale: false, manifests: [{ pluginId: '@kb-labs/fixture', manifest: selectedManifest, pluginRoot }] }) } as unknown as IEntityRegistry;
  await registerProjectCommandExecutionRoute(app, { registry, projectId: 'prj_fixture', projectRoot: pluginRoot, platformRoot: pluginRoot, runtimeToken });
  await app.ready();
}

function trustedHeaders(projectId = 'prj_fixture') {
  return { 'x-kb-project-id': projectId, [PROJECT_COMMAND_EXECUTION_PROOF_HEADER]: createProjectCommandExecutionProof(runtimeToken, { projectId, method: 'POST', path: '/api/v1/commands/execute' }) };
}

beforeEach(() => {
  execute.mockReset();
  execute.mockResolvedValue({ ok: true, data: { output: 'preview' } });
  getConfigMock.mockReset();
  getConfigMock.mockResolvedValue(undefined);
});
afterEach(async () => {
  await app?.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('project runtime command execution', () => {
  // case: S-160.1
  it('resolves the enabled command from the host catalog and executes it through the host backend', async () => {
    await setup();
    execute.mockImplementation(async (_request: unknown, options: { onLog: (entry: { stream: 'stderr'; message: string }) => void }) => {
      options.onLog({ stream: 'stderr', message: 'Analyzing changes...' });
      return { ok: true, data: { output: 'preview' } };
    });
    const response = await app.inject({
      method: 'POST', url: '/api/v1/commands/execute',
      headers: trustedHeaders(),
      payload: { requestId: 'request-test-160', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: { 'dry-run': true, json: true } } },
    });
    expect(response.statusCode).toBe(200);
    const events = response.body.trim().split('\n').map((line: string) => JSON.parse(line));
    expect(events[0]).toMatchObject({ type: 'execution:output', stream: 'stderr', data: expect.stringContaining('Executing @kb-labs/fixture') });
    expect(events[1]).toMatchObject({ type: 'execution:output', stream: 'stderr', data: 'Analyzing changes...\n' });
    expect(events.at(-1)).toMatchObject({
      type: 'execution:done', exitCode: 0,
      metadata: { result: { output: 'preview' }, executionOwner: 'project-runtime', projectId: 'prj_fixture', executionMode: 'worker-pool' },
    });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      descriptor: expect.objectContaining({ pluginId: '@kb-labs/fixture', projectId: 'prj_fixture', hostType: 'cli', configSection: 'commit', permissions: { quotas: { timeoutMs: 2000 } } }),
      pluginRoot: await import('node:fs/promises').then(({ realpath }) => realpath(pluginRoot)),
      handlerRef: 'dist/commands/run.js',
      input: { argv: [], flags: { 'dry-run': true, json: true } },
      workspace: { cwd: pluginRoot },
    }), expect.objectContaining({ signal: expect.any(AbortSignal), onLog: expect.any(Function) }));
  });

  // case: S-198.5
  it('executes in a verified worktree and rejects another project or a symlink escape', async () => {
    await setup();
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'project-command-owner-'));
    roots.push(temporary);
    const home = path.join(temporary, 'home');
    const project = path.join(temporary, 'project');
    const other = path.join(temporary, 'other');
    const worktree = path.join(temporary, 'worktree');
    await Promise.all([mkdir(home), mkdir(project), mkdir(other)]);
    const git = promisify(execFile);
    await git('git', ['init', '-b', 'main'], { cwd: project });
    await git('git', ['-c', 'user.name=Journey', '-c', 'user.email=journey@example.test', 'commit', '--allow-empty', '-m', 'fixture'], { cwd: project });
    await git('git', ['worktree', 'add', '--detach', worktree, 'main'], { cwd: project });
    await symlink(other, path.join(worktree, 'escape'), 'dir');
    const forged = path.join(temporary, 'forged');
    await mkdir(forged);
    await writeFile(path.join(forged, '.git'), `gitdir: ${path.join(project, '.git')}\n`);
    const registry = createProjectRegistry({ root: home });
    const owner = await registry.add(project);
    await registry.add(other);
    vi.stubEnv('KB_HOME', home);
    try {
      await app.close();
      app = Fastify();
      const snapshot = { snapshot: () => ({ partial: false, stale: false, manifests: [{ pluginId: '@kb-labs/fixture', manifest, pluginRoot }] }) } as unknown as IEntityRegistry;
      await registerProjectCommandExecutionRoute(app, { registry: snapshot, projectId: owner.project.id, projectRoot: project, platformRoot: pluginRoot, runtimeToken });
      await app.ready();
      const send = (cwd: string) => app.inject({
        method: 'POST', url: '/api/v1/commands/execute', headers: trustedHeaders(owner.project.id),
        payload: { requestId: 'request-worktree', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', cwd, input: { argv: [], flags: {} } },
      });
      const accepted = await send(worktree);
      expect(accepted.statusCode).toBe(200);
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({ workspace: { cwd: await realpath(worktree) } }), expect.anything());
      execute.mockClear();
      for (const cwd of [other, path.join(worktree, 'escape'), forged]) {
        expect((await send(cwd)).statusCode).toBe(403);
      }
      expect(execute).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('rejects direct listener access without proof from the runtime guard', async () => {
    await setup();
    const response = await app.inject({ method: 'POST', url: '/api/v1/commands/execute', headers: { 'x-kb-project-id': 'prj_fixture' }, payload: { requestId: 'request-direct', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } } });
    expect(response.statusCode).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects replaying a runtime guard proof on a second direct listener request', async () => {
    await setup();
    const headers = trustedHeaders();
    const payload = (requestId: string) => ({ requestId, pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } });
    const first = await app.inject({ method: 'POST', url: '/api/v1/commands/execute', headers, payload: payload('request-proof-once') });
    expect(first.statusCode).toBe(200);
    const replay = await app.inject({ method: 'POST', url: '/api/v1/commands/execute', headers, payload: payload('request-proof-replay') });
    expect(replay.statusCode).toBe(403);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('redacts secret flags from streamed output and returned errors and applies host manifest context and quotas', async () => {
    await setup();
    const secret = 'journey-runtime-secret-7762';
    execute.mockImplementation(async (request: { descriptor: { configSection?: string }; timeoutMs: number; context?: { sensitiveValues?: string[] } }, options: { onLog: (entry: { stream: 'stderr'; message: string }) => void }) => {
      options.onLog({ stream: 'stderr', message: `plugin echoed ${secret}` });
      expect(request.descriptor.configSection).toBe('commit');
      expect(request.timeoutMs).toBe(1500);
      expect(request.context).toMatchObject({ sensitiveValues: [secret] });
      return { ok: false, error: { envelope: { code: 'KB_PLUGIN_COMMAND_FAILED', message: `failed with ${secret}`, hint: `remove ${secret}` } } };
    });
    const response = await app.inject({
      method: 'POST', url: '/api/v1/commands/execute', headers: trustedHeaders(),
      payload: { requestId: 'request-secret', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', timeoutMs: 4000, input: { argv: [], flags: { secret } } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(secret);
    const events = response.body.trim().split('\n').map((line: string) => JSON.parse(line));
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution:output', data: expect.stringContaining('[REDACTED]') }));
    expect(events).toContainEqual(expect.objectContaining({ type: 'execution:error', error: expect.objectContaining({ message: expect.stringContaining('[REDACTED]') }) }));
  });

  // case: S-160.1
  it('does not copy the runtime guard credential into the plugin execution environment', async () => {
    const previous = process.env[PROJECT_RUNTIME_TOKEN_ENV];
    process.env[PROJECT_RUNTIME_TOKEN_ENV] = runtimeToken;
    try {
      await setup();
      const response = await app.inject({
        method: 'POST', url: '/api/v1/commands/execute', headers: trustedHeaders(),
        payload: { requestId: 'request-env-isolation', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } },
      });
      expect(response.statusCode).toBe(200);
      expect(execute.mock.calls[0]?.[0].env).not.toHaveProperty(PROJECT_RUNTIME_TOKEN_ENV);
    } finally {
      if (previous === undefined) { delete process.env[PROJECT_RUNTIME_TOKEN_ENV]; }
      else { process.env[PROJECT_RUNTIME_TOKEN_ENV] = previous; }
    }
  });

  // case: S-203.26
  it('rejects duplicate kebab and camel spellings of a secret flag before execution', async () => {
    await setup();
    const selectedManifest = { ...manifest, cli: { commands: [{ ...manifest.cli!.commands[0]!, flags: [{ name: 'access-token', type: 'string' as const, secret: true }] }] } };
    registry = { snapshot: () => ({ partial: false, stale: false, manifests: [{ pluginId: '@kb-labs/fixture', manifest: selectedManifest, pluginRoot }] }) } as unknown as IEntityRegistry;
    await app.close();
    app = Fastify();
    await registerProjectCommandExecutionRoute(app, { registry, projectId: 'prj_fixture', projectRoot: pluginRoot, platformRoot: pluginRoot, runtimeToken });
    await app.ready();
    const response = await app.inject({
      method: 'POST', url: '/api/v1/commands/execute', headers: trustedHeaders(),
      payload: { requestId: 'request-duplicate-secret', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: { 'access-token': 'first-secret', accessToken: 'second-secret' } } },
    });
    expect(response.statusCode).toBe(400);
    expect(execute).not.toHaveBeenCalled();
    expect(response.body).not.toContain('first-secret');
    expect(response.body).not.toContain('second-secret');
  });

  it('rejects client-selected handler, environment, permissions, and unbounded arguments before execution', async () => {
    await setup();
    const base = { pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } };
    for (const payload of [
      { ...base, handlerRef: '/tmp/untrusted.js' },
      { ...base, env: { SECRET: 'value' } },
      { ...base, permissions: { fs: { write: ['**'] } } },
      { ...base, input: { argv: ['x'.repeat(8193)], flags: {} } },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/v1/commands/execute', headers: trustedHeaders(), payload: { requestId: 'request-invalid', ...payload } });
      expect(response.statusCode).toBe(400);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects a handler symlink that escapes the canonical package root', async () => {
    await setup('./commands/escape.js');
    const outside = path.join(os.tmpdir(), `outside-${Date.now()}.js`);
    roots.push(outside);
    await writeFile(outside, 'export default {}');
    await symlink(outside, path.join(pluginRoot, 'dist', 'commands', 'escape.js'));
    const response = await app.inject({
      method: 'POST', url: '/api/v1/commands/execute',
      headers: trustedHeaders(),
      payload: { requestId: 'request-symlink', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } },
    });
    expect(response.statusCode).toBe(400);
    expect(execute).not.toHaveBeenCalled();
  });

  // case: S-030.3
  it('aborts host backend execution when the project request stream disconnects', async () => {
    await setup();
    let backendAborted = false;
    let resolveAbort: (() => void) | undefined;
    const aborted = new Promise<void>((resolve) => { resolveAbort = resolve; });
    execute.mockImplementation((_request: unknown, options: { signal: AbortSignal }) => new Promise((resolve) => {
      options.signal.addEventListener('abort', () => {
        backendAborted = true;
        resolveAbort?.();
        resolve({ ok: false, error: { envelope: { code: 'KB_RUNTIME_UNEXPECTED' } } });
      }, { once: true });
    }));
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const response = await fetch(`${address}/api/v1/commands/execute`, {
      method: 'POST', signal: controller.signal,
      headers: { 'content-type': 'application/json', ...trustedHeaders() },
      body: JSON.stringify({ requestId: 'request-cancel', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } }),
    });
    const reader = response.body!.getReader();
    await reader.read();
    controller.abort();
    await Promise.race([aborted, delay(1500).then(() => { throw new Error('backend signal was not aborted'); })]);
    expect(backendAborted).toBe(true);
  });

  it('rejects a request forwarded for another project', async () => {
    await setup();
    const response = await app.inject({ method: 'POST', url: '/api/v1/commands/execute', headers: trustedHeaders('prj_other'), payload: { requestId: 'request-other', pluginId: '@kb-labs/fixture', commandPath: 'commit preview', input: { argv: [], flags: {} } } });
    expect(response.statusCode).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  });

  // case: S-402.4
  // case: S-403.2
  // case: S-403.3
  // case: S-403.5
  it('enforces Tier-1 plugin:<id>:access + Tier-2 requiredPermissions and propagates caller descriptor into remote CLI commands', async () => {
    const internalSecret = 'cmd-exec-internal-secret';
    vi.stubEnv('GATEWAY_INTERNAL_SECRET', internalSecret);
    try {
      app = Fastify();
      pluginRoot = await mkdtemp(path.join(os.tmpdir(), 'project-command-rbac-'));
      roots.push(pluginRoot);
      await mkdir(path.join(pluginRoot, 'dist', 'commands'), { recursive: true });
      await writeFile(path.join(pluginRoot, 'dist', 'commands', 'plan.js'), 'export default {}');
      await writeFile(path.join(pluginRoot, 'dist', 'commands', 'approve.js'), 'export default {}');

      const rbacManifest: ManifestV3 = {
        schema: 'kb.plugin/3',
        id: '@acme/release-pro',
        version: '2.0.0',
        rbac: {
          permissions: [
            { id: 'approve-prod', title: 'Approve Prod', defaultGrant: 'admin' },
            { id: 'force-push', title: 'Force Push', defaultGrant: 'admin' },
          ],
        },
        cli: {
          commands: [
            { path: 'release-pro plan', describe: 'Plan release', handler: './commands/plan.js#default' },
            {
              path: 'release-pro approve',
              describe: 'Approve prod',
              handler: './commands/approve.js#default',
              requiredPermissions: ['approve-prod'],
            },
          ],
        },
      };

      registry = {
        snapshot: () => ({
          partial: false,
          stale: false,
          manifests: [{ pluginId: '@acme/release-pro', manifest: rbacManifest, pluginRoot }],
        }),
      } as unknown as IEntityRegistry;

      await registerProjectCommandExecutionRoute(app, {
        registry,
        projectId: 'project-alpha',
        projectRoot: pluginRoot,
        platformRoot: pluginRoot,
        runtimeToken,
      });
      await app.ready();

      // Missing plugin:@acme/release-pro:access is rejected with 403 KB_AUTH_FORBIDDEN and zero handler executions
      const noPluginAccess = await app.inject({
        method: 'POST',
        url: '/api/v1/commands/execute',
        headers: {
          ...trustedHeaders('project-alpha'),
          ...forwardedIdentityHeaders(
            {
              type: 'user',
              source: 'cli-session',
              assurance: 'human-session',
              userId: 'dev-alice',
              namespaceId: 'acme',
              projectId: 'project-alpha',
              tier: 'pro',
              policyRevision: 3,
              permissions: ['workflows:write'],
            },
            internalSecret,
          ),
        },
        payload: {
          requestId: 'req-no-access',
          pluginId: '@acme/release-pro',
          commandPath: 'release-pro plan',
          input: { argv: [], flags: {} },
        },
      });
      expect(noPluginAccess.statusCode).toBe(403);
      expect(noPluginAccess.json()).toMatchObject({
        ok: false,
        error: {
          code: 'KB_AUTH_FORBIDDEN',
          details: { permission: 'plugin:@acme/release-pro:access' },
        },
      });
      expect(execute).not.toHaveBeenCalled();

      // dev-alice with Tier-1 access can run release-pro plan, but fails 403 on release-pro approve
      const aliceHeaders = forwardedIdentityHeaders(
        {
          type: 'user',
          source: 'cli-session',
          assurance: 'human-session',
          userId: 'dev-alice',
          namespaceId: 'acme',
          projectId: 'project-alpha',
          tier: 'pro',
          policyRevision: 4,
          permissions: ['plugin:@acme/release-pro:access'],
        },
        internalSecret,
      );

      const alicePlan = await app.inject({
        method: 'POST',
        url: '/api/v1/commands/execute',
        headers: { ...trustedHeaders('project-alpha'), ...aliceHeaders },
        payload: {
          requestId: 'req-alice-plan',
          pluginId: '@acme/release-pro',
          commandPath: 'release-pro plan',
          input: { argv: [], flags: {} },
        },
      });
      expect(alicePlan.statusCode).toBe(200);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]?.[0].descriptor).toMatchObject({
        userId: 'dev-alice',
        mode: 'secured',
        caller: {
          authenticated: true,
          principalId: 'dev-alice',
          principalType: 'user',
          source: 'cli-session',
          assurance: 'human-session',
          tenantId: 'acme',
          projectId: 'project-alpha',
          userId: 'dev-alice',
          policyRevision: 4,
          permissions: ['plugin:@acme/release-pro:access'],
        },
      });

      const aliceApprove = await app.inject({
        method: 'POST',
        url: '/api/v1/commands/execute',
        headers: { ...trustedHeaders('project-alpha'), ...aliceHeaders },
        payload: {
          requestId: 'req-alice-approve',
          pluginId: '@acme/release-pro',
          commandPath: 'release-pro approve',
          input: { argv: [], flags: {} },
        },
      });
      expect(aliceApprove.statusCode).toBe(403);
      expect(aliceApprove.json()).toMatchObject({
        ok: false,
        error: {
          code: 'KB_AUTH_FORBIDDEN',
          details: { permission: 'plugin:@acme/release-pro:approve-prod' },
        },
      });
      expect(execute).toHaveBeenCalledTimes(1);

      // lead-dana with approve-prod succeeds
      const danaApprove = await app.inject({
        method: 'POST',
        url: '/api/v1/commands/execute',
        headers: {
          ...trustedHeaders('project-alpha'),
          ...forwardedIdentityHeaders(
            {
              type: 'user',
              source: 'api-token',
              tokenId: 'pat_dana_release',
              userId: 'lead-dana',
              namespaceId: 'acme',
              projectId: 'project-alpha',
              tier: 'enterprise',
              policyRevision: 5,
              permissions: [
                'plugin:@acme/release-pro:access',
                'plugin:@acme/release-pro:approve-prod',
              ],
            },
            internalSecret,
          ),
        },
        payload: {
          requestId: 'req-dana-approve',
          pluginId: '@acme/release-pro',
          commandPath: 'release-pro approve',
          input: { argv: [], flags: {} },
        },
      });
      expect(danaApprove.statusCode).toBe(200);
      expect(execute).toHaveBeenCalledTimes(2);
      expect(execute.mock.calls[1]?.[0].descriptor.caller).toMatchObject({
        principalId: 'pat_dana_release',
        principalType: 'pat',
        userId: 'lead-dana',
      });
    } finally {
      vi.unstubAllEnvs();
    }

    // Local mode with policy.localSimulatePermissions restricts capabilities (S-403.5)
    getConfigMock.mockImplementation(async (section: string) => {
      if (section === 'gateway') {
        return { access: { mode: 'local' } };
      }
      if (section === 'policy') {
        return { localSimulatePermissions: ['plugin:@acme/release-pro:access'] };
      }
      return undefined;
    });

    const localSimDenied = await app.inject({
      method: 'POST',
      url: '/api/v1/commands/execute',
      headers: trustedHeaders('project-alpha'),
      payload: {
        requestId: 'req-local-sim-denied',
        pluginId: '@acme/release-pro',
        commandPath: 'release-pro approve',
        input: { argv: [], flags: {} },
      },
    });
    expect(localSimDenied.statusCode).toBe(403);
    expect(localSimDenied.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
        details: { permission: 'plugin:@acme/release-pro:approve-prod' },
      },
    });
  });
});
