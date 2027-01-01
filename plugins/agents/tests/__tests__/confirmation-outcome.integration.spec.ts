import { expect, it } from 'vitest';
import type { AgentEvent } from '../../src/contracts/index.js';
import { ToolExecutor } from '../../src/core/core/tool-executor.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { LinearExecutionLoop } from '../../src/core/execution/linear-execution-loop.js';
import { ObservabilityMiddleware } from '../../src/core/middleware/builtin/observability-middleware.js';
import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import { authorizeTool } from '../../src/core/tools/tool-authority.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';
import { makeLLMResponse, makeLoopCtx, makeRunCtx } from '../../src/sdk/testing.js';

// case: S-369.18, S-473.33
it.each(['text', 'report', 'complete', 'discovery', 'unrelated', 'unrelated-complete', 'fabricated', 'blocker', 'retry', 'alternative'])(
  'propagates the outcome after unavailable confirmation and %s', async mode => {
    const tool = 'kb-labs__logs_summary';
    const names = [tool, 'fs_read', 'tool_search', 'report'];
    const recovered = mode === 'retry';
    const answer = recovered ? 'Logs read.' : 'Log read did not succeed: confirmation unavailable.';
    let requested = false;
    const manager = new ToolManager({
      authorize: async ({ shortName }, input) => {
        const approved = requested;
        if (shortName === tool) { requested = true; }
        return authorizeTool({ name: shortName, readOnly: shortName !== tool, input }, 'ask',
          approved ? { confirm: async () => true } : {});
      },
    });
    const executed: string[] = [];
    manager.register({
      id: 'test', namespace: 'test', version: '1.0.0', priority: 1, conflictPolicy: 'error',
      tools: names.map(name => ({
        definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
        async execute() { executed.push(name); return { success: true, output: name }; },
      })),
    });
    const executor = new ToolExecutor(manager, [], []);
    const run = makeRunCtx({ eventBus: createEventBus() });
    run.tools = names.map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
    const call = (id: string, name: string, input = {}) => makeLLMResponse({ toolCalls: [{ id, name, input }] });
    const ctx = makeLoopCtx({ run, llmResponses: [
      call('first', tool),
      ...(mode === 'discovery' ? [call('search', 'tool_search')] : []),
      ...(recovered || mode === 'alternative' || mode.startsWith('unrelated') || mode === 'fabricated' || mode === 'blocker'
        ? [call('fallback', mode === 'retry' ? tool : 'fs_read')] : []),
      ['report', 'complete', 'alternative', 'blocker', 'unrelated-complete', 'fabricated'].includes(mode)
        ? call('final', 'report', { answer, ...(mode === 'report' ? {} : { status: 'complete' }),
          ...(mode === 'alternative' ? { alternativeTool: 'fs_read' } : {}),
          ...(mode === 'fabricated' ? { alternativeTool: 'fs_list' } : {}),
          ...(mode === 'blocker' ? { blocker: 'No permission' } : {}) })
        : makeLLMResponse({ content: answer, toolCalls: [] }),
    ] });
    ctx.executeTools = calls => executor.execute(calls, run);
    const events: AgentEvent[] = [];
    const observer = new ObservabilityMiddleware('agent', undefined, 'session', event => events.push(event));
    observer.onStart(run);
    const result = await new LinearExecutionLoop().run(ctx);
    if (result.outcome !== 'complete') { throw new Error('Expected completed loop'); }
    expect(executed.filter(name => name === tool)).toHaveLength(mode === 'retry' ? 1 : 0);
    const visible = mode === 'blocker' ? answer + '\n\nNo permission' : answer;
    expect(result.result).toMatchObject({ success: recovered, answer: visible });
    run.meta.set('agent', 'finalAnswer', result.result.answer);
    observer.onStop(run, result.result.reasonCode);
    expect(events.at(-1)).toMatchObject({ type: 'agent:end', data: {
      success: recovered, summary: visible, stopReason: recovered ? (mode === 'retry' ? 'no_tool_calls' : 'report_complete') : 'report_incomplete',
    } });
    const assembler = new TurnAssembler();
    const turns = events.map(event => assembler.processEvent(event));
    expect(turns.at(-1)).toMatchObject({
      status: recovered ? 'completed' : 'failed',
      steps: [
        expect.objectContaining(
          recovered ? { type: 'text', content: visible } : { type: 'error', message: visible },
        ),
      ],
    });
  });

