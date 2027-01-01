import { InMemoryEventBus } from '@kb-labs/sdk/testing';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, TaskPlan, TaskResult, TaskSpec } from '../../src/contracts/index.js';
import { approvePlan } from '../../src/rest/plan-revision.js';

const harness = vi.hoisted(() => {
  const create = vi.fn(async (_input: { title: string; parentId?: string }) => ({ id: 'root', version: 1 }));
  const update = vi.fn(async (input: { id: string; expectedVersion: number }) => ({
    id: input.id,
    version: input.expectedVersion + 1,
  }));
  const execute = vi.fn(async (_task: string): Promise<TaskResult> => ({
    success: true,
    summary: 'private reply',
    filesCreated: [],
    filesModified: [],
    filesRead: [],
    iterations: 1,
    tokensUsed: 0,
  }));
  return {
    create,
    update,
    execute,
    runnerConfig: undefined as AgentConfig | undefined,
    onEvent: undefined as AgentConfig['onEvent'],
    traceDir: '/tmp',
  };
});

vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk')>()),
  useActivity: () => ({ create: harness.create, update: harness.update }),
  useAnalytics: () => undefined,
  useCache: () => undefined,
  useConfig: async () => undefined,
}));

vi.mock('../../src/tracing/index.js', () => ({
  IncrementalTraceWriter: class {
    trace() {}
    record() {}
    getEntries() { return []; }
    async finalize() {}
  },
  resolveTraceDir: () => harness.traceDir,
}));

import { SessionManager, bootstrapAgentSDK } from '../../src/core/index.js';
import { AgentSDK } from '../../src/sdk/index.js';
import { SessionControls } from '../../src/rest/session-controls.js';
import command from '../../src/cli/commands/run.js';
import handler from '../../src/rest/handlers/run-handler.js';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-activity-')));
  roots.push(dir);
  harness.traceDir = dir;
  return dir;
}

function makeRestContext(cwd: string) {
  return {
    cwd,
    platform: {
      eventBus: new InMemoryEventBus(),
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    },
  };
}

async function waitForSessionIdle(root: string, sessionId: string): Promise<void> {
  await vi.waitFor(async () => {
    const controls = await SessionControls.read(root, sessionId);
    expect(controls.activeRunId).toBeUndefined();
    expect(controls.dispatchingId).toBeUndefined();
  });
}

