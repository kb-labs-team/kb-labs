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
  it('traces the filtered request rather than the discarded messages', async () => {
    const eventBus = createEventBus();
    const seen: unknown[] = [];
    eventBus.on('llm:debug', event => { seen.push(event.messages); });
    const run: RunContext = {
      task: 'Check', tier: 'medium', messages: [], tools: [],
      iteration: 1, maxIterations: 3, aborted: false, abortSignal: new AbortController().signal,
      requestId: 'filtered', meta: new ContextMetaImpl(), eventBus, debug: true,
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
        return { content: 'Done' };
      },
    };
    await pipeline.onStart(run);
    const context = new LoopContextImpl(run, [{ role: 'user', content: 'discarded' }], llm, pipeline, new ToolExecutor(), () => {}, async () => null);
    await context.callLLM();
    expect(seen).toEqual([[{ role: 'user', content: 'sent' }]]);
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
