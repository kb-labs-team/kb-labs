import { InMemoryEventBus } from '@kb-labs/sdk/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvePlan } from '../../src/rest/plan-revision.js';
import type { TaskPlan } from '../../src/contracts/index.js';

const harness = vi.hoisted(() => {
  const create = vi.fn(async (_input: { title: string; parentId?: string }) => ({ id: 'root', version: 1 }));
  const update = vi.fn(async (input: { id: string; expectedVersion: number }) => ({
    id: input.id, version: input.expectedVersion + 1,
  }));
  const execute = vi.fn(async () => ({ success: true, summary: 'private reply', iterations: 1, tokensUsed: 0 }));
  const claim = vi.fn(async (): Promise<{ id: string; text: string } | undefined> => undefined);
  const finishClaim = vi.fn(async () => {});
  return { create, update, execute, claim, finishClaim, runnerConfig: undefined as unknown, onEvent: undefined as ((event: unknown) => void) | undefined };
});

vi.mock('@kb-labs/sdk', () => ({
  resolveRuntimeStatePath: (root: string, segments: readonly string[]) => join(root, '.runtime-state', ...segments),
  defineCommand: (value: unknown) => value,
  defineHandler: (value: unknown) => value,
  rethrowForRest: (error: unknown) => { throw error; },
  useActivity: () => ({ create: harness.create, update: harness.update }),
  useAnalytics: () => undefined,
  useCache: () => undefined,
  useConfig: async () => undefined,
}));
vi.mock('../../src/core/index.js', () => {
  class MockSessionManager {
    constructor(private root: string) {}
    async createSession() { return { id: 'session' }; }
    async loadSession() { return { id: 'session', workingDir: process.cwd() }; }
    getSessionPlanPath() { return join(this.root, 'plan.json'); }
    getSessionSpecPath() { return join(this.root, 'spec.json'); }
    async createUserTurn() { return {}; }
    async addEvent() { return []; }
    async storeTraceArtifacts() {}
    async attachFileChangesToTurn() {}
    async getTurns() { return []; }
    async getCurrentSessionSeq() { return 1; }
  }
  return {
    SessionManager: MockSessionManager,
    createProjectSessionManager: (ctx: { cwd: string }) => new MockSessionManager(ctx.cwd),
    PlanDocumentService: class {},
    SpecModeHandler: class {},
    bootstrapAgentSDK: () => {},
    createSessionMemoryBridge: () => ({}),
    createCoreToolPack: () => ({}),
  };
});
vi.mock('../../src/sdk/index.js', () => ({
  AgentSDK: class {
    register() { return this; }
    createRunner(config: { onEvent: (event: unknown) => void }) {
      harness.runnerConfig = config;
      harness.onEvent = config.onEvent;
      return { execute: harness.execute };
    }
  },
}));
vi.mock('../../src/runtime/index.js', () => ({
  createDefaultResponseRequirementsSelector: () => ({ select: async () => ({}) }),
}));
vi.mock('../../src/tracing/index.js', () => ({
  IncrementalTraceWriter: class {
    trace() {}
    getEntries() { return []; }
    async finalize() {}
  },
  resolveTraceDir: () => '/tmp',
}));
vi.mock('../../src/tools/index.js', () => ({ createToolRegistry: () => ({}) }));
vi.mock('../../src/cli/ui/index.js', () => ({
  createEventRenderer: () => () => {},
  createMinimalRenderer: () => () => {},
  createDetailedRenderer: () => () => {},
  createDebugRenderer: () => () => {},
}));
vi.mock('../../src/rest/run-manager.js', () => ({
  RunManager: class {
    static generateRunId() { return 'run'; }
    static reserveSession() { return true; }
    static releaseSession() {}
    static async register() { return { startedAt: '2026-12-15T00:00:00Z' }; }
    static async updateStatus() {}
    static broadcastSessionDeltas() {}
    static broadcastRunCompleted() {}
    static broadcastStarted() {}
    static broadcastQueue() {}
  },
}));
vi.mock('../../src/rest/session-controls.js', () => ({
  SessionControls: {
    async startRun() {},
    async saveModelSettings() {},
    async finishRun() {},
    claim: harness.claim,
    finishClaim: harness.finishClaim,
    async read() { return { pendingMessages: [], queueRevision: 1 }; },
  },
}));

import command from '../../src/cli/commands/run.js';
import handler from '../../src/rest/handlers/run-handler.js';

