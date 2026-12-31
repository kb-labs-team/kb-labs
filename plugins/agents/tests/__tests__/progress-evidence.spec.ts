import { createGoVerificationGuidance } from '../../src/core/tools/go-verification-guidance.js';
import { FactSheetMiddleware } from '../../src/core/middleware/builtin/factsheet-middleware.js';
import { describe, expect, it, vi } from 'vitest';
import { makeLLMCtx, makeRunCtx } from '../../src/sdk/testing.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { ProgressMiddleware } from '../../src/core/middleware/builtin/progress-middleware.js';
import type { RunContext, ToolExecCtx, ToolOutput } from '../../src/sdk/index.js';

function enableGoGuidance(run: RunContext): void {
  run.meta.set('verification', 'guidance', createGoVerificationGuidance());
}

function toolContext(run: RunContext, toolName: string, input: Record<string, unknown>): ToolExecCtx {
  return { run, toolName, input, toolCallId: 'call', iteration: run.iteration, abortSignal: run.abortSignal, requestId: run.requestId };
}

function output(metadata: Record<string, unknown>): ToolOutput {
  return { toolCallId: 'call', success: true, output: 'evidence', metadata };
}

describe('progress evidence', () => {
  // case: S-370.19
  it('nudges on overlapping reads with concrete evidence and allows continued work', () => {
    const run = makeRunCtx({ eventBus: createEventBus() });
    const middleware = new ProgressMiddleware(2);
    for (const [from, to] of [[10, 30], [11, 29], [12, 28]]) {
      middleware.beforeIteration(run);
      middleware.afterToolExec(toolContext(run, 'fs_read', { path: 'a.ts', offset: from }), output({ filePath: 'a.ts', readFrom: from, readTo: to, contentHash: 'abc' }));
    }
    const patch = middleware.beforeLLMCall(makeLLMCtx(run));
    expect(patch?.messages?.at(-1)?.content).toContain('a.ts');
    expect(patch?.messages?.at(-1)?.content).toContain('12-28');
    expect(patch?.toolChoice).toBeUndefined();
    middleware.afterToolExec(toolContext(run, 'fs_read', { path: 'a.ts' }), output({ filePath: 'a.ts', readFrom: 29, readTo: 40, contentHash: 'abc' }));
    expect(middleware.iterationsSinceProgress).toBe(0);
  });

  // case: S-370.19
  it('tracks repeated searches and resets after an edit or changed evidence', () => {
    const run = makeRunCtx({ eventBus: createEventBus() });
    const middleware = new ProgressMiddleware(2, { onProgress: vi.fn() });
    for (let i = 0; i < 3; i++) {
      middleware.beforeIteration(run);
      middleware.afterToolExec(toolContext(run, 'grep_search', { pattern: 'timeout', directory: 'src' }), output({ totalMatches: 1 }));
    }
    expect(middleware.beforeLLMCall(makeLLMCtx(run))?.messages?.at(-1)?.content).toContain('timeout');
    middleware.afterToolExec(toolContext(run, 'fs_replace', { path: 'a.ts' }), output({ filePath: 'a.ts' }));
    expect(middleware.iterationsSinceProgress).toBe(0);
    middleware.beforeIteration(run);
    middleware.afterToolExec(toolContext(run, 'grep_search', { pattern: 'timeout', directory: 'src' }), output({ totalMatches: 2 }));
    expect(middleware.iterationsSinceProgress).toBe(0);
  });

  // case: S-370.19
  it('recognizes slightly shifted ranges and a changed file hash', () => {
    const run = makeRunCtx({ eventBus: createEventBus() });
    const middleware = new ProgressMiddleware(2);
    for (let from = 1; from <= 3; from++) {
      middleware.beforeIteration(run);
      middleware.afterToolExec(toolContext(run, 'fs_read', { path: 'a.ts', offset: from }),
        output({ filePath: 'a.ts', readFrom: from, readTo: from + 49, contentHash: 'old' }));
    }
    expect(middleware.beforeLLMCall(makeLLMCtx(run))?.messages?.at(-1)?.content).toContain('3-52');
    middleware.afterToolExec(toolContext(run, 'fs_read', { path: 'a.ts' }),
      output({ filePath: 'a.ts', readFrom: 3, readTo: 52, contentHash: 'new' }));
    expect(middleware.iterationsSinceProgress).toBe(0);
  });

  // case: S-370.19
  it('never forces a write or report on repeated read-only exploration', () => {
    const run = makeRunCtx({ eventBus: createEventBus() });
    const middleware = new ProgressMiddleware(1);
    for (let i = 0; i < 12; i++) {
      middleware.beforeIteration(run);
      middleware.afterToolExec(toolContext(run, 'fs_read', { path: 'a.ts' }), output({ filePath: 'a.ts', readFrom: 1, readTo: 5 }));
      const patch = middleware.beforeLLMCall(makeLLMCtx(run));
      expect(patch?.toolChoice).toBeUndefined();
    }
  });
});

