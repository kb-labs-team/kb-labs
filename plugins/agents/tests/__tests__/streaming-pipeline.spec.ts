import { describe, expect, it } from 'vitest';
import type { ILLM, LLMMessage } from '@kb-labs/sdk';
import { DEFAULT_FEATURE_FLAGS } from '../../src/contracts/index.js';
import type { TurnDelta } from '../../src/contracts/index.js';
import { ContextMetaImpl } from '../../src/core/core/run-context.js';
import { LoopContextImpl } from '../../src/core/core/loop-context.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { LinearExecutionLoop } from '../../src/core/execution/linear-execution-loop.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { ObservabilityMiddleware } from '../../src/core/middleware/builtin/observability-middleware.js';
import { MiddlewarePipeline } from '../../src/core/middleware/pipeline.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import { diffTurn } from '../../src/core/planning/turn-diff.js';
import { SessionEventPublisher } from '../../src/rest/session-event-publisher.js';
import type { RunContext } from '../../src/sdk/index.js';
import { applyDelta, createInitialState } from '../../src/studio/turn-reducer.js';

describe('streaming pipeline', () => {
  // case: S-364.19
  it('projects text before the model completes and retains one final answer', async () => {
    let release!: () => void;
    const completionGate = new Promise<void>(resolve => { release = resolve; });
    let firstPatch!: () => void;
    const firstPatchArrived = new Promise<void>(resolve => { firstPatch = resolve; });
    const patches: TurnDelta[] = [];
    let projection = createInitialState();
    let seq = 0;
    const assembler = new TurnAssembler();
    const errors: unknown[] = [];
    const publisher = new SessionEventPublisher(async event => {
      const turnId = assembler.getTurnIdForEvent(event);
      if (!turnId) { return; }
      const previous = assembler.peekTurn(turnId);
      const before = previous ? structuredClone(previous) : null;
      const after = assembler.processEvent(event) ?? assembler.peekTurn(turnId);
      if (!after) { return; }
      for (const patch of diffTurn(before, after, ++seq)) {
        const saved = structuredClone(patch);
        patches.push(saved);
        projection = applyDelta(projection, saved).state;
        if (saved.kind === 'turn:step:appended' && saved.step.type === 'text') { firstPatch(); }
      }
    }, error => { errors.push(error); });
    const run: RunContext = {
      task: 'Tell a story', tier: 'medium', messages: [], tools: [],
      iteration: 1, maxIterations: 3, aborted: false, abortSignal: new AbortController().signal,
      requestId: 'request', sessionId: 'session', meta: new ContextMetaImpl(),
      eventBus: createEventBus(), debug: false,
    };
    const observer = new ObservabilityMiddleware('agent', undefined, 'session', event => publisher.publish(event));
    const pipeline = new MiddlewarePipeline([observer], { featureFlags: DEFAULT_FEATURE_FLAGS });
    let receivedSignal: AbortSignal | undefined;
    const llm: ILLM = {
      async complete() { throw new Error('Unexpected completion'); },
      async *stream() { throw new Error('Unexpected stream'); },
      async chatWithTools(_messages, options) {
        receivedSignal = options.signal;
        options.onTextDelta?.('Hello');
        await completionGate;
        options.onTextDelta?.(' world');
        return { content: 'Hello world', model: 'scripted', usage: { promptTokens: 0, completionTokens: 0 }, toolCalls: [] };
      },
    };
    const messages: LLMMessage[] = [];
    const executor = new ToolExecutor(new ToolManager(), [], []);
    const context = new LoopContextImpl(run, messages, llm, pipeline, executor, () => {}, async () => null);
    await pipeline.onStart(run);
    const response = context.callLLM();
    try {
      await firstPatchArrived;
      expect(receivedSignal).toBe(run.abortSignal);
      expect(projection.turnsById.get('turn-agent')?.steps).toMatchObject([{ type: 'text', content: 'Hello' }]);
      expect(projection.turnsById.get('turn-agent')?.status).toBe('streaming');
      expect(patches.some(patch => patch.kind === 'turn:status')).toBe(false);
    } finally {
      release();
    }
    const result = await response;
    run.meta.set('agent', 'finalAnswer', result.content);
    await pipeline.onStop(run, 'no_tool_calls');
    await publisher.drain();
    const final = projection.turnsById.get('turn-agent');
    expect(errors).toEqual([]);
    expect(final?.status).toBe('completed');
    expect(final?.steps.filter(step => step.type === 'text')).toMatchObject([{ type: 'text', content: 'Hello world' }]);
    expect(patches.some(patch => patch.kind === 'turn:step:updated')).toBe(true);
  });
  // case: S-472.7
  it.each([true, false])('records filtered requests only in explicit debug mode (%s)', async debug => {
    const eventBus = createEventBus();
    const seen: unknown[] = [];
    eventBus.on('llm:debug', event => { seen.push(event.messages); });
    const run: RunContext = {
      task: 'Check', tier: 'medium', messages: [], tools: [],
      iteration: 1, maxIterations: 3, aborted: false, abortSignal: new AbortController().signal,
      requestId: 'filtered', meta: new ContextMetaImpl(), eventBus, debug,
    };
    const observer = new ObservabilityMiddleware('agent', undefined, 'session', () => {});
    const pipeline = new MiddlewarePipeline([observer, {
      name: 'filter', order: 15, beforeLLMCall: () => ({ messages: [{ role: 'user', content: 'sent' }] }),
    }], { featureFlags: DEFAULT_FEATURE_FLAGS });
    const llm: ILLM = {
      async complete() { throw new Error('Unexpected completion'); },
      async *stream() { throw new Error('Unexpected stream'); },
      async chatWithTools(messages) {
        expect(messages[0]?.content).toBe('sent');
        return { content: 'Done', model: 'test', usage: { promptTokens: 1, completionTokens: 1 } };
      },
    };
    await pipeline.onStart(run);
    const context = new LoopContextImpl(run, [{ role: 'user', content: 'discarded' }], llm, pipeline, new ToolExecutor(new ToolManager(), [], []), () => {}, async () => null);
    await context.callLLM();
    expect(seen).toEqual(debug ? [[{ role: 'user', content: 'sent' }]] : []);
  });

  // case: S-365.3
  it('ignores late deltas after the run is aborted', async () => {
    const controller = new AbortController();
    const eventBus = createEventBus();
    const chunks: string[] = [];
    eventBus.on('llm:stream', event => { chunks.push(event.chunk); });
    const run: RunContext = {
      task: 'Tell a story', tier: 'medium', messages: [], tools: [],
      iteration: 1, maxIterations: 3, aborted: false, abortSignal: controller.signal,
      requestId: 'request', sessionId: 'session', meta: new ContextMetaImpl(), eventBus, debug: false,
    };
    const llm: ILLM = {
      async complete() { throw new Error('Unexpected completion'); },
      async *stream() { throw new Error('Unexpected stream'); },
      async chatWithTools(_messages, options) {
        options.onTextDelta?.('Before');
        controller.abort();
        options.onTextDelta?.('Late');
        return { content: 'Before', model: 'scripted', usage: { promptTokens: 0, completionTokens: 0 }, toolCalls: [] };
      },
    };
    const pipeline = new MiddlewarePipeline([], { featureFlags: DEFAULT_FEATURE_FLAGS });
    const context = new LoopContextImpl(run, [], llm, pipeline, new ToolExecutor(new ToolManager(), [], []), () => {}, async () => null);
    await context.callLLM();
    expect(chunks).toEqual(['Before']);
  });

  // case: S-365.3
  it('treats a cancelled model request as a stopped run', async () => {
    const controller = new AbortController();
    const run: RunContext = {
      task: 'Tell a story', tier: 'medium', messages: [], tools: [],
      iteration: 1, maxIterations: 3, aborted: false, abortSignal: controller.signal,
      requestId: 'request', sessionId: 'session', meta: new ContextMetaImpl(),
      eventBus: createEventBus(), debug: false,
    };
    const llm: ILLM = {
      async complete() { throw new Error('Unexpected completion'); },
      async *stream() { throw new Error('Unexpected stream'); },
      async chatWithTools(_messages, options) {
        controller.abort();
        if (options.signal?.aborted) { throw new DOMException('Aborted', 'AbortError'); }
        throw new Error('Abort signal was not forwarded');
      },
    };
    const pipeline = new MiddlewarePipeline([], { featureFlags: DEFAULT_FEATURE_FLAGS });
    const context = new LoopContextImpl(run, [], llm, pipeline, new ToolExecutor(new ToolManager(), [], []), () => {}, async () => null);
    expect(await new LinearExecutionLoop().run(context)).toMatchObject({
      outcome: 'complete', result: { reasonCode: 'abort_signal' },
    });
  });

});

