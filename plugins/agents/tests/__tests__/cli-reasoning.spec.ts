import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../../src/core/index.js';

const harness = vi.hoisted(() => ({
  supported: [] as string[],
  runnerConfig: undefined as { tier?: string; modelRoutingReason?: string; reasoningEffort?: string; runId?: string; verification?: { selection: string; open: unknown }; deadlineMs?: number } | undefined,
  starts: 0,
  delayMs: 0,
  lateSuccess: false,
  incomplete: '',
  probes: [] as string[],
}));

vi.mock('@kb-labs/sdk', async original => ({
  ...await original<typeof import('@kb-labs/sdk')>(),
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

vi.mock('../../src/sdk/index.js', () => ({
  AgentSDK: class {
    static setRunnerFactory() {}
    register() {}
    createRunner(config: typeof harness.runnerConfig) {
      harness.runnerConfig = config;
      return {
        execute: async () => {
          harness.starts++;
          if (harness.delayMs) {
            await new Promise(resolve => { setTimeout(resolve, harness.delayMs); });
          }
          if (harness.incomplete) {
            return {
              success: false,
              summary: harness.incomplete,
              metrics: { stopReasonCode: 'report_incomplete' },
              iterations: 2,
              tokensUsed: 0,
            };
          }
          return { success: !harness.delayMs || harness.lateSuccess, summary: '', iterations: 1, tokensUsed: 0 };
        },
      };
    }
  },
}));
vi.mock('../../src/runtime/index.js', () => ({ createDefaultResponseRequirementsSelector: () => ({ select: async () => ({}) }) }));
vi.mock('../../src/tracing/index.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/tracing/index.js')>(),
  IncrementalTraceWriter: class {
    trace() {}
    record() {}
    getEntries() { return []; }
    async finalize() {}
  },
}));
vi.mock('../../src/cli/ui/index.js', () => ({
  createEventRenderer: () => () => {},
  createMinimalRenderer: () => () => {},
  createDetailedRenderer: () => () => {},
  createDebugRenderer: () => () => {},
}));

import command from '../../src/cli/commands/run.js';