// case: S-370.21
it('checks exploration even when every query is new, without forcing a write', () => {
  const run = makeRunCtx({ eventBus: createEventBus() });
  const mw = new ProgressMiddleware();
  const inspect = (n: number) => {
    for (let i = 0; i < n; i++) {
      mw.afterToolExec(toolContext(run, 'grep_search', { pattern: String(i) }), output({}));
    }
    return mw.beforeLLMCall(makeLLMCtx(run));
  };
  const patch = inspect(12);
  expect(patch?.messages?.at(-1)?.content).toContain('read-only');
  expect(patch?.toolChoice).toBeUndefined();
  expect(inspect(1)).toBeUndefined();
  mw.afterToolExec(toolContext(run, 'fs_replace', { path: 'a.ts' }), output({}));
  expect(inspect(11)).toBeUndefined();
  run.meta.set('mode', 'isPlanMode', true);
  expect(inspect(1)?.messages?.at(-1)?.content).toContain('PLAN CHECKPOINT');
});

// case: S-370.21
it('redacts search terms from progress reminders', () => {
  const run = makeRunCtx({ eventBus: createEventBus() });
  const mw = new ProgressMiddleware(1);
  const pattern = 'kbl_pat_' + 'a'.repeat(22);
  for (let i = 0; i < 2; i++) {
    mw.beforeIteration(run);
    mw.afterToolExec(toolContext(run, 'grep_search', {pattern}), output({}));
  }
  expect(mw.beforeLLMCall(makeLLMCtx(run))?.messages?.at(-1)?.content).toContain('[REDACTED:kbl-token]');
});

// case: S-370.22
it('preserves the final work allowance and enforces the hard limit', async () => {
  const { BudgetMiddleware } = await import('../../src/core/middleware/builtin/budget-middleware.js');
  const run = makeRunCtx({ eventBus: createEventBus() });
  let used = 820;
  const mw = new BudgetMiddleware({
    active: true, maxTokens: 1000, softLimitRatio: 0.8, hardLimitRatio: 1,
    hardStop: true, forceSynthesisOnHardLimit: false,
  }, () => used);
  expect(mw.beforeIteration(run)).toBe('continue');
  const patch = mw.beforeLLMCall(makeLLMCtx(run));
  expect(patch?.messages?.at(-1)?.content).toContain('180 tokens remaining');
  expect(patch?.messages?.at(-1)?.content).toContain('status="incomplete"');
  expect(mw.beforeLLMCall(makeLLMCtx(run))).toBeUndefined();
  used = 1000;
  expect(mw.beforeIteration(run)).toBe('stop');
});

// case: S-370.24
it('uses run accounting and actual tool counts for iteration and stop events', async () => {
  const { ObservabilityMiddleware } = await import('../../src/core/middleware/builtin/observability-middleware.js');
  const run = makeRunCtx({ eventBus: createEventBus() });
  const emit = vi.fn();
  let total = 280;
  const mw = new ObservabilityMiddleware('id', undefined, 'session', emit, () => total);
  mw.beforeIteration(run);
  for (const name of ['fs_read', 'fs_replace']) {
    mw.beforeToolExec(toolContext(run, name, {path: 'x'}));
  }
  mw.afterIteration(run);
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({hadToolCalls: true, toolCallCount: 2, cumulativeTokens: 280}),
  }));
  mw.beforeIteration(run);
  mw.afterIteration(run);
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({hadToolCalls: false, toolCallCount: 0}),
  }));
  total += 57;
  mw.onStop(run, 'report_incomplete');
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({
    data: expect.objectContaining({success: false, tokensUsed: 337}),
  }));
});

