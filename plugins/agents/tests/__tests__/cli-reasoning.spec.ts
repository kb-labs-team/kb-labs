import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  supported: [] as string[],
  turnRunId: undefined as string | undefined,
  runnerConfig: undefined as { tier?: string; modelRoutingReason?: string; reasoningEffort?: string; runId?: string; verification?: {selection: string; open: unknown}; deadlineMs?: number } | undefined,
  starts: 0,
  delayMs: 0,
  lateSuccess: false,
  incomplete: '',
  events: [] as unknown[],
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
vi.mock('../../src/core/index.js', () => ({
  SessionManager: class {
    async createSession() { return { id: 'session' }; }
    async createUserTurn(_id: string, _task: string, runId: string) { harness.turnRunId = runId; }
    async addEvent(_id: string, event: unknown) { harness.events.push(event); }
  },
  createProjectSessionManager: () => new (class {
    async createSession() { return { id: 'session' }; }
    async createUserTurn(_id: string, _task: string, runId: string) { harness.turnRunId = runId; }
    async addEvent(_id: string, event: unknown) { harness.events.push(event); }
    async storeTraceArtifacts() {}
    async attachFileChangesToTurn() {}
  })(),
  PlanDocumentService: class {}, SpecModeHandler: class {}, bootstrapAgentSDK() {},
  createSessionMemoryBridge: () => ({}), createCoreToolPack: () => ({}),
}));
vi.mock('../../src/sdk/index.js', () => ({ AgentSDK: class {
  register() {}
  createRunner(config: typeof harness.runnerConfig) {
    harness.runnerConfig = config;
    return { execute: async () => { harness.starts++;
      if (harness.delayMs) {await new Promise(resolve => setTimeout(resolve, harness.delayMs));}
      if (harness.incomplete) {
        return { success: false, summary: harness.incomplete, metrics: { stopReasonCode: 'report_incomplete' },
          iterations: 2, tokensUsed: 0 };
      }
      return { success: !harness.delayMs || harness.lateSuccess, summary: '', iterations: 1, tokensUsed: 0 }; } };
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
  // case: S-368.6
  it.each([undefined, 'auto', 'small'] as const)('uses the shared route for --tier %s', async tier => {
    await command.execute({ host: 'cli', cwd: process.cwd() } as never,
      { task: 'Explain this result.', tier, json: true } as never);
    expect(harness.runnerConfig).toMatchObject({
      tier: tier === 'small' ? 'small' : 'medium', modelRoutingReason: expect.any(String),
    });
  });
  // case: S-372.9
  it('passes the persisted user turn identity to the runner', async () => {
    const ids = new Set<string>();
    for (let i = 0; i < 2; i++) {
      await command.execute({ host: 'cli', cwd: process.cwd() } as never,
        { task: 'Inspect the project', json: true } as never);
      expect(harness.turnRunId).toBeTruthy();
      expect(harness.runnerConfig?.runId).toBe(harness.turnRunId);
      ids.add(harness.turnRunId!);
    }
    expect(ids.size).toBe(2);
  });
  // case: S-491.69
  it('selects one fixed offline Node check only in execute mode', async () => {
    const flags = { task: 'Fix', 'verify-node': 'check.cjs,lib.cjs', json: true };
    const ctx = { host: 'cli', cwd: process.cwd() } as never;
    await command.execute(ctx, flags as never);
    expect(harness.runnerConfig?.verification).toMatchObject({selection: flags['verify-node'], open: expect.any(Function)});
    for (const extra of [{mode: 'plan'}, {'verify-go': '.:.'}, {'verify-node': ''}]) {
      expect(await command.execute(ctx, { ...flags, ...extra } as never)).toMatchObject({ok: false});
    }
    expect(harness.starts).toBe(1);
  });
  // case: S-491.15
  it('forwards a fixed verification selection only for execute runs', async () => {
    const flags = { task: 'Fix', 'verify-go': 'tools/app:./internal/api#changed', json: true };
    const ctx = { host: 'cli', cwd: process.cwd() } as never;
    await command.execute(ctx, flags as never);
    expect(harness.runnerConfig?.verification).toMatchObject({selection: flags['verify-go'], open: expect.any(Function)});
    const result = await command.execute(ctx, { ...flags, mode: 'plan' } as never);
    expect(result).toMatchObject({ ok: false });
    expect(harness.starts).toBe(1);
  });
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

// case: S-370.36
it('passes the CLI deadline measured from the original start', async () => {
  const started = Date.now();
  await command.execute({host: 'cli', cwd: process.cwd()} as never,
    {task: 'Inspect the project', timeout: 240, json: true} as never);
  expect(harness.runnerConfig?.deadlineMs).toBeGreaterThanOrEqual(started + 240000);
  expect(harness.runnerConfig?.deadlineMs).toBeLessThanOrEqual(Date.now() + 240000);
});

// case: S-491.28
it.each([false, true])('preserves the timeout when the runner returns success=%s after cancellation', async success => {
  harness.delayMs = 30;
  harness.lateSuccess = success;
  try {
    const result = await command.execute({host: 'cli', cwd: process.cwd()} as never,
      {task: 'Inspect the project', timeout: 0.01, json: true} as never);
    expect(result).toMatchObject({ok: false, error: {
      code: 'KB_RUNTIME_TIMEOUT', message: expect.stringContaining('0.01s'),
    }});
  } finally {harness.delayMs = 0;}
});

// case: S-369.18
it('keeps an unresolved confirmation in CLI errors and synthetic session events', async () => {
  harness.incomplete = 'Log read did not succeed: confirmation unavailable.';
  harness.events = [];
  try {
    const result = await command.execute({ host: 'cli', cwd: process.cwd() } as never,
      { task: 'Read logs', json: true } as never);
    expect(result).toMatchObject({ ok: false, error: {
      code: 'KB_RUNTIME_COMMAND_FAILED', message: harness.incomplete,
    } });
    expect(harness.events.at(-1)).toMatchObject({ type: 'agent:end', data: {
      success: false, summary: harness.incomplete, stopReason: 'report_incomplete',
    } });
  } finally { harness.incomplete = ''; }
});
