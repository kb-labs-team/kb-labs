import { describe, expect, it, vi } from 'vitest';
import type { LLMMessage } from '@kb-labs/sdk';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { makeLLMCtx, makeRunCtx } from '../../src/sdk/testing.js';
import { ContextFilterMiddleware } from '../../src/core/middleware/builtin/context-filter-middleware.js';

const complete = vi.hoisted(() => vi.fn<(prompt: string) => Promise<{content: string}>>());
vi.mock('@kb-labs/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useLLM: () => ({ complete }),
}));

function history(): LLMMessage[] {
  return Array.from({ length: 20 }, (_, i): LLMMessage[] => [
    { role: 'user', content: 'question-' + i },
    { role: 'assistant', content: 'head-' + i + '-' + 'x'.repeat(2100) + '-tail-' + i },
  ]).flat();
}

describe('sliding recap', () => {
  // case: S-370.14
  it('keeps questions with answers and samples both ends of each dropped answer', async () => {
    complete.mockResolvedValue({content: 'summary'});
    const filter = new ContextFilterMiddleware({enableCompaction: true});
    const messages = history();
    const result = await filter.beforeLLMCall(makeLLMCtx(makeRunCtx({eventBus: createEventBus()}), {messages}));
    expect(result?.messages).toContainEqual({role: 'user', content: 'question-10'});
    const prompt = complete.mock.lastCall![0];
    for (let i = 0; i < 10; i++) {
      expect(prompt).toContain('head-' + i + '-');
      expect(prompt).toContain('-tail-' + i);
    }
    await filter.beforeLLMCall(makeLLMCtx(makeRunCtx({eventBus: createEventBus()}), {messages}));
    expect(complete).toHaveBeenCalledTimes(1);
    messages[1] = {role: 'assistant', content: 'revision'};
    await filter.beforeLLMCall(makeLLMCtx(makeRunCtx({eventBus: createEventBus()}), {messages}));
    expect(complete).toHaveBeenCalledTimes(2);
  });
  // case: S-370.14
  it('retains the input on provider failure', async () => {
    complete.mockRejectedValueOnce(new Error('unavailable'));
    const filter = new ContextFilterMiddleware({enableCompaction: true});
    const messages = history();
    const result = await filter.beforeLLMCall(makeLLMCtx(makeRunCtx({eventBus: createEventBus()}), {messages}));
    expect((result?.messages ?? messages).length).toBe(messages.length);
  });
});

// case: S-370.16
it('charges recap usage once on a cache hit and counts fact extraction', async () => {
  const { FactSheetMiddleware } = await import('../../src/core/middleware/builtin/factsheet-middleware.js');
  const onTokensConsumed = vi.fn();
  const response = { content: 'recap', usage: { promptTokens: 56, completionTokens: 12 } };
  complete.mockResolvedValueOnce(response).mockResolvedValueOnce({...response, content: '[]'});
  const filter = new ContextFilterMiddleware({enableCompaction: true, onTokensConsumed});
  const run = makeRunCtx({iteration: 5, messages: history(), eventBus: createEventBus()});
  const ctx = makeLLMCtx(run, {messages: [...run.messages]});
  await filter.beforeLLMCall(ctx);
  await filter.beforeLLMCall(ctx);
  const facts = new FactSheetMiddleware({onTokensConsumed});
  await facts.onStart(run);
  await facts.afterIteration(run);
  await facts.onStop(run, 'done');
  expect(onTokensConsumed.mock.calls).toEqual([[68], [68]]);
});

// case: S-370.17
it('retains the active request past the tool round window', async () => {
  const filter = new ContextFilterMiddleware({slidingWindowSize: 1});
  const run = makeRunCtx({task: 'live task', eventBus: createEventBus()});
  const messages: LLMMessage[] = [
    {role: 'user', content: 'other task'}, {role: 'assistant', content: 'old'},
    {role: 'user', content: run.task}, {role: 'assistant', content: 'step 1'},
    {role: 'assistant', content: 'step 2'},
  ];
  const patch = await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
  expect(patch?.messages?.filter(m => m.role === 'user' && m.content === run.task)).toHaveLength(1);
});