// case: S-491.22
it('guides a pending verification after edits without forcing writes', () => {
  const run = makeRunCtx({ eventBus: createEventBus(), iteration: 4 });
  enableGoGuidance(run);
  const mw = new ProgressMiddleware();
  const edit = (path: string) => mw.afterToolExec(toolContext(run, 'fs_replace', {path}), output({filePath: path}));
  const inspect = () => {
    for (let n = 0; n < 3; n++) {
      mw.afterToolExec(toolContext(run, 'fs_list', { path: String(n) }), output({}));
    }
    return mw.beforeLLMCall(makeLLMCtx(run));
  };
  edit('sample.go');
  expect(inspect()).toBeUndefined();
  run.tools = [{name: 'verify_go', description: 'verify', inputSchema: {type: 'object', properties: {}}}];
  run.meta.set('verification', 'status', 'pending');
  edit('sample.go');
  const first = inspect();
  expect(first?.messages?.at(-1)?.content).toContain('regression');
  expect(first?.messages?.at(-1)?.role).toBe('user');
  expect(first?.toolChoice).toBeUndefined();
  edit('sample_test.go');
  expect(inspect()?.messages?.at(-1)?.content).toContain('verify_go');
  mw.afterToolExec(toolContext(run, 'verify_go', {}), output({}));
  run.meta.set('verification', 'status', 'passed');
  expect(inspect()).toBeUndefined();
});

// case: S-370.46
it('keeps an exploration reminder in the unchanged prefix only', async () => {
  const {FactSheetMiddleware} = await import('../../src/core/middleware/builtin/factsheet-middleware.js');
  const run = makeRunCtx({iteration: 2, maxIterations: 20, eventBus: createEventBus()});
  const sheet = new FactSheetMiddleware({summarizationInterval: 0});
  const mw = new ProgressMiddleware();
  const messages = [{role: 'assistant' as const, content: 'first'}];
  const request = () => {
    const current = sheet.beforeLLMCall(makeLLMCtx(run, {messages}))!.messages!;
    return mw.beforeLLMCall(makeLLMCtx(run, {messages: current}))?.messages ?? current;
  };
  for (let n = 0; n < 12; n++) {
    mw.afterToolExec(toolContext(run, 'fs_list', { path: String(n) }), output({}));
  }
  const first = request();
  expect(first.at(-1)?.content).toContain('read-only');
  for (const step of ['next', 'more']) {
    run.iteration++;
    messages.push({role: 'assistant', content: step});
    const next = request();
    expect(next.slice(0, first.length)).toEqual(first);
    expect(next.filter(m => m.content.includes('read-only'))).toHaveLength(1);
  }
  messages[0]!.content = 'changed';
  expect(request().some(m => m.content.includes('read-only'))).toBe(false);
  expect(messages).toHaveLength(3);
});

// case: S-370.49
it('detects alternating covered and new reads without forcing a tool or carrying warnings past edits', () => {
  const run = makeRunCtx({iteration: 3, maxIterations: 20, eventBus: createEventBus()});
  const mw = new ProgressMiddleware();
  const read = (from: number, hash = 'same') => mw.afterToolExec(
    toolContext(run, 'fs_read', {path: 'x.go', offset: from}),
    output({filePath: 'x.go', readFrom: from, readTo: from + 9, contentHash: hash}));
  const request = () => mw.beforeLLMCall(makeLLMCtx(run));
  read(1);
  for (const n of [11,21,31]) {read(1);read(n);}
  const patch = request();
  expect(patch?.messages?.at(-1)?.content).toContain('3 of 6');
  expect(patch?.messages?.at(-1)?.content).toContain('read-only');
  expect(patch?.toolChoice).toBeUndefined();
  expect(request()).toBeUndefined();
  for (const n of [41,51,61]) {read(1);read(n);}
  mw.afterToolExec(toolContext(run, 'fs_replace', {path: 'x.go'}), output({}));
  expect(request()).toBeUndefined();
  for (const n of [1,2,3,4,5,6]) {read(n, String(n));}
  expect(request()).toBeUndefined();
  run.meta.set('mode', 'isPlanMode', true);
  for (let i = 0; i < 6; i++) {read(1, '6');}
  expect(request()?.messages?.at(-1)?.content ?? '').not.toContain('of 6');
});

