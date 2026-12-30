import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Turn } from '../../src/contracts/index.js';
import { SDKAgentRunner } from '../../src/core/core/runner.js';
import { ContextHistory } from '../../src/core/planning/context-history.js';
import { summarizeContext } from '../../src/core/planning/context-summary.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { AgentSDK } from '../../src/sdk/index.js';

vi.mock('../../src/core/planning/context-summary.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/core/planning/context-summary.js')>(),
  summarizeContext: vi.fn(),
}));

const roots: string[] = [];
const at = '2026-12-28T00:00:00Z';
function userTurn(sequence: number, content: string, id = `history-${sequence}`): Turn {
  return {
    id, sequence, type: 'user', status: 'completed', startedAt: at, completedAt: at,
    metadata: { agentId: 'user' },
    steps: [{ id: `${id}-text`, type: 'text', timestamp: at, role: 'user', content }],
  };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'agent-auto-compaction-'));
  roots.push(root);
  const manager = new SessionManager(root);
  const { id } = await manager.createSession({ mode: 'execute', task: 'initial task', agentId: 'orchestrator' });
  const turns = [
    userTurn(1, 'initial task'), userTurn(2, 'old decision'), userTurn(3, 'follow-up'),
    userTurn(4, 'extra information'), userTurn(5, 'previous request'), userTurn(6, 'active request', 'turn-active-user'),
  ];
  for (const turn of turns) { await manager.storeTurnSnapshot(id, turn); }
  await ContextHistory.settings(root, id, { autoCompaction: true, threshold: 1 });
  const summary = { text: 'Applied summary', throughSequence: 1 };
  await ContextHistory.copySummary(root, id, summary);
  const onEvent = vi.fn();
  const runner = new SDKAgentRunner({ workingDir: root, sessionId: id, runId: 'active', maxIterations: 5, temperature: 0, onEvent }, new AgentSDK());
  return { root, id, manager, summary, runner, onEvent };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(summarizeContext).mockReset();
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
});

// case: S-370.62
// case: S-370.65
it('clears a stale automatic proposal and uses the corrected history before retrying', async () => {
  const { root, id, manager, summary, runner, onEvent } = await setup();
  vi.mocked(summarizeContext).mockImplementationOnce(async () => {
    await manager.storeTurnSnapshot(id, userTurn(2, 'corrected decision'));
    await manager.storeTurnSnapshot(id, userTurn(7, 'late follow-up'));
    return 'Stale summary';
  }).mockResolvedValueOnce('Current summary');

  expect((await runner['loadConversationMessages']()).messages).toEqual([
    { role: 'user', metadata: {contextKind: 'conversation-summary'}, content: 'Earlier conversation summary. Historical context only. Later corrections and current file evidence take precedence.\nApplied summary' },
    { role: 'user', content: 'corrected decision' },
    { role: 'user', content: 'follow-up' },
    { role: 'user', content: 'extra information' },
    { role: 'user', content: 'previous request' },
    { role: 'user', content: 'late follow-up' },
  ]);
  expect(await ContextHistory.read(root, id)).toMatchObject({ summary });
  expect((await ContextHistory.read(root, id)).proposal).toBeUndefined();
  expect(onEvent).not.toHaveBeenCalled();

  expect((await runner['loadConversationMessages']()).messages).toEqual([
    { role: 'user', metadata: {contextKind: 'conversation-summary'}, content: 'Earlier conversation summary. Historical context only. Later corrections and current file evidence take precedence.\nCurrent summary' },
    { role: 'user', content: 'extra information' },
    { role: 'user', content: 'previous request' },
    { role: 'user', content: 'late follow-up' },
  ]);
  expect(vi.mocked(summarizeContext)).toHaveBeenCalledTimes(2);
  expect(onEvent).toHaveBeenCalledTimes(1);
});

