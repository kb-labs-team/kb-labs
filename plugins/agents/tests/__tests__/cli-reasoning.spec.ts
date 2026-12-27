import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, TaskResult } from '../../src/contracts/index.js';

const harness = vi.hoisted(() => ({
  supported: [] as string[],
  runnerConfig: undefined as AgentConfig | undefined,
  starts: 0,
  probes: [] as string[],
}));

vi.mock('@kb-labs/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kb-labs/sdk')>()),
  useLLM: ({ tier }: { tier: string }) => ({
    getProtocolCapabilities: () => {
      harness.probes.push(tier);
      return { reasoningEfforts: harness.supported };
    },
  }),
  useActivity: () => undefined,
  useAnalytics: () => null,
  useCache: () => null,
  useConfig: async () => undefined,
}));

vi.mock('../../src/tracing/index.js', () => ({
  IncrementalTraceWriter: class {
    trace() {}
    getEntries() { return []; }
    async finalize() {}
  },
}));

import { bootstrapAgentSDK } from '../../src/core/index.js';
import { AgentSDK } from '../../src/sdk/index.js';
import command from '../../src/cli/commands/run.js';

const roots: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-cli-reasoning-')));
  roots.push(dir);
  return dir;
}

describe('agent run reasoning effort', () => {
  let previousFactory: ReturnType<typeof AgentSDK.getRunnerFactory> = null;

  beforeEach(() => {
    previousFactory = AgentSDK.getRunnerFactory();
    harness.supported = [];
    harness.runnerConfig = undefined;
    harness.starts = 0;
    harness.probes = [];
    AgentSDK.setRunnerFactory((config) => {
      harness.runnerConfig = config;
      return {
        agentId: 'test-runner',
        execute: async (): Promise<TaskResult> => {
          harness.starts++;
          return {
            success: true,
            summary: '',
            filesCreated: [],
            filesModified: [],
            filesRead: [],
            iterations: 1,
            tokensUsed: 0,
          };
        },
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

  // case: S-372.1
  it('passes a supported effort to the runner for the selected tier', async () => {
    const root = await makeRoot();
    harness.supported = ['high'];
    const result = await command.execute(
      { host: 'cli', cwd: root } as never,
      { task: 'Inspect the project', tier: 'medium', 'reasoning-effort': 'high', json: true } as never,
    );
    expect(result).not.toMatchObject({ ok: false });
    expect(harness.probes).toContain('medium');
    expect(harness.runnerConfig?.reasoningEffort).toBe('high');
    expect(harness.starts).toBe(1);
  });

  // case: S-372.2
  it.each(['high', 'maximum'])('rejects unsupported or invalid effort %s before starting', async (effort) => {
    const root = await makeRoot();
    const result = await command.execute(
      { host: 'cli', cwd: root } as never,
      { task: 'Inspect the project', 'reasoning-effort': effort, json: true } as never,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/reasoning effort/i), hint: expect.any(String) },
    });
    expect(harness.runnerConfig).toBeUndefined();
    expect(harness.starts).toBe(0);
  });

  // case: S-372.2
  it('retains the provider default when omitted', async () => {
    const root = await makeRoot();
    await command.execute(
      { host: 'cli', cwd: root } as never,
      { task: 'Inspect', json: true } as never,
    );
    expect(harness.runnerConfig?.reasoningEffort).toBeUndefined();
    expect(harness.starts).toBe(1);
  });
});