// case: S-491.38
it('uses repeated green verification to stop redundant inspections only after production edits', () => {
  const run = makeRunCtx({iteration: 5, maxIterations: 60, eventBus: createEventBus()});
  enableGoGuidance(run);
  const mw = new ProgressMiddleware();
  run.tools = [{name: 'verify_go', description: 'verify', inputSchema: {type: 'object', properties: {}}}];
  const act = (tool: string, success = true) => mw.afterToolExec(toolContext(run, tool, {}), {...output({}), success});
  const pass = () => {
    act('verify_go');
    run.meta.set('verification', 'status', 'passed');
    return mw.beforeLLMCall(makeLLMCtx(run));
  };
  pass();
  expect(pass()).toBeUndefined();
  act('fs_replace');
  run.meta.set('verification', 'otherEdit', true);
  expect(pass()).toBeUndefined();
  act('fs_read');
  const advice = pass();
  expect(advice?.messages?.at(-1)?.content).toContain('already passed twice');
  expect(advice?.toolChoice).toBeUndefined();
  expect(mw.beforeLLMCall(makeLLMCtx(run))).toBeUndefined();
  act('verify_go', false);
  expect(pass()).toBeUndefined();
  act('fs_write');
  expect(pass()).toBeUndefined();
});

// case: S-491.47
it.each(['active', 'no-write', 'edited', 'plan'])('recognizes the first focused test opportunity in %s mode', mode => {
  const run = makeRunCtx({eventBus: createEventBus(), iteration: 6});
  enableGoGuidance(run);
  run.tools = (mode === 'no-write' ? ['verify_go'] : ['verify_go', 'fs_write']).map(name => ({
    name, description: name, inputSchema: {type: 'object', properties: {}},
  }));
  run.meta.set('verification', 'changedOnly', true);
  run.meta.set('mode', 'isPlanMode', mode === 'plan');
  const mw = new ProgressMiddleware();
  if (mode === 'edited') {
    mw.afterToolExec(toolContext(run, 'fs_write', {path: 'added_test.go'}), output({filePath: 'added_test.go'}));
  }
  for (const file of ['code.go', 'example_test.go', 'more.go', 'other.go']) {
    mw.afterToolExec(toolContext(run, 'fs_read', {path: file}), output({filePath: file, readFrom: 1, readTo: 30}));
  }
  const patch = mw.beforeLLMCall(makeLLMCtx(run));
  if (mode === 'active') {
    expect(patch?.messages?.at(-1)?.content).toContain('new sibling');
    expect(patch?.messages?.at(-1)?.content).toContain('verify_go');
    expect(patch?.toolChoice).toBeUndefined();
    expect(mw.beforeLLMCall(makeLLMCtx(run))).toBeUndefined();
  } else {
    expect(patch?.messages?.at(-1)?.content ?? '').not.toContain('new sibling');
  }
});

// case: S-370.87
it.each(['active', 'no-tool', 'planning', 'fresh', 'edited'])('offers a local checklist only for a prolonged repeated investigation (%s)', mode => {
  const run = makeRunCtx({iteration: 9, maxIterations: 60, eventBus: createEventBus()});
  enableGoGuidance(run);
  run.tools = ['fs_read', 'fs_write', 'verify_go', ...(mode === 'no-tool' ? [] : ['update_plan'])].map(name =>
    ({name, description: name, inputSchema: {type: 'object', properties: {}}}));
  run.meta.set('verification', 'changedOnly', true);
  run.meta.set('mode', 'isPlanMode', mode === 'planning');
  const mw = new ProgressMiddleware();
  for (let i = 0; i < 18; i++) {
    const file = 'area-' + (mode === 'fresh' ? i : i % 4) + '.go';
    mw.afterToolExec(toolContext(run, 'fs_read', {path: file}), output({filePath: file, readFrom: 1, readTo: 18}));
    if (i === 12 && mode === 'edited') {
      mw.afterToolExec(toolContext(run, 'fs_replace', {path: file}), output({filePath: file}));
    }
  }
  const offer = () => mw.beforeLLMCall(makeLLMCtx(run))?.messages?.at(-1)?.content ?? '';
  expect(offer().includes('update_plan')).toBe(mode === 'active');
  expect(offer()).not.toContain('update_plan');
});

