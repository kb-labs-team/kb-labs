import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  dispose: vi.fn(), register: vi.fn(), active: vi.fn(),
  config: undefined as { tokenBudget?: { enabled?: boolean; maxTokens?: number } } | undefined,
  runnerConfig: undefined as { tokenBudget?: { enabled?: boolean; maxTokens?: number } } | undefined,
}));

vi.mock('@kb-labs/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useActivity: () => undefined,
  useAnalytics: () => null,
  useCache: () => null,
  useConfig: async () => harness.config,
}));

vi.mock('../../../src/mcp/project-service.js', () => ({
  ProjectMcpService: class {
    async activePacks() {
      harness.active();
      return [{ id: 'mcp:kb-labs', dispose: harness.dispose, tools: [] }];
    }
  },
}));

vi.mock('../../../src/core/index.js', () => ({
  SessionManager: class {
    async createSession() { return { id: 'session-test' }; }
    async createUserTurn() {}
    async addEvent() {}
    async storeTraceArtifacts() {}
    async attachFileChangesToTurn() {}
  },
  createProjectSessionManager: () => new (class {
    async createSession() { return { id: 'session' }; }
    async createUserTurn(_id: string, _task: string, runId: string) {  }
    async addEvent(_id: string, event: unknown) {  }
    async storeTraceArtifacts() {}
    async attachFileChangesToTurn() {}
  })(),
  PlanDocumentService: class {},
  SpecModeHandler: class {},
  bootstrapAgentSDK: () => {},
  createSessionMemoryBridge: () => ({}),
  createCoreToolPack: () => ({}),
}));

vi.mock('../../../src/sdk/index.js', () => ({
  AgentSDK: class {
    register = harness.register;
    createRunner(config: typeof harness.runnerConfig) {
      harness.runnerConfig = config;
      return { execute: async () => ({ success: true, summary: 'done', iterations: 1, tokensUsed: 0 }) };
    }
  },
}));

vi.mock('../../../src/runtime/index.js', () => ({
  createDefaultResponseRequirementsSelector: () => ({ select: async () => ({}) }),
}));

vi.mock('../../../src/tracing/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/tracing/index.js')>(),
  IncrementalTraceWriter: class {
    trace() {}
    getEntries() { return []; }
    async finalize() {}
  },
}));

vi.mock('../../../src/tools/index.js', () => ({ createToolRegistry: () => ({}) }));
vi.mock('../../../src/cli/ui/index.js', () => ({
  createEventRenderer: () => () => {},
  createMinimalRenderer: () => () => {},
  createDetailedRenderer: () => () => {},
  createDebugRenderer: () => () => {},
}));

import runCommand from '../../../src/cli/commands/run.js';

describe('agent run token budget CLI precedence', () => {
  beforeEach(() => {
    harness.config = undefined;
    harness.runnerConfig = undefined;
  });

  // case: S-299.1
  it('passes the CLI budget override to the regular runner ahead of plugin config', async () => {
    harness.config = { tokenBudget: { enabled: true, maxTokens: 42_000 } };
    await runCommand.execute({ host: 'cli', cwd: process.cwd() } as never, {
      task: 'inspect only', budget: 12_000, json: true,
    } as never);
    expect(harness.runnerConfig?.tokenBudget).toEqual({ enabled: true, maxTokens: 12_000 });
  });

  // case: S-299.2
  it('passes the configured budget when the CLI does not override it', async () => {
    harness.config = { tokenBudget: { enabled: true, maxTokens: 42_000 } };
    await runCommand.execute({ host: 'cli', cwd: process.cwd() } as never, { task: 'inspect only', json: true } as never);
    expect(harness.runnerConfig?.tokenBudget).toEqual({ enabled: true, maxTokens: 42_000 });
  });

  // case: S-299.3
  it('leaves the budget unset when neither CLI nor plugin config provides one', async () => {
    await runCommand.execute({ host: 'cli', cwd: process.cwd() } as never, { task: 'inspect only', json: true } as never);
    expect(harness.runnerConfig?.tokenBudget).toBeUndefined();
  });
});

// case: S-374.12
it('registers and closes the approved MCP pack only inside the project checkout', async () => {
  vi.clearAllMocks();
  const ctx = { host: 'cli', cwd: process.cwd() } as never;
  await runCommand.execute(ctx, { task: 'inspect only', json: true } as never);
  expect(harness.runnerConfig).toMatchObject({ maxIterations: 50, temperature: 0.1 });
  expect(harness.register).toHaveBeenCalledWith(expect.objectContaining({ id: 'mcp:kb-labs' }));
  expect(harness.dispose).toHaveBeenCalledOnce();
  await runCommand.execute(ctx, { task: 'inspect only', workingDir: '..', json: true } as never);
  expect(harness.active).toHaveBeenCalledOnce();
});