const tempDirs: string[] = [];
async function makeTempCwd(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agent-cli-reasoning-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('agent run reasoning effort', () => {
  beforeEach(() => {
    harness.supported = [];
    harness.runnerConfig = undefined;
    harness.starts = 0;
    harness.probes = [];
  });

  // case: S-368.6
  it.each([undefined, 'auto', 'small'] as const)('uses the shared route for --tier %s', async tier => {
    const cwd = await makeTempCwd();
    await command.execute({ host: 'cli', cwd } as never,
      { task: 'Explain this result.', tier, json: true } as never);
    expect(harness.runnerConfig).toMatchObject({
      tier: tier === 'small' ? 'small' : 'medium',
      modelRoutingReason: expect.any(String),
    });
  });

  // case: S-372.9
  it('passes the persisted user turn identity to the runner', async () => {
    const cwd = await makeTempCwd();
    const ids = new Set<string>();
    for (let i = 0; i < 2; i++) {
      await command.execute({ host: 'cli', cwd } as never,
        { task: 'Inspect the project', json: true } as never);
      expect(harness.runnerConfig?.runId).toBeTruthy();
      ids.add(harness.runnerConfig!.runId!);
    }
    expect(ids.size).toBe(2);
    const manager = new SessionManager(cwd);
    const { sessions } = await manager.listSessions();
    const persistedTurnIds = new Set<string>();
    for (const session of sessions) {
      const turns = await manager.getTurns(session.id);
      for (const turn of turns) {
        if (turn.type === 'user') {
          persistedTurnIds.add(turn.id);
        }
      }
    }
    for (const id of ids) {
      expect(persistedTurnIds.has(`turn-${id}-user`)).toBe(true);
    }
  });

  // case: S-491.69
  it('selects one fixed offline Node check only in execute mode', async () => {
    const cwd = await makeTempCwd();
    const flags = { task: 'Fix', 'verify-node': 'check.cjs,lib.cjs', json: true };
    const ctx = { host: 'cli', cwd } as never;
    await command.execute(ctx, flags as never);
    expect(harness.runnerConfig?.verification).toMatchObject({ selection: flags['verify-node'], open: expect.any(Function) });
    for (const extra of [{ mode: 'plan' }, { 'verify-go': '.:.' }, { 'verify-node': '' }]) {
      expect(await command.execute(ctx, { ...flags, ...extra } as never)).toMatchObject({ ok: false });
    }
    expect(harness.starts).toBe(1);
  });

  // case: S-491.15
  it('forwards a fixed verification selection only for execute runs', async () => {
    const cwd = await makeTempCwd();
    const flags = { task: 'Fix', 'verify-go': 'tools/app:./internal/api#changed', json: true };
    const ctx = { host: 'cli', cwd } as never;
    await command.execute(ctx, flags as never);
    expect(harness.runnerConfig?.verification).toMatchObject({ selection: flags['verify-go'], open: expect.any(Function) });
    const result = await command.execute(ctx, { ...flags, mode: 'plan' } as never);
    expect(result).toMatchObject({ ok: false });
    expect(harness.starts).toBe(1);
  });

  // case: S-372.1
  it('passes a supported effort to the runner for the selected tier', async () => {
    const cwd = await makeTempCwd();
    harness.supported = ['high'];
    const result = await command.execute({ host: 'cli', cwd } as never,
      { task: 'Inspect the project', tier: 'medium', 'reasoning-effort': 'high', json: true } as never);
    expect(result).not.toMatchObject({ ok: false });
    expect(harness.probes).toContain('medium');
    expect(harness.runnerConfig?.reasoningEffort).toBe('high');
    expect(harness.starts).toBe(1);
  });

  // case: S-372.2
  it.each(['high', 'maximum'])('rejects unsupported or invalid effort %s before starting', async effort => {
    const cwd = await makeTempCwd();
    const result = await command.execute({ host: 'cli', cwd } as never,
      { task: 'Inspect the project', 'reasoning-effort': effort, json: true } as never);
    expect(result).toMatchObject({ ok: false, error: { message: expect.stringMatching(/reasoning effort/i), hint: expect.any(String) } });
    expect(harness.runnerConfig).toBeUndefined();
    expect(harness.starts).toBe(0);
  });

  // case: S-372.2
  it('retains the provider default when omitted', async () => {
    const cwd = await makeTempCwd();
    await command.execute({ host: 'cli', cwd } as never, { task: 'Inspect', json: true } as never);
    expect(harness.runnerConfig?.reasoningEffort).toBeUndefined();
    expect(harness.starts).toBe(1);
  });
});

// case: S-370.36
it('passes the CLI deadline measured from the original start', async () => {
  const cwd = await makeTempCwd();
  const started = Date.now();
  await command.execute({ host: 'cli', cwd } as never,
    { task: 'Inspect the project', timeout: 240, json: true } as never);
  expect(harness.runnerConfig?.deadlineMs).toBeGreaterThanOrEqual(started + 240000);
  expect(harness.runnerConfig?.deadlineMs).toBeLessThanOrEqual(Date.now() + 240000);
});

// case: S-491.28
it.each([false, true])('preserves the timeout when the runner returns success=%s after cancellation', async success => {
  const cwd = await makeTempCwd();
  harness.delayMs = 30;
  harness.lateSuccess = success;
  try {
    const result = await command.execute({ host: 'cli', cwd } as never,
      { task: 'Inspect the project', timeout: 0.01, json: true } as never);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_TIMEOUT',
        message: expect.stringContaining('0.01s'),
      },
    });
  } finally {
    harness.delayMs = 0;
  }
});

// case: S-369.18
it('keeps an unresolved confirmation in CLI errors and synthetic session events', async () => {
  const cwd = await makeTempCwd();
  harness.incomplete = 'Log read did not succeed: confirmation unavailable.';
  try {
    const result = await command.execute({ host: 'cli', cwd } as never,
      { task: 'Read logs', json: true } as never);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'KB_RUNTIME_COMMAND_FAILED',
        message: harness.incomplete,
      },
    });
    const manager = new SessionManager(cwd);
    const { sessions } = await manager.listSessions();
    expect(sessions.length).toBeGreaterThanOrEqual(1);
    const events = await manager.getSessionEvents(sessions[0]!.id);
    expect(events.at(-1)).toMatchObject({
      type: 'agent:end',
      data: {
        success: false,
        summary: harness.incomplete,
        stopReason: 'report_incomplete',
      },
    });
  } finally {
    harness.incomplete = '';
  }
});