// case: S-369.18
it('does not turn a missing exact MCP lookup into a successful report', async () => {
  const run = makeRunCtx({ eventBus: createEventBus() });
  const ctx = makeLoopCtx({ run, llmResponses: [
    makeLLMResponse({ toolCalls: [{ id: 'lookup', name: 'tool_search', input: { query: 'kb-labs__logs_summary' } }] }),
    makeLLMResponse({ toolCalls: [{ id: 'end', name: 'report', input: { answer: 'Not available' } }] }),
  ] });
  ctx.executeTools = async calls => calls.map(call => ({
    toolCallId: call.id, toolName: call.name, success: true, output: '{}', metadata: { missingMcpTool: true },
  }));
  expect(await new LinearExecutionLoop().run(ctx)).toMatchObject({
    outcome: 'complete', result: { success: false, reasonCode: 'report_incomplete' },
  });
});

// case: S-369.18
it('keeps a failed approved MCP request incomplete even with a completion claim', async () => {
  const name = 'kb-labs__logs_summary';
  const manager = new ToolManager();
  manager.register({
    id: 'mcp:kb-labs', namespace: 'mcp.kb-labs', version: '1', priority: 1, conflictPolicy: 'error',
    source: 'mcp', mcpServerId: 'kb-labs', tools: [{
      mcpOperation: 'direct',
      definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties: {} } } },
      execute: async () => ({ success: false, error: 'Reader unavailable' }),
    }],
  });
  const executor = new ToolExecutor(manager, [], []);
  const run = makeRunCtx({ eventBus: createEventBus() });
  const ctx = makeLoopCtx({ run, llmResponses: [
    makeLLMResponse({ toolCalls: [{ id: 'read', name, input: {} }] }),
    makeLLMResponse({ content: 'Done', toolCalls: [] }),
  ] });
  ctx.executeTools = calls => executor.execute(calls, run);
  expect(await new LinearExecutionLoop().run(ctx)).toMatchObject({
    outcome: 'complete', result: { success: false, reasonCode: 'report_incomplete' },
  });
});

// case: S-369.18, S-473.24
it.each(['unrelated', 'server', 'operation', 'arguments', 'unregistered', 'equivalent'])(
  'checks the actual denied operation against a reported %s alternative', async kind => {
    const local = kind === 'unrelated';
    const original = local ? 'fs_write' : 'query';
    const alternative = local ? 'fs_read' : 'gateway';
    const args = {path: 'a', content: 'new'};
    const call = (id: string, name: string, input: Record<string, unknown>) =>
      makeLLMResponse({ toolCalls: [{id, name, input}] });
    const ctx = makeLoopCtx({llmResponses: [
      call('deny', original, args),
      call('allow', alternative, local ? {path: 'b'} : {
        name: kind === 'operation' ? 'other' : original,
        arguments: {content: 'new', path: kind === 'arguments' ? 'b' : 'a'},
      }),
      call('final', 'report', {status: 'complete', answer: 'Done.', alternativeTool: alternative}),
    ]});
    ctx.executeTools = async calls => calls.map(({id}) => ({
      toolCallId: id, output: '', success: id !== 'deny',
      metadata: id === 'deny' ? {policyDenied: true} : {},
    }));
    const manager = new ToolManager();
    const register = (id: string, names: string[]) => manager.register({
      id, namespace: id, version: '1', priority: 1, conflictPolicy: 'error',
      ...(!local && kind !== 'unregistered' ? {source: 'mcp' as const, mcpServerId: id} : {}),
      tools: names.map(name => ({
        mcpOperation: name === alternative ? 'call' : 'direct',
        definition: { type: 'function', function: { name, description: name, parameters: {type: 'object', properties: {}} } },
        execute: async () => ({success: true, output: ''}),
      })),
    });
    register('first', kind === 'server' ? [original] : [original, alternative]);
    if (kind === 'server') { register('second', [alternative]); }
    const result = await new LinearExecutionLoop({
      resolve: name => manager.getTool(name),
      operationIdentity: (name, input) => manager.operationIdentity(name, input),
    }).run(ctx);
    expect(result).toMatchObject({outcome: 'complete', result: {success: kind === 'equivalent'}});
  });