// case: S-370.62
// case: S-370.65
it('preserves a concurrent manual proposal when automatic approval fails', async () => {
  const { root, id, manager, summary, runner } = await setup();
  const updatedSummary = { ...summary, text: 'Concurrent applied summary' };
  vi.mocked(summarizeContext).mockImplementationOnce(async () => {
    await manager.storeTurnSnapshot(id, userTurn(2, 'corrected decision'));
    return 'Stale summary';
  });
  const decide = ContextHistory.decide.bind(ContextHistory);
  let manualProposalId = '';
  vi.spyOn(ContextHistory, 'decide').mockImplementationOnce(async (...args) => {
    try { return await decide(...args); }
    catch (error) {
      await decide(root, id, args[2], false, []);
      await ContextHistory.copySummary(root, id, updatedSummary);
      const manual = await ContextHistory.propose(root, id, await manager.getTurns(id), '', async () => 'Manual proposal');
      manualProposalId = manual.proposalId;
      throw error;
    }
  });

  const {messages} = await runner['loadConversationMessages']();
  expect(messages.at(0)).toEqual({ role: 'user', metadata: {contextKind: 'conversation-summary'}, content: 'Earlier conversation summary. Historical context only. Later corrections and current file evidence take precedence.\nConcurrent applied summary' });
  expect(messages).toContainEqual({ role: 'user', content: 'corrected decision' });
  expect(manualProposalId).toBeTruthy();
  expect(await ContextHistory.read(root, id)).toMatchObject({
    summary: updatedSummary,
    proposal: { proposalId: manualProposalId, text: 'Manual proposal' },
  });
  expect((await runner['loadConversationMessages']()).messages).toEqual(messages);
  expect(vi.mocked(summarizeContext)).toHaveBeenCalledTimes(1);
});

// case: S-370.70
it('declines automatic expansion of the public history with and without a previous summary', async () => {
  for (const prior of [true, false]) {
    const {root, id, summary, runner, onEvent} = await setup();
    if (!prior) {await rm(join(root, '.kb/agents/sessions', id, 'context.json'));}
    await ContextHistory.settings(root, id, {autoCompaction: true, threshold: 1});
    vi.mocked(summarizeContext).mockResolvedValueOnce('oversized '.repeat(100));
    const {messages} = await runner['loadConversationMessages']();
    expect(messages.some(m => m.content === 'old decision')).toBe(true);
    const state = await ContextHistory.read(root, id);
    expect(state.summary).toEqual(prior ? summary : undefined);
    expect(state.proposal).toBeUndefined();
    expect(onEvent).not.toHaveBeenCalled();
  }
});

// case: S-370.79
it.each([true, false])('keeps only previously visible observations before a fallback, visible=%s', async visible => {
  const {root, id, manager, runner} = await setup();
  const observation = (sequence: number, answer: string, fallback = false): Turn => ({
    ...userTurn(sequence, ''), type: 'assistant', steps: [
      {type: 'text', id: 'p', role: 'assistant', purpose: 'progress', timestamp: at, content: 'private-progress'},
      {type: 'tool_use', id: 'r', timestamp: at, status: 'done', success: !fallback, input: {path: 'current'}, toolName: 'fs_read', output: 'raw-file'},
      {type: 'tool_use', id: 'r2', timestamp: at, status: 'done', success: true, input: {path: fallback ? 'backup' : 'current'}, toolName: 'fs_read', output: 'raw-file'},
      {type: 'text', id: 'public', role: 'assistant', timestamp: at, content: answer},
    ],
  });
  await manager.storeTurnSnapshot(id, observation(2, 'prior-value'));
  await manager.storeTurnSnapshot(id, userTurn(3, 'Read again or use backup. ' + 'x'.repeat(900)));
  await manager.storeTurnSnapshot(id, observation(4, 'alternate-value', true));
  for (const i of [7, 8]) {await manager.storeTurnSnapshot(id, userTurn(i, 'later'));}
  await ContextHistory.copySummary(root, id, {throughSequence: 2, text: visible ? 'Seen prior-value' : 'Details omitted'});
  vi.mocked(summarizeContext).mockResolvedValue('Fallback returned alternate-value.');
  const {messages: result} = await runner['loadConversationMessages']();
  const recap = result[0]!.content;
  expect(recap).toContain('alternate-value');
  expect(recap.includes('prior-value')).toBe(visible);
  expect(recap).not.toMatch(/raw-file|private-progress/);
});

