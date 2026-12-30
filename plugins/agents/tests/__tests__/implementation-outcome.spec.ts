import {goVerificationRole} from '../../src/core/tools/go-verification.js';
import { createEventBus } from "../../src/core/execution/event-bus-impl.js";
import { describe, expect, it } from 'vitest';
import { LinearExecutionLoop } from '../../src/core/execution/linear-execution-loop.js';
import { makeRunCtx, makeLoopCtx, makeLLMResponse } from '../../src/sdk/testing.js';
import { RunToolLoading } from '../../src/core/core/run-tool-loading.js';
import { ToolManager } from '../../src/core/tools/tool-manager.js';

describe('implementation runs', () => {
  // case: S-474.7
  it('advertises edit tools in execute mode while respecting selection and policy', async () => {
    const make = (execute: boolean, readOnly = false) => {
      const manager = new ToolManager({ authorize: async () => ({ allowed: false, reason: 'denied' }) });
      manager.register({ id: 'local', namespace: 'local', version: '1.0.0', priority: 1, conflictPolicy: 'error',
        tools: ['fs_read', 'fs_replace', 'fs_write'].map(name => ({
          definition: {type: 'function', function: {name, description: name, parameters: {type: 'object', properties: {}}}},
          readOnly: name === 'fs_read', execute: async () => ({ success: true }),
        })),
      });
      if (readOnly) { manager.applyAllowlist(['fs_read']); }
      return { manager, names: new RunToolLoading(manager, [], execute).getTools().map(t => t.name) };
    };
    const active = make(true);
    expect(active.names).toEqual(expect.arrayContaining(['fs_replace', 'fs_write']));
    expect((await active.manager.execute('fs_write', {})).success).toBe(false);
    expect(make(false).names).toEqual(['fs_read', 'tool_search']);
    expect(make(true, true).names).toEqual(['fs_read', 'tool_search']);
  });

  // case: S-474.8
  it.each(['incomplete', 'complete', undefined])('preserves the declared report outcome %s', async status => {
    const ctx = makeLoopCtx({llmResponses: [makeLLMResponse({ toolCalls: [
      {id: 'result', name: 'report', input: {answer: 'details', ...(status ? {status} : {})}},
    ]})], toolOutputs: [{toolCallId: 'result', success: true, output: ''}]});
    expect(await new LinearExecutionLoop().run(ctx)).toMatchObject({
      outcome: 'complete', result: {answer: 'details', success: status !== 'incomplete'},
    });
  });
});

// case: S-474.9
// case: S-474.37
it('distinguishes implementation, verification and incomplete work in the core prompt', async () => {
  const { SystemPromptBuilder } = await import('../../src/core/prompt/system-prompt-builder.js');
  const prompt = await new SystemPromptBuilder().build({
    workingDir: process.cwd(), responseMode: 'auto', isSubAgent: false,
  });
  expect(prompt).toContain('read-only requests');
  expect(prompt).toContain('focused regression');
  expect(prompt).toContain('specific assertion');
  expect(prompt).toContain('intended reason');
  expect(prompt).toContain('passing controls');
  expect(prompt).toContain('status="incomplete"');
});

// case: S-474.11
it.each([
  {used: 100, blocker: '', turns: 3},
  {used: 600, blocker: '', turns: 2},
  {used: 100, blocker: 'User approval required', turns: 2},
])('allows a single early incomplete recovery at $used with blocker "$blocker"', async ({used, blocker, turns}) => {
  const report = makeLLMResponse({ toolCalls: [
    {id: 'result', name: 'report', input: {answer: 'partial', status: 'incomplete', blocker}},
  ]});
  const ctx = makeLoopCtx({llmResponses: [
    makeLLMResponse({toolCalls: [{id: 'read', name: 'fs_read', input: {path: 'code.ts'}}]}),
    report, report,
  ], toolOutputs: [
    {toolCallId: 'read', success: true, output: 'code'},
    {toolCallId: 'result', success: true, output: ''},
  ]});
  ctx.run.tools = [{name: 'fs_replace', description: 'replace', inputSchema: {type: 'object', properties: {}}}];
  ctx.run.meta.set('budget', 'tokensUsed', used);
  ctx.run.meta.set('budget', 'maxTokens', 1000);
  const end = await new LinearExecutionLoop().run(ctx);
  expect(end).toMatchObject({result: {success: false, answer: blocker ? 'partial\n\n' + blocker : 'partial'}});
  expect(ctx.callLLM).toHaveBeenCalledTimes(turns);
});