describe('agent run Activity entrypoints', () => {
  let previousFactory: ReturnType<typeof AgentSDK.getRunnerFactory> = null;

  beforeEach(() => {
    previousFactory = AgentSDK.getRunnerFactory();
    vi.clearAllMocks();
    harness.runnerConfig = undefined;
    harness.onEvent = undefined;
    harness.create.mockResolvedValue({ id: 'root', version: 1 });
    harness.execute.mockImplementation(async () => {
      harness.onEvent?.({
        type: 'progress:update',
        timestamp: '',
        data: { phase: 'analyzing', progress: 50, message: 'private prompt' },
      });
      return {
        success: true,
        summary: 'private reply',
        filesCreated: [],
        filesModified: [],
        filesRead: [],
        iterations: 1,
        tokensUsed: 0,
      };
    });
    AgentSDK.setRunnerFactory((config) => {
      harness.runnerConfig = config;
      harness.onEvent = config.onEvent;
      return {
        agentId: 'test-runner',
        execute: harness.execute,
        requestStop: () => {},
        injectUserContext: () => {},
      };
    });
  });

  afterEach(async () => {
    AgentSDK.setRunnerFactory(previousFactory);
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  afterAll(() => {
    bootstrapAgentSDK();
  });

  // case: S-368.4
  it('executes only the approved plan text and rejects a changed specification', async () => {
    const root = await makeRoot();
    const sessions = new SessionManager(root);
    await sessions.createSession({ mode: 'plan', task: 'original', agentId: 'cli-agent', sessionId: 'session' });
    const plan: TaskPlan = {
      id: 'plan',
      sessionId: 'session',
      task: 'original',
      mode: 'plan',
      phases: [],
      complexity: 'simple',
      createdAt: 'now',
      updatedAt: 'now',
      status: 'draft',
      markdown: 'Approved concrete steps',
    };
    const spec: TaskSpec = {
      id: 'spec',
      planId: 'plan',
      sessionId: 'session',
      task: 'original',
      sections: [],
      status: 'draft',
      markdown: 'Approved specification',
      createdAt: 'now',
      updatedAt: 'now',
    };
    const approved = approvePlan(plan, spec, 'test');
    const planPath = sessions.getSessionPlanPath('session');
    const specPath = sessions.getSessionSpecPath('session');
    await writeFile(planPath, JSON.stringify(approved));
    await writeFile(specPath, JSON.stringify(spec));

    const execute = (command as unknown as {
      execute(ctx: unknown, input: unknown): Promise<unknown>;
    }).execute;
    await execute({ cwd: root, host: 'cli' }, { task: 'unrelated original prompt', sessionId: 'session', json: true });
    expect(harness.execute).toHaveBeenCalledWith(expect.stringContaining('Approved specification'));
    expect(harness.execute).not.toHaveBeenCalledWith('unrelated original prompt');

    harness.execute.mockClear();
    await writeFile(planPath, JSON.stringify(approved));
    await writeFile(specPath, JSON.stringify({ ...spec, markdown: 'Changed specification' }));
    await execute({ cwd: root, host: 'cli' }, { task: 'original', sessionId: 'session', json: true });
    expect(harness.execute).not.toHaveBeenCalled();
  });

  // case: S-365.2
  it('dispatches the claimed message through the run handler once', async () => {
    const root = await makeRoot();
    const sessions = new SessionManager(root);
    const session = await sessions.createSession({
      mode: 'execute',
      task: 'first message',
      agentId: 'orchestrator',
    });
    await SessionControls.enqueue(root, session.id, { id: 'queued-a', text: 'edited message' });

    const execute = (handler as unknown as {
      execute(ctx: unknown, input: unknown): Promise<{ sessionId: string }>;
    }).execute;
    await execute(makeRestContext(root), { params: {}, body: { sessionId: session.id, task: 'first message' } });

    await vi.waitFor(async () => {
      expect(harness.execute).toHaveBeenCalledTimes(2);
      const controls = await SessionControls.read(root, session.id);
      expect(controls.pendingMessages).toHaveLength(0);
      expect(controls.dispatchingId).toBeUndefined();
      expect(controls.activeRunId).toBeUndefined();
    });
    expect(harness.execute).toHaveBeenLastCalledWith('edited message');
  });

  // case: S-368.3
  it('routes planning requests into the read-only plan handler', async () => {
    const root = await makeRoot();
    const execute = (handler as unknown as {
      execute(ctx: unknown, input: unknown): Promise<{ sessionId: string }>;
    }).execute;
    const response = await execute(makeRestContext(root), { params: {}, body: { task: 'draft a plan', mode: 'plan' } });
    expect(harness.runnerConfig).toMatchObject({ mode: { mode: 'plan', context: { mode: 'plan', task: 'draft a plan' } } });
    await waitForSessionIdle(root, response.sessionId);
  });

  // case: S-360.1
  it('publishes the CLI invocation without exposing task or reply', async () => {
    const root = await makeRoot();
    const execute = (command as unknown as {
      execute(ctx: unknown, input: unknown): Promise<{ sessionId: string }>;
    }).execute;
    const result = await execute({ cwd: root, host: 'cli' }, { task: 'private prompt', json: true });
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.create).toHaveBeenCalledWith(expect.objectContaining({
      references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: result.sessionId } }],
    }));
    expect(harness.update).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { status: 'completed' } }));
    expect(JSON.stringify([...harness.create.mock.calls, ...harness.update.mock.calls])).not.toContain('private');
  });

  // case: S-360.1
  it('publishes a REST invocation with progress and completion', async () => {
    const root = await makeRoot();
    const execute = (handler as unknown as {
      execute(ctx: unknown, input: unknown): Promise<{ sessionId: string }>;
    }).execute;
    const response = await execute(makeRestContext(root), { params: {}, body: { task: 'private prompt' } });
    await vi.waitFor(() =>
      expect(harness.update).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { status: 'completed' } })),
    );
    await waitForSessionIdle(root, response.sessionId);
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.create).toHaveBeenCalledWith(expect.objectContaining({
      references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: response.sessionId } }],
    }));
    expect(JSON.stringify([...harness.create.mock.calls, ...harness.update.mock.calls])).not.toContain('private');
  });

  // case: S-360.3
  it('runs once when publication fails', async () => {
    const root = await makeRoot();
    harness.create.mockRejectedValueOnce(new Error('unavailable'));
    const execute = (command as unknown as {
      execute(ctx: unknown, input: unknown): Promise<unknown>;
    }).execute;
    const result = await execute({ cwd: root, host: 'cli' }, { task: 'private prompt', json: true });
    expect(result).toMatchObject({ success: true });
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.create).toHaveBeenCalledTimes(1);
  });
});