// case: S-370.87
it('keeps only a valid advisory checklist after a recap without granting verification', async () => {
  const {runPlanTool} = await import('../../src/core/tools/run-plan.js');
  const {FactSheetMiddleware} = await import('../../src/core/middleware/builtin/factsheet-middleware.js');
  const run = makeRunCtx({iteration: 10, eventBus: createEventBus()});
  run.meta.set('verification', 'status', 'failed');
  const sheet = new FactSheetMiddleware({summarizationInterval: 0});
  const apply = async (plan: unknown) => {
    const result = await runPlanTool.execute({plan});
    sheet.afterToolExec(toolContext(run, 'update_plan', {plan}), {...result, output: result.output ?? '', toolCallId: 'call'});
    return result.success;
  };
  const status = () => sheet.beforeLLMCall(makeLLMCtx(run, {messages: []}))!.messages!.at(-1)!.content;
  const item = {step: 'Correct the adapter', status: 'in_progress'};
  expect(await apply([item, {step: 'Check the caller', status: 'pending'}])).toBe(true);
  expect(status()).toContain('Check the caller');
  expect(await apply([item, item])).toBe(false);
  expect(await apply([{...item, step: 'x'.repeat(301)}])).toBe(false);
  expect(await apply([{...item, status: 'verified'}])).toBe(false);
  expect(status()).toContain('Correct the adapter');
  expect(await apply([{step: 'Retest changes', status: 'completed'}])).toBe(true);
  expect(status()).toContain('Retest changes');
  expect(status()).not.toContain('Correct the adapter');
  expect(run.meta.get('verification', 'status')).toBe('failed');
});

// case: S-370.90
it('retires a shared stuck warning only after new evidence reaches the model', () => {
  const run = makeRunCtx({iteration: 2, eventBus: createEventBus()});
  const tracker = new ProgressMiddleware(2);
  const sheet = new FactSheetMiddleware({summarizationInterval: 0});
  const messages = [{role: 'user' as const, content: run.task}];
  const status = () => sheet.beforeLLMCall(makeLLMCtx(run, {messages}))!.messages!.at(-1)!.content;
  const read = (from: number) => tracker.afterToolExec(toolContext(run, 'fs_read', {path: 'x'}),
    output({filePath: 'x', readFrom: from, readTo: from + 10, contentHash: 'same'}));
  read(1);
  tracker.beforeIteration(run);
  read(1);
  tracker.beforeIteration(run);
  expect(status()).toContain('STUCK');
  tracker.afterToolExec(toolContext(run, 'fs_replace', {path: 'x'}), {...output({}), success: false});
  expect(status()).toContain('STUCK');
  read(21);
  expect(run.meta.get('progress', 'iterationsSinceProgress')).toBe(0);
  expect(status()).toContain('Progress: active');
  tracker.beforeIteration(run);
  messages[0] = {role: 'user', content: 'recap'};
  expect(status()).not.toContain('STUCK');
});

// case: S-370.93
it('reconciles an open checklist with observed checks without marking steps complete', () => {
  const run = makeRunCtx({iteration: 8, eventBus: createEventBus()});
  enableGoGuidance(run);
  run.tools = ['verify_go', 'update_plan'].map(name =>
    ({name, description: name, inputSchema: {type: 'object', properties: {}}}));
  const sheet = new FactSheetMiddleware({summarizationInterval: 0});
  run.meta.set('verification', 'changedOnly', true);
  const checklist = '- [in_progress] Inspect\n- [pending] Fix both callers';
  const plan = (runChecklist: string) => sheet.afterToolExec(toolContext(run, 'update_plan', {}), output({runChecklist}));
  plan(checklist);
  const status = (continued = false) => sheet.beforeLLMCall(makeLLMCtx(run, {messages: continued
    ? [{role: 'assistant', content: 'next'}] : []}))!.messages!.at(-1)!.content;
  sheet.afterToolExec(toolContext(run, 'fs_replace', {path: 'caller.go'}), output({}));
  expect(status()).not.toContain('Compare the checked scope');
  sheet.afterToolExec(toolContext(run, 'verify_go', {}), output({selectedTests: 1, passedTests: 1}));
  run.meta.set('verification', 'status', 'passed');
  expect(status()).toContain('Compare the checked scope');
  expect(status(true)).not.toContain('Compare the checked scope');
  expect(status()).toContain('Compare the checked scope');
  expect(run.meta.get('loop', 'runChecklist')).toBe(checklist);
  plan('- [in_progress] Check second caller');
  expect(status()).not.toContain('Compare the checked scope');
});

