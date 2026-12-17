import { describe, it, expect, vi } from 'vitest';
import { LinearExecutionLoop } from '../../src/core/execution/linear-execution-loop.js';
import type { LoopContext, LLMCallResult, ToolOutput, ToolCallInput } from '../../src/sdk/index.js';
import type { RunContext, ControlAction } from '../../src/sdk/index.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeMeta() {
  const store = new Map<string, Map<string, unknown>>();
  return {
    get: vi.fn(<T>(ns: string, key: string): T | undefined => store.get(ns)?.get(key) as T | undefined),
    set: vi.fn((ns: string, key: string, value: unknown) => {
      if (!store.has(ns)) {store.set(ns, new Map());}
      store.get(ns)!.set(key, value);
    }),
    getNamespace: vi.fn((ns: string) => Object.fromEntries(store.get(ns) ?? new Map())),
    _store: store,
  };
}

function makeRunCtx(overrides: Partial<RunContext> = {}): RunContext {
  return {
    task: 'test task',
    tier: 'medium',
    messages: [],
    tools: [],
    iteration: 0,
    maxIterations: 20,
    aborted: false,
    abortSignal: new AbortController().signal,
    requestId: 'req-1',
    meta: makeMeta(),
    ...overrides,
  } as RunContext;
}

function makeLLMResponse(overrides: Partial<LLMCallResult> = {}): LLMCallResult {
  return {
    content: '',
    toolCalls: [],
    ...overrides,
  };
}

function makeCtx(runCtx: RunContext, llmResponses: LLMCallResult[]): LoopContext {
  let callIndex = 0;
  return {
    run: runCtx,
    beforeIteration: vi.fn(async (): Promise<ControlAction> => 'continue'),
    afterIteration: vi.fn(async (): Promise<void> => {}),
    appendMessage: vi.fn(),
    callLLM: vi.fn(async () => {
      const r = llmResponses[callIndex];
      callIndex++;
      return r ?? makeLLMResponse();
    }),
    executeTools: vi.fn(async (): Promise<ToolOutput[]> => []),
    evaluateRun: vi.fn(async () => null),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('public progress', () => {
  const loop = new LinearExecutionLoop();
  // case: S-364.32
  it('keeps short silent tool runs free of generic progress', async () => {
    const emit = vi.fn();
    const run = makeRunCtx({ eventBus: { emit } as unknown as RunContext['eventBus'] });
    const ctx = makeCtx(run, [
      makeLLMResponse({ toolCalls: [{ id: '1', name: 'grep_search', input: {} }] }),
      makeLLMResponse({ toolCalls: [{ id: '2', name: 'Bash', input: {} }] }),
      makeLLMResponse({ content: 'Finished' }),
    ]);
    ctx.executeTools = vi.fn(async (inputs: ToolCallInput[]) => inputs.map(input => ({
      toolCallId: input.id, success: input.name !== 'Bash', output: 'private output',
    })));
    await loop.run(ctx);
    expect(emit.mock.calls.filter(([event]) => event === 'public:progress')).toHaveLength(0);
  });

  // case: S-364.32
  it('publishes informative progress during extended silent tool work', async () => {
    const emit = vi.fn();
    const run = makeRunCtx({ eventBus: { emit } as unknown as RunContext['eventBus'] });
    const calls = ['fs_read', 'grep_search', 'fs_read', 'fs_read', 'grep_search', 'fs_read', 'fs_read', 'fs_read'].map((name, i) => ({
      id: String(i), name, input: { path: String(i) },
    }));
    const ctx = makeCtx(run, [
      ...calls.map(call => makeLLMResponse({ toolCalls: [call] })),
      makeLLMResponse({ content: 'Finished' }),
    ]);
    ctx.executeTools = vi.fn(async (inputs: ToolCallInput[]) => inputs.map(input => ({
      toolCallId: input.id, success: true, output: 'private output',
    })));
    await loop.run(ctx);
    const updates = emit.mock.calls.filter(([event]) => event === 'public:progress');
    expect(updates).toHaveLength(2);
    expect(updates[0]?.[1].message).toMatch(/read|search/i);
    expect(updates[1]?.[1].message).toMatch(/read|search/i);
    expect(JSON.stringify(updates)).not.toContain('private output');
    expect(ctx.callLLM).toHaveBeenCalledTimes(9);
  });

});