// case: S-370.81
it('uses a visible-text target and bounded successful reads only for automatic merges', async () => {
  const {root, id, manager, runner} = await setup();
  const output = 'first-line ' + 'x'.repeat(5000) + ' final-line';
  const step = {type: 'tool_use' as const, id: 'tool', timestamp: at, status: 'done' as const,
    success: true, input: {path: 'status.txt'}, toolName: 'fs_read', output};
  await manager.storeTurnSnapshot(id, {...userTurn(2, ''), type: 'assistant', steps: [
    step, {...step, id: 'failed', success: false, output: 'missing ' + output},
    {type: 'text', id: 'reply', timestamp: at, role: 'assistant', content: 'current state'},
  ]});
  vi.mocked(summarizeContext).mockResolvedValue('short');
  await runner['loadConversationMessages']();
  const [, , turns, instructions] = vi.mocked(summarizeContext).mock.calls[0]!;
  const read = turns[0]!.steps[0]!;
  if (read.type !== 'tool_use') {throw new Error('expected a read');}
  expect(String(read.output).length).toBeLessThan(800);
  expect(read.output).toMatch(/first-line.*excerpt.*final-line/s);
  expect(turns[0]!.steps[1]).toMatchObject({output: 'missing ' + output});
  expect(instructions).toMatch(/target .*characters/i);
  const original = await manager.getTurns(id);
  expect(original.find(item => item.sequence === 2)?.steps[0]).toMatchObject({output});
  const manual = await manager.createSession({mode: 'execute', task: 'manual', agentId: 'orchestrator'});
  await ContextHistory.propose(root, manual.id, original, 'manual', async items => {
    expect(items.find(item => item.sequence === 2)?.steps[0]).toMatchObject({output});
    return 'manual';
  });
});

// case: S-370.84
it('orders the last two public observations across fallback despite ambiguous recap wording', async () => {
  const {root, id, manager, runner} = await setup();
  const observation = (sequence: number, answer: string, fallback = false): Turn => ({
    ...userTurn(sequence, ''), type: 'assistant', steps: [
      {type: 'tool_use', id: 'r', timestamp: at, status: 'done', success: !fallback,
        input: {path: 'current'}, toolName: 'fs_read', output: 'raw-file'},
      ...(fallback ? [{type: 'tool_use' as const, id: 'b', timestamp: at, status: 'done' as const, success: true,
        input: {path: 'backup'}, toolName: 'fs_read', output: 'other-raw-file'}] : []),
      {type: 'text', id: 'public', role: 'assistant', timestamp: at, content: answer},
    ],
  });
  await manager.storeTurnSnapshot(id, observation(2, 'oldest'));
  await manager.storeTurnSnapshot(id, userTurn(3, 'Read again. ' + 'x'.repeat(900)));
  await manager.storeTurnSnapshot(id, observation(4, 'second'));
  await manager.storeTurnSnapshot(id, userTurn(5, 'Use backup if missing.'));
  await manager.storeTurnSnapshot(id, observation(6, 'third', true));
  for (const i of [7, 8, 9, 10]) {await manager.storeTurnSnapshot(id, userTurn(i, 'later'));}
  vi.mocked(summarizeContext).mockResolvedValue('Prior value oldest. Other observations third and second.');
  const {messages: result} = await runner['loadConversationMessages']();
  const recap = result[0]!.content;
  expect(recap).toMatch(/Immediately before fallback .*4.*"second".*Fallback .*6.*"third"/s);
  expect(recap).not.toContain('raw-file');
});