// case: S-365.7
it.each(['resume', 'eof', 'persistent', 'partial', 'cancel', 'deadline', 'permission'])(
  'bounds provider recovery before committing an assistant turn (%s)', async mode => {
    const controller = new AbortController();
    const run: RunContext = {
      task: 'Continue', tier: 'small', messages: [], tools: [],
      iteration: 2, maxIterations: 5, aborted: false, abortSignal: controller.signal,
      requestId: 'continued', meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
      deadlineMs: Date.now() + (mode === 'deadline' ? 10 : 8000),
    };
    const seen: string[] = [];
    const chunks: string[] = [];
    run.eventBus.on('llm:stream', event => {chunks.push(event.chunk);});
    const llm: ILLM = {
      async complete() {throw new Error('Unexpected completion');},
      async *stream() {throw new Error('Unexpected stream');},
      async chatWithTools(messages, options) {
        seen.push(JSON.stringify(messages));
        if (mode === 'cancel') {controller.abort();}
        if (mode === 'partial') {options.onTextDelta?.('sent');}
        if (mode === 'permission') {throw new Error('permission denied');}
        if (seen.length === 1 || mode === 'persistent') {
          throw new Error(mode === 'eof' ? 'VibeProxy stream ended before message_stop.' :
            'stream error: stream disconnected before completion: stream closed before response.completed');
        }
        options.onTextDelta?.('done');
        return {content: 'done', model: 'test', usage: {promptTokens: 7, completionTokens: 1}, toolCalls: []};
      },
    };
    const history: LLMMessage[] = [
      {role: 'assistant', content: '', toolCalls: [{id: 'edit', name: 'fs_write', input: {path: 'x'}}]},
      {role: 'tool', toolCallId: 'edit', content: 'saved'},
    ];
    const consumed: number[] = [];
    const ctx = new LoopContextImpl(run, history, llm, new MiddlewarePipeline([], {featureFlags: DEFAULT_FEATURE_FLAGS}),
      new ToolExecutor(new ToolManager(), [], []), n => consumed.push(n), async () => null);
    if (mode === 'resume' || mode === 'eof') {
      expect((await ctx.callLLM()).content).toBe('done');
      expect(seen).toEqual([seen[0], seen[0]]);
      expect(chunks).toEqual(['done']);
      expect(consumed).toEqual([8]);
      expect(history.map(m => m.content)).toEqual(['', 'saved', 'done']);
    } else {
      await expect(ctx.callLLM()).rejects.toThrow();
      expect(seen).toHaveLength(mode === 'persistent' ? 2 : 1);
      expect(history).toHaveLength(2);
      expect(chunks).toEqual(mode === 'partial' ? ['sent'] : []);
    }
  });

// case: S-472.7
it('keeps missing provider counters distinct from reported zeroes', () => {
  const events: import('../../src/contracts/index.js').AgentEvent[] = [];
  const observer = new ObservabilityMiddleware('agent', undefined, 'session', event => { events.push(event); });
  const run: RunContext = {
    task: 'Check', tier: 'medium', messages: [], tools: [],
    iteration: 1, maxIterations: 3, aborted: false, abortSignal: new AbortController().signal,
    requestId: 'total', meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
  };
  observer.onStart(run);
  for (const usage of [undefined, { promptTokens: 0, completionTokens: 0 }]) {
    const context: Parameters<typeof observer.afterLLMCall>[0] = { run, messages: [], tools: [] };
    observer.afterLLMCall(context, { content: 'ok', toolCalls: [], usage });
  }
  expect(events.flatMap(e => e.type === 'llm:end' ? [[e.data.promptTokens, e.data.completionTokens]] : []))
    .toEqual([[undefined, undefined], [0, 0]]);
});
