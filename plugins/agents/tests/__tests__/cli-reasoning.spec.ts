import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  supported: [] as string[],
  runnerConfig: undefined as { reasoningEffort?: string } | undefined,
  starts: 0,
  probes: [] as string[],
}));
vi.mock('@kb-labs/sdk', async original => ({
  ...await original<typeof import('@kb-labs/sdk')>(),
  useLLM: ({ tier }: { tier: string }) => ({ getProtocolCapabilities: () => {
    harness.probes.push(tier);
    return { reasoningEfforts: harness.supported };
  } }),
  useActivity: () => undefined, useAnalytics: () => null, useCache: () => null, useConfig: async () => undefined,
}));
vi.mock('../../src/core/index.js', () => {
  class MockSessionManager {
    async createSession() { return { id: 'session' }; }
    async createUserTurn() {}
    async addEvent() {}
  }
  return {
    SessionManager: MockSessionManager,
    createProjectSessionManager: () => new MockSessionManager(),
    PlanDocumentService: class {},
    SpecModeHandler: class {},
    bootstrapAgentSDK() {},
    createSessionMemoryBridge: () => ({}),
    createCoreToolPack: () => ({}),
  };
});
vi.mock('../../src/sdk/index.js', () => ({ AgentSDK: class {
  register() {}
  createRunner(config: typeof harness.runnerConfig) {
    harness.runnerConfig = config;
    return { execute: async () => { harness.starts++; return { success: true, summary: '', iterations: 1, tokensUsed: 0 }; } };
  }
} }));
vi.mock('../../src/runtime/index.js', () => ({ createDefaultResponseRequirementsSelector: () => ({ select: async () => ({}) }) }));
vi.mock('../../src/tracing/index.js', () => ({ IncrementalTraceWriter: class {
  trace() {} getEntries() { return []; } async finalize() {}
} }));
vi.mock('../../src/tools/index.js', () => ({ createToolRegistry: () => ({}) }));
vi.mock('../../src/cli/ui/index.js', () => ({ createEventRenderer: () => () => {}, createMinimalRenderer: () => () => {},
  createDetailedRenderer: () => () => {}, createDebugRenderer: () => () => {} }));

import command from '../../src/cli/commands/run.js';

describe('agent run reasoning effort', () => {
  beforeEach(() => { harness.supported = []; harness.runnerConfig = undefined; harness.starts = 0; harness.probes = []; });
  // case: S-372.1
  it('passes a supported effort to the runner for the selected tier', async () => {
    harness.supported = ['high'];
    const result = await command.execute({ host: 'cli', cwd: process.cwd() } as never,
      { task: 'Inspect the project', tier: 'medium', 'reasoning-effort': 'high', json: true } as never);
    expect(result).not.toMatchObject({ ok: false });
    expect(harness.probes).toContain('medium');
    expect(harness.runnerConfig?.reasoningEffort).toBe('high');
    expect(harness.starts).toBe(1);
  });
  // case: S-372.2
  it.each(['high', 'maximum'])('rejects unsupported or invalid effort %s before starting', async effort => {
    const result = await command.execute({ host: 'cli', cwd: process.cwd() } as never,
      { task: 'Inspect the project', 'reasoning-effort': effort, json: true } as never);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/reasoning effort/i), hint: expect.any(String) } });
    expect(harness.runnerConfig).toBeUndefined();
    expect(harness.starts).toBe(0);
  });
  // case: S-372.2
  it('retains the provider default when omitted', async () => {
    await command.execute({ host: 'cli', cwd: process.cwd() } as never, { task: 'Inspect', json: true } as never);
    expect(harness.runnerConfig?.reasoningEffort).toBeUndefined();
    expect(harness.starts).toBe(1);
  });
});
