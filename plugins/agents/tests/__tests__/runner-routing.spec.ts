import { describe, expect, it, vi } from 'vitest';
import { SDKAgentRunner } from '../../src/core/core/runner.js';
import { AgentSDK } from '../../src/sdk/index.js';
import type { AgentConfig, SpawnAgentRequest } from '../../src/contracts/index.js';

vi.mock('@kb-labs/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
  useAnalytics: () => undefined,
  useLLM: () => ({ chatWithTools: vi.fn(), getProtocolCapabilities: () => ({ reasoningEfforts: [] }) }),
}));

const config: AgentConfig = { workingDir: '/tmp', maxIterations: 5, temperature: 0, tier: 'small' };
type TestRunner = {
  executeWithTier(task: string, tier: string): Promise<unknown>;
  recordTierEscalation(...args: unknown[]): Promise<void>;
  emitRunKpis(...args: unknown[]): Promise<void>;
  spawnChildAgent(request: SpawnAgentRequest, signal: AbortSignal, id: string): Promise<unknown>;
};
function internals(runner: SDKAgentRunner): TestRunner { return runner as unknown as TestRunner; }
function result(escalated: boolean) {
  return {
    success: !escalated, summary: 'result', filesRead: [], filesModified: [], filesCreated: [],
    iterations: 1, tokensUsed: 2, _escalated: escalated, _escalationReason: 'verification failed',
    _metrics: { durationMs: 1, toolCallsTotal: 0, toolSuccessCount: 0, toolErrorCount: 0 },
  };
}

describe('runner model routing', () => {
  // case: S-368.2
  it('escalates with a reason within the configured maximum', async () => {
    const events = vi.fn();
    const runner = new SDKAgentRunner({ ...config, maxTier: 'medium', onEvent: events }, new AgentSDK());
    const internal = internals(runner);
    const execute = vi.spyOn(internal, 'executeWithTier').mockImplementation(async (_task, tier) => result(tier === 'small'));
    vi.spyOn(internal, 'recordTierEscalation').mockResolvedValue(undefined);
    vi.spyOn(internal, 'emitRunKpis').mockResolvedValue(undefined);
    const outcome = await runner.execute('task');
    expect(outcome.success).toBe(true);
    expect(execute.mock.calls.map(call => call[1])).toEqual(['small', 'medium']);
    expect(events).toHaveBeenCalledWith(expect.objectContaining({
      metadata: { modelRouting: expect.objectContaining({ tier: 'medium', reason: 'verification failed' }) },
    }));
  });

  // case: S-368.2
  it('honors explicit child tier within the limit and rejects an out-of-policy tier', async () => {
    const runner = new SDKAgentRunner({ ...config, maxTier: 'medium' }, new AgentSDK());
    const internal = internals(runner);
    const prototype = internals(SDKAgentRunner.prototype);
    const execute = vi.spyOn(prototype, 'executeWithTier').mockResolvedValue(result(false));
    const kpis = vi.spyOn(prototype, 'emitRunKpis').mockResolvedValue(undefined);
    try {
      await internal.spawnChildAgent({ task: 'child', tier: 'medium' }, new AbortController().signal, 'child');
      expect(execute).toHaveBeenCalledWith('child', 'medium', undefined, expect.objectContaining({ allowedToolNames: expect.arrayContaining(['fs_read']) }));
      await expect(internal.spawnChildAgent({ task: 'child', tier: 'large' }, new AbortController().signal, 'child-2'))
        .rejects.toThrow(/limit/);
    } finally { execute.mockRestore(); kpis.mockRestore(); }
  });

  // case: S-368.2
  it('does not escalate past the cap or when escalation is disabled', async () => {
    for (const options of [{ maxTier: 'small' as const }, { enableEscalation: false }]) {
      const runner = new SDKAgentRunner({ ...config, ...options }, new AgentSDK());
      const internal = internals(runner);
      const execute = vi.spyOn(internal, 'executeWithTier').mockResolvedValue(result(true));
      vi.spyOn(internal, 'emitRunKpis').mockResolvedValue(undefined);
      await runner.execute('task');
      expect(execute).toHaveBeenCalledTimes(1);
    }
  });

  // case: S-368.1
  it('fails before a provider call for unsupported effort', async () => {
    const runner = new SDKAgentRunner({ ...config, reasoningEffort: 'high' }, new AgentSDK());
    const outcome = await runner.execute('task');
    expect(outcome.success).toBe(false);
    expect(outcome.summary).toMatch(/reasoning effort.*unavailable/i);
  });
});

describe('delegated memory isolation', () => {
  // case: S-370.57
  it('uses independent child session storage while retaining parent correlation and tool scope', async () => {
    const onEvent = vi.fn();
    const runner = new SDKAgentRunner({
      ...config, sessionId: 'parent-session', sessionStorageDir: '/tmp/parent-storage',
      allowedTools: ['fs_read'], maxTier: 'medium', onEvent,
    }, new AgentSDK());
    const prototype = internals(SDKAgentRunner.prototype);
    const captured: AgentConfig[] = [];
    const execute = vi.spyOn(prototype, 'executeWithTier').mockImplementation(async function (this: SDKAgentRunner) {
      captured.push((this as unknown as { config: AgentConfig }).config);
      return { ...result(false), reportOutcome: 'completed' as const };
    });
    const kpis = vi.spyOn(prototype, 'emitRunKpis').mockResolvedValue(undefined);
    try {
      const first = await internals(runner).spawnChildAgent(
        { task: 'first', allowedTools: ['fs_read', 'fs_write'] }, new AbortController().signal, 'child-1',
      );
      await internals(runner).spawnChildAgent(
        { task: 'second', allowedTools: ['fs_read'] }, new AbortController().signal, 'child-2',
      );
      expect(first).toMatchObject({ success: true, summary: 'result' });
      expect(captured).toHaveLength(2);
      expect(captured[0]!.sessionId).toBeTruthy();
      expect(captured[0]!.sessionId).not.toBe('parent-session');
      expect(captured[1]!.sessionId).not.toBe(captured[0]!.sessionId);
      expect(captured[0]).toMatchObject({
        sessionStorageDir: '/tmp/parent-storage', parentAgentId: expect.any(String),
        agentId: 'child-1', allowedTools: ['fs_read'],
      });
      captured[0]!.onEvent?.({
        type: 'agent:start', timestamp: '2026-12-28T00:00:00Z',
        sessionId: captured[0]!.sessionId, agentId: 'child-1',
        data: { task: 'first', tier: 'small', maxIterations: 5, toolCount: 1 },
      });
      expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'parent-session', agentId: 'child-1',
      }));
    } finally { execute.mockRestore(); kpis.mockRestore(); }
  });
});