// case: S-474.12
it.each(['legacy', 'text', 'verified'])('keeps an unresolved status across %s follow-up', async mode => {
  const report = (status?: string) => makeLLMResponse({ toolCalls: [
    {id: 'final', name: 'report', input: {answer: 'answer', status}},
  ]});
  const read = makeLLMResponse({toolCalls: [{id: 'read', name: 'fs_read', input: {path: 'code.ts'}}]});
  const ctx = makeLoopCtx({llmResponses: [
    read, report('incomplete'), ...(mode === 'verified' ? [read, report('complete')]
      : [mode === 'legacy' ? report() : makeLLMResponse({content: 'answer', toolCalls: []})]),
  ], toolOutputs: [
    {toolCallId: 'read', success: true, output: 'code'},
    {toolCallId: 'final', success: true, output: ''},
  ]});
  ctx.run.tools = [{name: 'fs_replace', description: 'replace', inputSchema: {type: 'object', properties: {}}}];
  ctx.run.meta.set('budget', 'tokensUsed', 100);
  ctx.run.meta.set('budget', 'maxTokens', 1000);
  expect(await new LinearExecutionLoop().run(ctx)).toMatchObject({
    result: {success: mode === 'verified', answer: 'answer'},
  });
});

// case: S-474.13
it('keeps actionable work distinct from a terminal blocker', async () => {
  const { SystemPromptBuilder } = await import('../../src/core/prompt/system-prompt-builder.js');
  const prompt = await new SystemPromptBuilder().build({
    workingDir: process.cwd(), responseMode: 'auto', isSubAgent: false,
  });
  expect(prompt).not.toContain('or report partial results');
  expect(prompt).toContain('Remaining steps are not blockers');
  expect(prompt).toContain('finish other permitted edits');
});

function loopWithSelectedCheck() {
  return new LinearExecutionLoop({
    name: 'verify_go', requiredInitially: true,
    resolve: name => ({
      readOnly: name === 'fs_read',
      verification: name === 'verify_go' ? goVerificationRole : undefined,
    }),
  });
}

// case: S-473.5
it('does not require a tool just because it is available', async () => {
  const ctx = makeLoopCtx({llmResponses: [makeLLMResponse({content: 'answer', toolCalls: []})]});
  ctx.run.tools = [{name: 'verify_go', description: 'verify', inputSchema: {type: 'object', properties: {}}}];
  expect(await new LinearExecutionLoop().run(ctx)).toMatchObject({result: {success: true}});
  expect(ctx.executeTools).not.toHaveBeenCalled();
});

// case: S-474.15
it.each(['missing', 'failed', 'stale', 'repaired', 'text'])('requires current verification for %s', async mode => {
  const turn = (name: string) => makeLLMResponse({ toolCalls: [
    {id: name, name, input: name === 'report' ? {status: 'complete', answer: 'done'} : {}},
  ]});
  const end = mode === 'text' ? makeLLMResponse({content: 'done', toolCalls: []}) : turn('report');
  const ctx = makeLoopCtx({llmResponses: [
    ...(['missing', 'text'].includes(mode) ? [] : [turn('verify_go')]),
    ...(['stale', 'repaired'].includes(mode) ? [turn('fs_write')] : []),
    end, ...(mode === 'repaired' ? [turn('verify_go')] : []), end,
  ], toolOutputs: ['report', 'fs_write', 'verify_go'].map(toolCallId => ({
    toolCallId, metadata: {passedTests: 1}, success: toolCallId !== 'verify_go' || mode !== 'failed', output: '',
  }))});
  ctx.run.tools = ['report', 'verify_go'].map(name => ({name, description: name, inputSchema: {type: 'object', properties: {}}}));
  const result = await loopWithSelectedCheck().run(ctx);
  expect(result).toMatchObject({result: {success: mode === 'repaired'}});
  if (mode === 'repaired') { expect(ctx.callLLM).toHaveBeenCalledTimes(5); }
});