// case: S-370.18
it('reuses an unchanged recap while retaining up to four additional small rounds', async () => {
  complete.mockReset().mockResolvedValue({content: 'saved'});
  const filter = new ContextFilterMiddleware({enableCompaction: true});
  const run = makeRunCtx({eventBus: createEventBus()});
  const messages: LLMMessage[] = [{role: 'user', content: run.task}];
  for (let i = 1; i <= 15; i++) {
    messages.push({role: 'assistant', content: 'round-' + i});
    const result = await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
    if (i <= 10) { continue; }
    expect(result?.messages?.some(m => m.content.includes('saved'))).toBe(true);
    expect(result?.messages?.filter(m => m.role === 'assistant')).toEqual(messages.slice(2));
  }
  expect(complete).toHaveBeenCalledTimes(1);
  messages.push({role: 'assistant', content: 'round-16'});
  await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
  expect(complete).toHaveBeenCalledTimes(2);
  messages[7] = {role: 'assistant', content: 'y'.repeat(8000)};
  messages.push({role: 'assistant', content: 'round-17'});
  await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
  expect(complete).toHaveBeenCalledTimes(3);
});

// case: S-370.20
it('keeps bounded tool bodies and a stable prefix between recap boundaries', async () => {
  complete.mockReset().mockResolvedValue({content: 'saved'});
  const run = makeRunCtx({eventBus: createEventBus()});
  const filter = new ContextFilterMiddleware({enableCompaction: true});
  const project = async (count: number, size: number) => {
    const messages: LLMMessage[] = [{role: 'user', content: run.task}];
    for (let i = 1; i <= count; i++) {
      messages.push({role: 'assistant', content: 'read ' + i},
        {role: 'tool', toolCallId: String(i), content: 'File\nbody-' + i + '\n' + 'x'.repeat(size)});
    }
    const patch = await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
    return patch?.messages ?? messages;
  };
  const small = await project(11, 150);
  expect(small.some(m => m.content.includes('body-2\n'))).toBe(true);
  expect((await project(12, 150)).slice(0, small.length)).toEqual(small);
  const large = (await project(11, 7990)).filter(m => m.role === 'tool');
  expect(large.slice(-3).every(m => m.content.includes('body-'))).toBe(true);
  expect(large.slice(0, -3).filter(m => m.content.includes('body-')).length).toBeLessThanOrEqual(3);
  expect(large.at(-4)?.content).toContain('body-8');
});

// case: S-370.23
it('incrementally carries a verified recap forward and invalidates a revised prefix', async () => {
  complete.mockReset().mockResolvedValueOnce({content: 'saved owner Alice'}).mockResolvedValue({content: 'owner Bob'});
  const run = makeRunCtx({eventBus: createEventBus()});
  const filter = new ContextFilterMiddleware({enableCompaction: true});
  const messages: LLMMessage[] = Array.from({length: 16}, (_, i) => ({
    role: 'assistant', content: i === 0 ? 'raw first' : 'step ' + i,
  }));
  messages[3] = { role: 'assistant', content: 'Correction: owner Bob', toolCalls: [
    {id: 't', name: 'fs_read', input: {path: 'file.txt'}},
  ]};
  await filter.beforeLLMCall(makeLLMCtx(run, {messages: messages.slice(0, 11)}));
  const result = await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
  const prompt = complete.mock.lastCall![0];
  expect(prompt).toContain('saved owner Alice');
  expect(prompt).toContain('Correction: owner Bob');
  expect(prompt).toContain('fs_read');
  expect(prompt).not.toContain('raw first');
  expect(result?.messages?.[0]?.content).toContain('6 earlier iteration');
  messages[0] = {role: 'assistant', content: 'revised first'};
  await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
  expect(complete.mock.lastCall![0]).toContain('revised first');
  expect(complete.mock.lastCall![0]).not.toContain('saved owner Alice');
});

