import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, TaskResult } from '../../../src/contracts/index.js';

const harness = vi.hoisted(() => ({
  config: undefined as { tokenBudget?: { enabled?: boolean; maxTokens?: number } } | undefined,
  runnerConfig: undefined as AgentConfig | undefined,
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk')>()),
  useActivity: () => undefined,
  useAnalytics: () => null,
  useCache: () => null,
  useConfig: async () => harness.config,
}));

vi.mock('../../../src/tracing/index.js', () => ({
  IncrementalTraceWriter: class {
    trace() {}
    getEntries() { return []; }
    async finalize() {}
  },
}));

import { bootstrapAgentSDK } from '../../../src/core/index.js';
import { AgentSDK } from '../../../src/sdk/index.js';
import runCommand from '../../../src/cli/commands/run.js';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-run-budget-')));
  roots.push(dir);
  return dir;
}

describe('agent run token budget CLI precedence', () => {
  let previousFactory: ReturnType<typeof AgentSDK.getRunnerFactory> = null;

  beforeEach(() => {
    previousFactory = AgentSDK.getRunnerFactory();
    harness.config = undefined;
    harness.runnerConfig = undefined;
    AgentSDK.setRunnerFactory((config) => {
      harness.runnerConfig = config;
      return {
        agentId: 'test-runner',
        execute: async (): Promise<TaskResult> => ({
          success: true,
          summary: 'done',
          filesCreated: [],
          filesModified: [],
          filesRead: [],
          iterations: 1,
          tokensUsed: 0,
        }),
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

  // case: S-299.1
  it('passes the CLI budget override to the regular runner ahead of plugin config', async () => {
    const root = await makeRoot();
    harness.config = { tokenBudget: { enabled: true, maxTokens: 42_000 } };
    await runCommand.execute(
      { host: 'cli', cwd: root } as never,
      { task: 'inspect only', budget: 12_000, json: true } as never,
    );
    expect(harness.runnerConfig?.tokenBudget).toEqual({ enabled: true, maxTokens: 12_000 });
  });

  // case: S-299.2
  it('passes the configured budget when the CLI does not override it', async () => {
    const root = await makeRoot();
    harness.config = { tokenBudget: { enabled: true, maxTokens: 42_000 } };
    await runCommand.execute(
      { host: 'cli', cwd: root } as never,
      { task: 'inspect only', json: true } as never,
    );
    expect(harness.runnerConfig?.tokenBudget).toEqual({ enabled: true, maxTokens: 42_000 });
  });

  // case: S-299.3
  it('leaves the budget unset when neither CLI nor plugin config provides one', async () => {
    const root = await makeRoot();
    await runCommand.execute(
      { host: 'cli', cwd: root } as never,
      { task: 'inspect only', json: true } as never,
    );
    expect(harness.runnerConfig?.tokenBudget).toBeUndefined();
  });
});