// case: S-474.23
// case: S-474.44
it.each([
  {used: 600, blocker: '', turns: 3},
  {used: 800, blocker: '', turns: 2},
  {used: 600, blocker: 'User approval required', turns: 2},
])('recovers once before the required check at $used with blocker "$blocker"', async ({used, blocker, turns}) => {
  const report = makeLLMResponse({toolCalls: [
    {id: 'result', name: 'report', input: {answer: 'partial', status: 'incomplete', blocker}},
  ]});
  const ctx = makeLoopCtx({llmResponses: [
    makeLLMResponse({toolCalls: [{id: 'read', name: 'fs_read', input: {path: 'code.go'}}]}),
    report, report,
  ], toolOutputs: [
    {toolCallId: 'read', success: true, output: 'code'},
    {toolCallId: 'result', success: true, output: ''},
  ]});
  ctx.run.tools = ['fs_replace', 'verify_go'].map(name => ({
    name, description: name, inputSchema: {type: 'object', properties: {}},
  }));
  ctx.run.meta.set('budget', 'tokensUsed', used);
  ctx.run.meta.set('budget', 'maxTokens', 1000);
  ctx.run.meta.set('budget', 'softLimit', 800);
  expect(await loopWithSelectedCheck().run(ctx)).toMatchObject({result: {success: false}});
  expect(ctx.callLLM).toHaveBeenCalledTimes(turns);
  const reminder = expect.objectContaining({role: 'user', content: expect.stringContaining('fs_replace, verify_go')});
  if (turns === 3) {
    expect(ctx.appendMessage).toHaveBeenCalledWith(reminder);
    expect(ctx.appendMessage).not.toHaveBeenCalledWith(expect.objectContaining({content: expect.stringContaining('fs_write')}));
  } else {
    expect(ctx.appendMessage).not.toHaveBeenCalledWith(reminder);
  }
});

// case: S-370.38
it.each(['distinct', 'repeat', 'failed'])('uses observed read positions in loop detection for %s pages', async mode => {
  const calls = Array.from({length: 6}, (_, i) => ({
    id: 'read-' + i, name: 'fs_read', input: {path: 'code.go', offset: 1 + 50 * i},
  }));
  const ctx = makeLoopCtx({
    run: makeRunCtx({eventBus: createEventBus()}),
    llmResponses: [...calls.map(call => makeLLMResponse({toolCalls: [call]})), makeLLMResponse({content: 'done'})],
    toolOutputs: calls.map((call, index) => ({
      toolCallId: call.id, success: mode !== 'failed', output: 'page',
      metadata: {readFrom: 1 + 50 * (mode === 'repeat' ? index % 3 : index)},
    })),
  });
  const result = await new LinearExecutionLoop().run(ctx);
  expect(result).toMatchObject({result: {reasonCode: mode === 'distinct' ? 'no_tool_calls' : 'loop_detected'}});
});

// case: S-370.76
it.each(['expanded', 'capped', 'failed'])('uses material coverage for %s reads at one offset', async mode => {
  const { ProgressMiddleware } = await import('../../src/core/middleware/builtin/progress-middleware.js');
  const { makeToolExecCtx } = await import('../../src/sdk/testing.js');
  const tracker = new ProgressMiddleware();
  const calls = Array.from({length: 6}, (_, i) => ({
    id: 'read-' + i, name: 'fs_read', input: {path: 'code.go', offset: 1, limit: 10 * (2 ** i)},
  }));
  const ctx = makeLoopCtx({
    run: makeRunCtx({eventBus: createEventBus()}),
    llmResponses: [...calls.map(call => makeLLMResponse({toolCalls: [call]})), makeLLMResponse({content: 'done'})],
  });
  ctx.executeTools = async inputs => inputs.map(call => {
    const input = calls[ctx.run.iteration - 1]!.input;
    const result = {toolCallId: call.id, success: mode !== 'failed', output: 'page',
      metadata: {filePath: input.path, readFrom: 1, readTo: mode === 'capped' ? 10 : input.limit, contentHash: 'same'}};
    tracker.afterToolExec(makeToolExecCtx(ctx.run, {toolName: 'fs_read', input, iteration: ctx.run.iteration}), result);
    return result;
  });
  const result = await new LinearExecutionLoop().run(ctx);
  expect(result).toMatchObject({result: {reasonCode: mode === 'expanded' ? 'no_tool_calls' : 'repeated_without_progress'}});
});