// case: S-370.25
it('keeps a cacheable prefix even when old tool results exceed the shared allowance', async () => {
  complete.mockReset().mockResolvedValue({content: 'saved'});
  const run = makeRunCtx({eventBus: createEventBus()});
  const filter = new ContextFilterMiddleware({enableCompaction: true});
  const messages: LLMMessage[] = [{role: 'user', content: run.task}];
  for (let i = 1; i <= 12; i++) {
    messages.push({role: 'assistant', content: 'round-' + i},
      {role: 'tool', toolCallId: String(i), content: 'file\n' + String(i).padStart(2, '0') + 'x'.repeat(7993)});
    if (i < 11) { continue; }
    const result = await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
    const tools = result?.messages?.filter(m => m.role === 'tool') ?? [];
    expect(tools.slice(0, 2).map(m => m.content.length)).toEqual([8000, 8000]);
    expect(tools.at(-4)?.content.length).toBe(8000);
    expect(tools.filter(m => m.content.length === 8000)).toHaveLength(6);
  }
  expect(complete).toHaveBeenCalledTimes(1);
});

// case: S-370.26
it('distinguishes compacted results from failed tools', async () => {
  complete.mockReset().mockResolvedValue({content: 'saved'});
  const run = makeRunCtx({eventBus: createEventBus()});
  const filter = new ContextFilterMiddleware({enableCompaction: true});
  const messages: LLMMessage[] = [{role: 'user', content: run.task}];
  for (let i = 1; i <= 11; i++) {
    messages.push({role: 'assistant', content: 'round-' + i},
      {role: 'tool', toolCallId: String(i), content: (i === 6 ? 'Denied' : 'File: a') + '\n' + 'x'.repeat(7990),
        metadata: {isError: i === 6}});
  }
  const result = await filter.beforeLLMCall(makeLLMCtx(run, {messages}));
  const failed = result?.messages?.find(m => m.toolCallId === '6');
  expect(failed?.metadata?.isError).toBe(true);
  expect(failed?.content).toContain('Denied');
  expect(failed?.content).toContain('failed');
  expect(result?.messages?.find(m => m.toolCallId === '5')?.content).toContain('re-read');
});

// case: S-370.55
// case: S-370.112
// case: S-370.86
it('distinguishes partial user corrections from erroneous assistant readbacks during rollup', async () => {
  const {summarizeContext} = await import('../../src/core/planning/context-summary.js');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'summary-scope-'));
  const reply = {content: 'corrected', usage: {promptTokens: 25, completionTokens: 4}};
  complete.mockReset().mockResolvedValue(reply);
  try {
    await summarizeContext(root, 'sample', [], 'Continue', 'run', 'User chose unit 08.');
    const prompt = complete.mock.lastCall![0];
    expect(prompt).toContain('User chose unit 08.');
    expect(prompt).toContain('only the fields explicitly changed');
    expect(prompt).toContain('Assistant readbacks');
    expect(prompt).toContain('negated');
    expect(prompt).toContain('field names, order and delimiters');
    expect(prompt).toContain('allowed values');
    expect(prompt).toContain('verbatim');
    expect(prompt).toContain('grant permission');
    expect(prompt).toContain('chronological');
    expect(prompt).toContain('Leave interpretation');
    expect(prompt).toContain('later read of the same source');
    expect(prompt).toContain('file observation into a user instruction');
  } finally {await rm(root, {recursive: true, force: true});}
});

// case: S-370.66
it('does not present accepted duplicate reports as external actions in summary requests', async () => {
  const {summarizeContext} = await import('../../src/core/planning/context-summary.js');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'summary-channel-'));
  const response = {content: 'summary', usage: {promptTokens: 25, completionTokens: 4}};
  complete.mockReset().mockResolvedValue(response);
  try {
    await summarizeContext(root, 'sample', [{
      id: 'a', sequence: 2, startedAt: '', completedAt: '', status: 'completed', type: 'assistant',
      metadata: {agentId: 'agent'}, steps: [
        {type: 'text', id: '1', timestamp: '', role: 'assistant', content: 'ACK'},
        {type: 'tool_use', id: '2', timestamp: '', toolName: 'report', status: 'done', success: true, input: {answer: 'ACK'}},
      ],
    }], 'Continue');
    const prompt = complete.mock.lastCall![0];
    expect(prompt).toContain('do not require file edits');
    const transcript = prompt.split('Transcript:\n').at(-1)!;
    expect(transcript).not.toContain('"toolName":"report"');
    expect(transcript.match(/ACK/g)).toHaveLength(1);
  } finally {await rm(root, {recursive: true, force: true});}
});
