import type { LLMMessage } from '@kb-labs/sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { FactSheetMiddleware } from '../../src/core/middleware/builtin/factsheet-middleware.js';
import { makeRunCtx } from '../../src/sdk/testing.js';

const complete = vi.hoisted(() => vi.fn<(prompt: string) => Promise<{ content: string }>>());
vi.mock('@kb-labs/sdk', async importOriginal => ({
  ...await importOriginal<typeof import('@kb-labs/sdk')>(),
  useLLM: () => ({ complete }),
}));

beforeEach(() => complete.mockReset().mockResolvedValue({ content: '[]' }));

async function setup(messages: LLMMessage[]) {
  const run = makeRunCtx({ iteration: 1, messages, eventBus: createEventBus() });
  const memory = new FactSheetMiddleware({ summarizationInterval: 1 });
  await memory.onStart(run);
  return { run, memory };
}

// case: S-370.77
it('sends only new and corrected observations from adjacent windows after success', async () => {
  const analysis = 'Diagnostics ' + 'x'.repeat(1000);
  const messages: LLMMessage[] = [
    { role: 'tool', content: 'stable inspection', toolCallId: 'stable' },
    { role: 'tool', content: 'old routing result', toolCallId: 'check' },
    { role: 'assistant', content: analysis + ' old conclusion' },
  ];
  const { run, memory } = await setup(messages);
  await memory.afterIteration(run);

  messages[1]!.content = 'corrected routing result';
  messages[2]!.content = analysis + ' corrected conclusion';
  messages.push({ role: 'tool', content: 'new observation', toolCallId: 'new' });
  run.iteration = 2;
  await memory.afterIteration(run);

  run.iteration = 3;
  await memory.afterIteration(run);
  await memory.onStop(run, 'done');

  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[0]![0]).toContain('stable inspection');
  const next = complete.mock.calls[1]![0];
  expect(next).toContain('corrected routing result');
  expect(next).toContain('corrected conclusion');
  expect(next).toContain('new observation');
  expect(next).not.toContain('stable inspection');
  expect(next).not.toContain('old routing result');
});

// case: S-370.77
it.each(['unavailable', 'malformed'])('retries still-visible evidence after an extraction returns %s', async failure => {
  if (failure === 'unavailable') {
    complete.mockRejectedValueOnce(new Error('unavailable'));
  } else {
    complete.mockResolvedValueOnce({ content: '[invalid response' });
  }
  const messages: LLMMessage[] = [{ role: 'tool', content: 'pending observation', toolCallId: 'pending' }];
  const { run, memory } = await setup(messages);
  await memory.afterIteration(run);
  run.iteration = 2;
  await memory.afterIteration(run);
  await memory.onStop(run, 'done');

  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[1]![0]).toContain('pending observation');
});

// case: S-370.77
it('pins the iteration and observation window while a prior extraction is outstanding', async () => {
  let resolveFirst!: (result: { content: string }) => void;
  complete.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }));
  const messages: LLMMessage[] = [{ role: 'tool', content: 'first observation', toolCallId: 'first' }];
  const { run, memory } = await setup(messages);
  const emit = vi.spyOn(run.eventBus, 'emit');
  await memory.afterIteration(run);

  messages.push({ role: 'tool', content: 'second observation', toolCallId: 'second' });
  run.iteration = 2;
  const second = memory.afterIteration(run);
  messages.push({ role: 'tool', content: 'future observation', toolCallId: 'future' });
  run.iteration = 3;
  resolveFirst({ content: '[{"category":"finding","fact":"first observation","confidence":0.9,"source":"test"}]' });
  await second;
  await memory.onStop(run, 'done');

  expect(emit).toHaveBeenCalledWith('middleware:event', expect.objectContaining({
    data: expect.objectContaining({ iteration: 1, factsAdded: 1 }),
  }));
  expect(run.meta.get('factsheet', 'lastSummarization')).toMatchObject({ iteration: 2 });
  const next = complete.mock.calls[1]![0];
  expect(next).toContain('iterations 1 to 2');
  expect(next).toContain('second observation');
  expect(next).not.toContain('future observation');
});

// case: S-370.99
it('keeps filtered tool discovery out of durable capability observations', async () => {
  const messages: LLMMessage[] = [
    {role: 'assistant', content: '', toolCalls: [{id: 'catalog', name: 'tool_search', input: {query: 'shell'}}]},
    {role: 'tool', content: 'filtered shell catalog', toolCallId: 'catalog'},
  ];
  const {run, memory} = await setup(messages);
  run.tools = [{name: 'verify_go', description: 'verify', inputSchema: {type: 'object', properties: {}}}];
  await memory.afterIteration(run);
  messages.push(
    {role: 'assistant', content: '', toolCalls: [
      {id: 'second', name: 'tool_search', input: {query: 'shell'}},
      {id: 'read', name: 'fs_read', input: {path: 'value.go'}},
    ]},
    {role: 'tool', content: 'filtered shell catalog', toolCallId: 'second'},
    {role: 'tool', content: 'current file evidence', toolCallId: 'read'},
  );
  run.iteration++;
  await memory.afterIteration(run);
  messages.push(
    {role: 'assistant', content: '', toolCalls: [{id: 'bad', name: 'tool_search', input: {}}]},
    {role: 'tool', content: 'catalog unavailable', toolCallId: 'bad', metadata: {isError: true}},
  );
  run.iteration++;
  await memory.afterIteration(run);
  await memory.onStop(run, 'done');
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[0]![0]).toContain('current file evidence');
  expect(complete.mock.calls[0]![0]).toContain('verify_go');
  expect(complete.mock.calls[1]![0]).toContain('catalog unavailable');
  expect(JSON.stringify(complete.mock.calls)).not.toContain('filtered shell catalog');
  expect(messages[1]?.content).toBe('filtered shell catalog');
});