// case: S-474.51
it.each([
  {listed: true, blocker: '', used: 100, turns: 3},
  {listed: false, blocker: '', used: 100, turns: 2},
  {listed: true, blocker: 'Need approval', used: 100, turns: 2},
  {listed: true, blocker: '', used: 800, turns: 2},
])('handles an early progress report after listing ($listed, $blocker, $used)', async ({listed, blocker, used, turns}) => {
  const report = makeLLMResponse({toolCalls: [
    {id: 'result', name: 'report', input: {answer: 'I will inspect the source.', status: 'incomplete', blocker}},
  ]});
  const ctx = makeLoopCtx({llmResponses: [
    makeLLMResponse({toolCalls: [{id: 'list', name: 'fs_list', input: {path: '.'}}]}),
    report, report,
  ], toolOutputs: [
    {toolCallId: 'list', success: listed, output: listed ? 'main.go' : 'missing'},
    {toolCallId: 'result', success: true, output: ''},
  ]});
  ctx.run.tools = ['fs_list', 'fs_read', 'fs_write', 'verify_go'].map(name => ({
    name, description: name, inputSchema: {type: 'object', properties: {}},
  }));
  ctx.run.meta.set('budget', 'tokensUsed', used);
  ctx.run.meta.set('budget', 'maxTokens', 1000);
  ctx.run.meta.set('budget', 'softLimit', 800);
  expect(await new LinearExecutionLoop().run(ctx)).toMatchObject({result: {success: false}});
  expect(ctx.callLLM).toHaveBeenCalledTimes(turns);
});

// case: S-474.52
it('distinguishes actionable failures from stop conditions in both completion instructions', async () => {
  const {SystemPromptBuilder} = await import('../../src/core/prompt/system-prompt-builder.js');
  const {createReportTool} = await import('../../src/tools/tools/interaction/reporting.js');
  const prompt = await new SystemPromptBuilder().build({
    workingDir: process.cwd(), responseMode: 'auto', isSubAgent: false,
  });
  const report = createReportTool({workingDir: process.cwd()});
  const schema = JSON.stringify(report.definition.function.parameters);
  for (const text of [prompt, schema]) {
    expect(text).toContain('repairable failure');
    expect(text).toContain('blocked');
    expect(text).toContain('limit is imminent');
  }
});

// case: S-474.53
it('keeps the explicit report requirement visible after successful verification and compaction', async () => {
  const {FactSheetMiddleware} = await import('../../src/core/middleware/builtin/factsheet-middleware.js');
  const {makeLLMCtx} = await import('../../src/sdk/testing.js');
  const call = (name: string, input: Record<string, unknown> = {}) =>
    makeLLMResponse({toolCalls: [{id: name, name, input}]});
  const names = ['fs_read', 'fs_write', 'verify_go', 'report'];
  const ctx = makeLoopCtx({llmResponses: [
    call('fs_read'), call('report', {status: 'incomplete', answer: 'pending'}),
    call('fs_write'), call('verify_go'), call('report', {answer: 'checked'}),
  ], toolOutputs: names.map(toolCallId => ({toolCallId, success: true, output: 'ok', metadata: {passedTests: 1}}))});
  const {createGoVerificationGuidance} = await import('../../src/core/tools/go-verification-guidance.js');
  ctx.run.meta.set('verification', 'guidance', createGoVerificationGuidance());
  ctx.run.tools = names.map(name => ({name, description: name, inputSchema: {type: 'object', properties: {}}}));
  ctx.run.meta.set('budget', 'tokensUsed', 100);
  ctx.run.meta.set('budget', 'maxTokens', 1000);
  const mw = new FactSheetMiddleware({summarizationInterval: 0});
  const status = () => mw.beforeLLMCall(makeLLMCtx(ctx.run, {messages: []}))?.messages?.at(-1)?.content ?? '';
  expect(status()).not.toContain('status="complete"');
  expect(await loopWithSelectedCheck().run(ctx)).toMatchObject({result: {success: false}});
  expect(status()).toContain('verify_go passed');
  expect(status()).toContain('status="complete"');
});

