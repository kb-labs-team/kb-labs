import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  dispose: vi.fn(),
  register: vi.fn(),
  active: vi.fn(),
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

vi.mock('../../../src/sdk/index.js', () => ({
  AgentSDK: class {
    static setRunnerFactory() {}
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
    record() {}
    getEntries() { return []; }
    async finalize() {}
  },
}));

vi.mock('../../../src/cli/ui/index.js', () => ({
  createEventRenderer: () => () => {},
  createMinimalRenderer: () => () => {},
  createDetailedRenderer: () => () => {},
  createDebugRenderer: () => () => {},
}));

import runCommand from '../../../src/cli/commands/run.js';

const tempDirs: string[] = [];
async function makeTempCwd(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-run-budget-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('agent run token budget CLI precedence', () => {
  beforeEach(() => {
    harness.config = undefined;
    harness.runnerConfig = undefined;
  });

  // case: S-299.1
  it('passes the CLI budget override to the regular runner ahead of plugin config', async () => {
    const cwd = await makeTempCwd();
    harness.config = { tokenBudget: { enabled: true, maxTokens: 42_000 } };
    const res = await runCommand.execute({ host: 'cli', cwd } as never, {
      task: 'inspect only', budget: 12_000, json: true,
    } as never);
    expect(res).not.toMatchObject({ ok: false });
    expect(harness.runnerConfig?.tokenBudget).toEqual({ enabled: true, maxTokens: 12_000 });
  });

  // case: S-299.2
  it('passes the configured budget when the CLI does not override it', async () => {
    const cwd = await makeTempCwd();
    harness.config = { tokenBudget: { enabled: true, maxTokens: 42_000 } };
    await runCommand.execute({ host: 'cli', cwd } as never, { task: 'inspect only', json: true } as never);
    expect(harness.runnerConfig?.tokenBudget).toEqual({ enabled: true, maxTokens: 42_000 });
  });

  // case: S-299.3
  it('leaves the budget unset when neither CLI nor plugin config provides one', async () => {
    const cwd = await makeTempCwd();
    await runCommand.execute({ host: 'cli', cwd } as never, { task: 'inspect only', json: true } as never);
    expect(harness.runnerConfig?.tokenBudget).toBeUndefined();
  });
});

// case: S-374.12
it('registers and closes the approved MCP pack only inside the project checkout', async () => {
  vi.clearAllMocks();
  const cwd = await makeTempCwd();
  const ctx = { host: 'cli', cwd } as never;
  await runCommand.execute(ctx, { task: 'inspect only', json: true } as never);
  expect(harness.runnerConfig).toMatchObject({ maxIterations: 50, temperature: 0.1 });
  expect(harness.register).toHaveBeenCalledWith(expect.objectContaining({ id: 'mcp:kb-labs' }));
  expect(harness.dispose).toHaveBeenCalledOnce();
  await runCommand.execute(ctx, { task: 'inspect only', workingDir: '..', json: true } as never);
  expect(harness.active).toHaveBeenCalledOnce();
});