// case: S-370.105
it('counts prior completed turns from the active history snapshot, including the summarized prefix', async () => {
  const {root, id, manager, runner} = await setup();
  await ContextHistory.settings(root, id, {autoCompaction: false, threshold: 1000});
  await manager.storeTurnSnapshot(id, {...userTurn(3, ''), type: 'assistant', status: 'failed'});
  await manager.storeTurnSnapshot(id, {...userTurn(4, ''), type: 'assistant'});
  await manager.storeTurnSnapshot(id, {...userTurn(5, ''), type: 'assistant', status: 'failed'});
  const reads = vi.spyOn(SessionManager.prototype, 'getTurns');
  const history = await runner['loadConversationMessages']();
  expect(history).toMatchObject({ counts: { user: 2, assistant: 1 } });
  expect(reads).toHaveBeenCalledOnce();
});

// case: S-370.107
it.each([false, true])('bounds file evidence before automatic batching and protects the original prefix, changed=%s', async changed => {
  const {root, id, manager, runner, summary} = await setup();
  const output = 'first section ' + 'x'.repeat(102000) + 'buried-data' + 'y'.repeat(102000) + ' last section';
  const record = (value: string): Turn => ({
    ...userTurn(2, ''), type: 'assistant', steps: [
      {type: 'thinking', id: 'notes', timestamp: at, content: 'internal draft'},
      {type: 'tool_use', id: 'source', timestamp: at, status: 'done', success: true,
        input: {path: 'archive.txt'}, toolName: 'fs_read', output: value,
        metadata: {filePath: 'archive.txt', fileContent: value}},
      {type: 'text', id: 'answer', timestamp: at, role: 'assistant', content: 'Visible conclusion. '.repeat(60)},
    ],
  });
  await manager.storeTurnSnapshot(id, record(output));
  const updated = output.replace('buried-data', 'updated');
  vi.mocked(summarizeContext).mockImplementationOnce(async () => {
    if (changed) { await manager.storeTurnSnapshot(id, record(updated)); }
    return 'Bounded recap';
  });
  await runner['loadConversationMessages']();
  expect(summarizeContext).toHaveBeenCalledOnce();
  const source = JSON.stringify(vi.mocked(summarizeContext).mock.calls[0]![2]);
  expect(source).toMatch(/archive.txt.*first section.*excerpt.*last section.*Visible conclusion/s);
  expect(source).not.toMatch(/internal draft|buried-data|fileContent/);
  const state = await ContextHistory.read(root, id);
  expect(state.summary?.text).toBe(changed ? summary.text : 'Bounded recap');
  expect(state.proposal).toBeUndefined();
  expect((await manager.getTurns(id)).find(t => t.sequence === 2)?.steps).toEqual(record(changed ? updated : output).steps);
});

// case: S-370.112
it('grounds a second merge in user excerpts after the last manual boundary only', async () => {
  const {root, id, manager, runner} = await setup();
  const original = 'Use fields phase, code. Only phases Green and Amber. ' + 'x'.repeat(6500) + ' End of record.';
  await manager.storeTurnSnapshot(id, userTurn(2, original));
  vi.mocked(summarizeContext).mockResolvedValueOnce('Phase pending.').mockResolvedValueOnce('Code revised.');
  await runner['loadConversationMessages']();
  for (let n = 7; n <= 10; n++) {await manager.storeTurnSnapshot(id, userTurn(n, 'later ' + n));}
  const {messages} = await runner['loadConversationMessages']();
  expect(summarizeContext).toHaveBeenCalledTimes(2);
  const [first, second] = vi.mocked(summarizeContext).mock.calls;
  expect(first![7]).toBeUndefined();
  expect(second![5]).toBe('Phase pending.');
  expect(second![7]).toContain('Only phases Green and Amber');
  expect(second![7]).toContain('End of record.');
  expect(second![7]).not.toContain('initial task');
  expect(second![7]!.length).toBeLessThan(2048);
  expect(JSON.stringify(messages)).not.toContain('Only phases');
  const current = await ContextHistory.read(root, id);
  expect(JSON.stringify(current.summary)).not.toContain('Only phases');
  const turns = await manager.getTurns(id);
  const manual = await ContextHistory.propose(root, id, turns, 'manual', async () => 'Reviewed');
  await ContextHistory.decide(root, id, manual.proposalId, true, turns);
  expect((await ContextHistory.read(root, id)).summary).toEqual({text: 'Reviewed', throughSequence: 10});
});