// case: S-473.9
it.each(['verify_go', 'fs_read'])('a dispatched MCP failure invalidates a pass before %s', async alternative => {
  const call = (name: string, input = {}) => makeLLMResponse({ toolCalls: [{id: name, name, input}] });
  const report = call('report', {status: 'complete', answer: 'done', alternativeTool: alternative});
  const ctx = makeLoopCtx({llmResponses: [call('verify_go'), call('external_change'), call(alternative), report, report],
    toolOutputs: [
      {toolCallId: 'verify_go', success: true, output: '', metadata: {passedTests: 1}},
      {toolCallId: 'external_change', success: false, output: '', metadata: {mcpFailed: true}},
      {toolCallId: 'fs_read', success: true, output: ''},
      {toolCallId: 'report', success: true, output: ''},
    ]});
  expect(await loopWithSelectedCheck().run(ctx)).toMatchObject({result: {success: false}});
  if (alternative === 'fs_read') { expect(ctx.run.meta.get('verification', 'status')).toBe('pending'); }
});

// case: S-473.12
it.each([false, true])('bounds identical report rejections without evidence (failed read: %s)', async retry => {
  const report = makeLLMResponse({toolCalls:[{id:'r',name:'report',input:{answer:'unsupported draft'}}]});
  const read = makeLLMResponse({toolCalls:[{id:'f',name:'fs_read',input:{path:'missing'}}]});
  const ctx = makeLoopCtx({llmResponses:[report,...(retry ? [read] : []),report,report,report],
    toolOutputs:[{toolCallId:'r',success:false,output:'Read the required source.',metadata:{code:'INSUFFICIENT_EVIDENCE'}},
      {toolCallId:'f',success:false,output:'Not found'}]});
  const result = await new LinearExecutionLoop().run(ctx);
  expect(result).toMatchObject({result:{success:false,reasonCode:'report_incomplete',answer:expect.stringMatching(/evidence/i)}});
  expect(ctx.callLLM).toHaveBeenCalledTimes(retry ? 3 : 2);
});

// case: S-473.19
it('keeps final answer requirements consistent across the report and text paths', async () => {
  const {SystemPromptBuilder} = await import('../../src/core/prompt/system-prompt-builder.js');
  const {createReportTool} = await import('../../src/tools/tools/interaction/reporting.js');
  const prompt = await new SystemPromptBuilder().build({
    workingDir: process.cwd(), responseMode: 'auto', isSubAgent: false,
  });
  const report = createReportTool({workingDir: process.cwd()});
  for (const instructions of [prompt, JSON.stringify(report.definition.function.parameters)]) {
    expect(instructions).toContain('requested format');
  }
  expect(prompt).toContain('against the original sources');
});

// case: S-471.7
it.each([false, true])('gives one pre-completion reminder for unresolved work (resolved: %s)', async resolved => {
  const report = makeLLMResponse({ toolCalls: [{ id: 'r', name: 'report', input: { answer: 'done' } }] });
  const ctx = makeLoopCtx({ llmResponses: [report, report, report],
    toolOutputs: [{ toolCallId: 'r', success: true, output: '' }] });
  let checks = 0;
  const loop = new LinearExecutionLoop({
    resolve: () => undefined,
    pendingFailure: () => ++checks === 1 || !resolved ? 'Unresolved shell_exec' : undefined,
  });
  const result = await loop.run(ctx);
  expect(ctx.callLLM).toHaveBeenCalledTimes(2);
  expect(result).toMatchObject({result: {success: resolved}});
  if (!resolved) { expect(result).toMatchObject({result: {reasonCode: 'report_incomplete'}}); }
});