describe('agent run Activity entrypoints', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.claim.mockReset().mockResolvedValue(undefined);
    harness.onEvent = undefined;
    harness.create.mockResolvedValue({ id: 'root', version: 1 });
    harness.execute.mockImplementation(async () => {
      harness.onEvent?.({ type: 'progress:update', timestamp: '', data: { progress: 50, message: 'private prompt' } });
      return { success: true, summary: 'private reply', iterations: 1, tokensUsed: 0 };
    });
  });

  // case: S-368.4
  it('executes only the approved plan text and rejects a changed specification', async () => {
    const root = await mkdtemp(join(tmpdir(), 'agent-cli-plan-'));
    try {
      await mkdir(root, { recursive: true });
      const plan: TaskPlan = {
        id: 'plan', sessionId: 'session', task: 'original', mode: 'plan',
        phases: [], complexity: 'simple', createdAt: 'now', updatedAt: 'now',
        status: 'draft', markdown: 'Approved concrete steps',
      };
      const spec = { id: 'spec', planId: 'plan', sessionId: 'session', task: 'original',
        sections: [], status: 'draft' as const, markdown: 'Approved specification', createdAt: 'now', updatedAt: 'now' };
      const approved = approvePlan(plan, spec, 'test');
      await writeFile(join(root, 'plan.json'), JSON.stringify(approved));
      await writeFile(join(root, 'spec.json'), JSON.stringify(spec));
      const execute = (command as unknown as { handler: { execute(ctx: unknown, input: unknown): Promise<unknown> } }).handler.execute;
      await execute({ cwd: root }, { task: 'unrelated original prompt', sessionId: 'session', json: true });
      expect(harness.execute).toHaveBeenCalledWith(expect.stringContaining('Approved specification'));
      expect(harness.execute).not.toHaveBeenCalledWith('unrelated original prompt');
      harness.execute.mockClear();
      await writeFile(join(root, 'plan.json'), JSON.stringify(approved));
      await writeFile(join(root, 'spec.json'), JSON.stringify({ ...spec, markdown: 'Changed specification' }));
      await execute({ cwd: root }, { task: 'original', sessionId: 'session', json: true });
      expect(harness.execute).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  // case: S-365.2
  it('dispatches the claimed message through the run handler once', async () => {
    harness.claim.mockResolvedValueOnce({ id: 'queued-a', text: 'edited message' });
    const execute = (handler as unknown as { execute(ctx: unknown, input: unknown): Promise<unknown> }).execute;
    await execute({ cwd: process.cwd(), platform: { eventBus: new InMemoryEventBus(), logger: { info: () => {}, error: () => {} } } },
      { body: { task: 'first message' } });
    await vi.waitFor(() => expect(harness.finishClaim).toHaveBeenCalledTimes(1));
    expect(harness.execute).toHaveBeenCalledTimes(2);
    expect(harness.execute).toHaveBeenLastCalledWith('edited message');
    expect(harness.finishClaim).toHaveBeenCalledWith(process.cwd(), 'session', 'queued-a');
  });

  // case: S-368.3
  it('routes planning requests into the read-only plan handler', async () => {
    const execute = (handler as unknown as { execute(ctx: unknown, input: unknown): Promise<unknown> }).execute;
    await execute({ cwd: process.cwd(), platform: { eventBus: new InMemoryEventBus(), logger: { info: () => {}, error: () => {} } } },
      { body: { task: 'draft a plan', mode: 'plan' } });
    expect(harness.runnerConfig).toMatchObject({ mode: { mode: 'plan', context: { mode: 'plan', task: 'draft a plan' } } });
  });

  // case: S-360.1
  it('publishes the CLI invocation without exposing task or reply', async () => {
    const execute = (command as unknown as { handler: { execute(ctx: unknown, input: unknown): Promise<unknown> } }).handler.execute;
    await execute({ cwd: process.cwd() }, { task: 'private prompt', json: true });
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.create).toHaveBeenCalledWith(expect.objectContaining({
      references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: 'session' } }],
    }));
    expect(harness.update).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { status: 'completed' } }));
    expect(JSON.stringify([...harness.create.mock.calls, ...harness.update.mock.calls])).not.toContain('private');
  });

  // case: S-360.1
  it('publishes a REST invocation with progress and completion', async () => {
    const execute = (handler as unknown as { execute(ctx: unknown, input: unknown): Promise<unknown> }).execute;
    await execute({ cwd: process.cwd(), platform: { eventBus: new InMemoryEventBus(), logger: { info: () => {}, error: () => {} } } }, { body: { task: 'private prompt' } });
    await vi.waitFor(() => expect(harness.update).toHaveBeenLastCalledWith(expect.objectContaining({ patch: { status: 'completed' } })));
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.create).toHaveBeenCalledWith(expect.objectContaining({
      references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: 'session' } }],
    }));
    expect(JSON.stringify([...harness.create.mock.calls, ...harness.update.mock.calls])).not.toContain('private');
  });

  // case: S-360.3
  it('runs once when publication fails', async () => {
    harness.create.mockRejectedValueOnce(new Error('unavailable'));
    const execute = (command as unknown as { handler: { execute(ctx: unknown, input: unknown): Promise<unknown> } }).handler.execute;
    const result = await execute({ cwd: process.cwd() }, { task: 'private prompt', json: true });
    expect(result).toMatchObject({ success: true });
    expect(harness.execute).toHaveBeenCalledTimes(1);
    expect(harness.create).toHaveBeenCalledTimes(1);
  });
});
