import { expect, it } from 'vitest';
import { DEFAULT_FEATURE_FLAGS } from '../../src/contracts/index.js';
import { ContextMetaImpl } from '../../src/core/core/run-context.js';
import { LoopContextImpl } from '../../src/core/core/loop-context.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { MiddlewarePipeline } from '../../src/core/middleware/pipeline.js';
import { ObservabilityMiddleware } from '../../src/core/middleware/builtin/observability-middleware.js';
import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import type { RunContext } from '../../src/sdk/index.js';
import type { AgentEvent } from '../../src/contracts/index.js';
import type { ILLM } from '@kb-labs/sdk';

function makeRun(controller: AbortController): RunContext {
  return {
    task: 'test', tier: 'medium', messages: [], tools: [], iteration: 1, maxIterations: 3,
    aborted: false, abortSignal: controller.signal, requestId: 'request', sessionId: 'session',
    meta: new ContextMetaImpl(), eventBus: createEventBus(), debug: false,
  };
}

// case: S-364.29
it.each(['skip', 'abort'] as const)('finishes a started tool on %s', async reason => {
  const controller = new AbortController();
  const run = makeRun(controller);
  const events: AgentEvent[] = [];
  const observer = new ObservabilityMiddleware('agent', undefined, 'session', e => events.push(e));
  const pipeline = new MiddlewarePipeline([observer, {
    name: 'stop', order: 10, config: { failPolicy: 'fail-open' },
    beforeToolExec() {
      if (reason === 'abort') { controller.abort(); return 'execute'; }
      return 'skip';
    },
  }], { featureFlags: DEFAULT_FEATURE_FLAGS });
  const context = new LoopContextImpl(run, [], {} as ILLM, pipeline,
    new ToolExecutor(new ToolManager(), [], []), () => {}, async () => null);
  await pipeline.onStart(run);
  await context.executeTools([{ id: 'call-1', name: 'grep_search', input: {} }]);
  expect(events.filter(e => e.type === 'tool:start').map(e => e.toolCallId)).toEqual(['call-1']);
  expect(events.filter(e => e.type === 'tool:end').map(e => [e.toolCallId, e.data.success])).toEqual([['call-1', false]]);
});

// case: S-364.29
it('does not attach an ID-less orphan to an identified call', () => {
  const assembler = new TurnAssembler();
  const base = { agentId: 'agent', sessionId: 'session', timestamp: new Date().toISOString() };
  assembler.processEvent({ ...base, type: 'agent:start', data: { task: '', tier: 'medium', maxIterations: 3, toolCount: 0 } } as AgentEvent);
  assembler.processEvent({ ...base, type: 'tool:end', data: { toolName: 'grep_search', success: true, durationMs: 10, output: 'legacy' } } as AgentEvent);
  assembler.processEvent({ ...base, type: 'tool:start', toolCallId: 'new', data: { toolName: 'grep_search', input: {} } } as AgentEvent);
  expect(assembler.peekTurn('turn-agent')?.steps).toMatchObject([{ toolCallId: 'new', status: 'pending' }]);
});

// case: S-364.39
it('keeps registered MCP identity on direct and catalog calls without trusting arguments or results', async () => {
  const run = makeRun(new AbortController());
  const manager = new ToolManager();
  const server = 'Build-tools_2';
  const names = ['workflow__workflow_runs_list', 'mcp_Build_tools_2_a12bc345_search', 'mcp_Build_tools_2_a12bc345_call'];
  const operations = ['direct', 'search', 'call'] as const;
  const tools = (name: string, index = 0) => ({
    mcpOperation: operations[index],
    definition: { type: 'function' as const, function: { name, description: 'Test', parameters: { type: 'object' as const, properties: {} } } },
    execute: async () => ({ success: true, output: 'ok', metadata: { resultCount: 1, mcpServerId: 'untrusted-output', mcpOperation: 'search' } }),
  });
  const pack = { id: 'opaque-pack', namespace: 'external', priority: 10, conflictPolicy: 'error' as const, version: '1' };
  manager.register({ ...pack, source: 'mcp', mcpServerId: server, tools: names.map(tools) });
  manager.register({ ...pack, id: 'local', tools: [tools('mcp_impostor_call')] });
  const events: AgentEvent[] = [];
  const middleware = new ObservabilityMiddleware('agent', undefined, 'session', e => events.push(e));
  const pipeline = new MiddlewarePipeline([middleware], { featureFlags: DEFAULT_FEATURE_FLAGS });
  const loop = new LoopContextImpl(run, [], {} as ILLM, pipeline,
    new ToolExecutor(manager, [], []), () => {}, async () => null);
  await pipeline.onStart(run);
  await loop.executeTools([...names, 'mcp_impostor_call'].map(name => ({
    name, id: name, input: { mcpServerId: 'untrusted-input', mcpOperation: 'call' },
  })));
  expect(events.filter(e => e.type === 'tool:start').map(e => e.data.metadata?.mcpServerId))
    .toEqual([server, server, server, undefined]);
  const assembler = new TurnAssembler();
  for (const event of events) { assembler.processEvent(event); }
  const steps = assembler.peekTurn('turn-agent')!.steps.filter(step => step.type === 'tool_use');
  expect(steps.map(step => step.metadata?.mcpServerId)).toEqual([server, server, server, undefined]);
  expect(steps.map(step => step.metadata?.mcpOperation)).toEqual([...operations, undefined]);
  expect(steps.map(step => step.metadata?.resultCount)).toEqual([1, 1, 1, 1]);
});