// case: S-491.62
it.each(['repair', 'denied', 'plan', 'excluded', 'write-failed'])('offers a check directly after a repair (%s)', mode => {
  const run = makeRunCtx({iteration: 5, maxIterations: 20, eventBus: createEventBus()});
  enableGoGuidance(run);
  run.tools = (mode === 'excluded' ? [] : ['verify_go']).map(name =>
    ({name, description: name, inputSchema: {type: 'object', properties: {}}}));
  run.meta.set('verification', 'changedOnly', true);
  run.meta.set('mode', 'isPlanMode', mode === 'plan');
  const tracker = new ProgressMiddleware();
  const next = () => tracker.beforeLLMCall(makeLLMCtx(run));
  tracker.afterToolExec(toolContext(run, 'verify_go', {}), {...output(mode === 'denied' ? {} : {failedNames: ['TestCaller']}), success: false});
  run.meta.set('verification', 'status', 'failed');
  next();
  const edit = () => tracker.afterToolExec(toolContext(run, 'fs_replace', {path: 'caller.go'}),
    {...output({filePath: 'caller.go'}), success: mode !== 'write-failed'});
  edit();
  run.meta.set('verification', 'status', 'pending');
  const patch = next();
  expect(patch?.toolChoice).toBeUndefined();
  expect(patch?.messages?.at(-1)?.content.includes('verify_go') ?? false).toBe(mode === 'repair');
  expect(run.meta.get('verification', 'status')).toBe('pending');
  edit();
  expect(next()).toBeUndefined();
});

// case: S-370.94
it.each(['retained', 'edit', 'hash'])('offers bounded previously seen declarations on repeat reads (%s)', mode => {
  const run = makeRunCtx({iteration: 5, maxIterations: 60, task: 'Check the route selection', eventBus: createEventBus()});
  const tracker = new ProgressMiddleware();
  const read = (hash: string, from: number, names: string[]) => {
    const to = from + names.length - 1;
    const body = names.map((name, i) => (from + i) + '→func ' + name + '() { /* body-hidden */ }').join('\n');
    tracker.afterToolExec(toolContext(run, 'fs_read', {path: 'app.go'}),
      {...output({filePath: 'app.go', readFrom: from, readTo: to, contentHash: hash}),
        output: 'File: app.go\nLines: ' + from + '-' + to + ' of 200\nRange complete.\n' + body});
  };
  read('old', 10, ['selectRoute', ...Array.from({length: 12}, (_, i) => 'extra' + i)]);
  if (mode === 'edit') {tracker.afterToolExec(toolContext(run, 'fs_replace', {path: 'app.go'}), output({filePath: 'app.go'}));}
  for (let i = 0; i < 6; i++) {read(mode === 'hash' ? 'new' : 'old', 60, ['main']);}
  const text = tracker.beforeLLMCall(makeLLMCtx(run))?.messages?.at(-1)?.content ?? '';
  expect(text).toContain('app.go');
  expect(text.includes('selectRoute:10')).toBe(mode === 'retained');
  expect(text).not.toContain('body-hidden');
  expect(text).toContain('read-only');
  expect(text.length).toBeLessThan(800);
});

// case: S-473.5
it('does not infer Go verification from tool names or file extensions', () => {
  const run = makeRunCtx({iteration: 5, maxIterations: 20, eventBus: createEventBus()});
  run.tools = ['verify_go', 'fs_write'].map(name =>
    ({name, description: name, inputSchema: {type: 'object', properties: {}}}));
  const progress = new ProgressMiddleware();
  const sheet = new FactSheetMiddleware({summarizationInterval: 0});
  run.meta.set('verification', 'changedOnly', true);
  progress.afterToolExec(toolContext(run, 'fs_write', {path: 'value_test.go'}), output({filePath: 'value_test.go'}));
  sheet.afterToolExec(toolContext(run, 'fs_write', {path: 'value_test.go'}), output({filePath: 'value_test.go'}));
  for (let n = 0; n < 4; n++) {
    progress.afterToolExec(toolContext(run, 'fs_list', {path: String(n)}), output({}));
  }
  expect(progress.beforeLLMCall(makeLLMCtx(run))?.messages?.at(-1)?.content ?? '').not.toContain('verify_go');
  expect(run.meta.get('verification', 'testEdited')).toBeUndefined();
});
