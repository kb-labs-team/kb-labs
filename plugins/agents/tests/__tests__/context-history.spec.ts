import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContextHistory, earlierUserExcerpts, estimateContext, MAX_COMPACTION_CHARS, shouldAutoCompact } from '../../src/core/planning/context-history.js';
import { compactionTurns } from '../../src/core/planning/context-summary.js';
import { summarizeUsage } from '../../src/rest/session-usage.js';
import { SessionManager } from '../../src/core/planning/session-manager.js';
import { branchHandler } from '../../src/rest/handlers/session-context-handler.js';
import type { PluginContextV3, RestInput } from '@kb-labs/sdk';
import type { Turn } from '../../src/contracts/index.js';

const roots: string[] = [];
async function project() {
  const root = await mkdtemp(join(tmpdir(), 'agent-context-'));
  roots.push(root);
  return root;
}
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
function turn(sequence: number, content: string, role: 'user' | 'assistant' = 'user'): Turn {
  return {
    id: 'turn-' + sequence, sequence, type: role, status: 'completed',
    startedAt: '2026-12-15T00:00:00Z', completedAt: '2026-12-15T00:00:00Z',
    steps: [{ type: 'text', id: 'text', timestamp: '2026-12-15T00:00:00Z', role, content }],
    metadata: { agentId: 'user' },
  };
}
describe('context history', () => {
  // case: S-370.2
  it('does not compact the same prefix again and summarizes only new turns', async () => {
    const root = await project();
    const turns = Array.from({ length: 10 }, (_, index) => turn(index + 1, 'long '.repeat(100)));
    const proposal = await ContextHistory.propose(root, 'session-a', turns.slice(0, 6), '', async () => 'short summary');
    await ContextHistory.decide(root, 'session-a', proposal.proposalId, true, turns);
    const summary = (await ContextHistory.read(root, 'session-a')).summary;
    expect(shouldAutoCompact(turns, summary, { autoCompaction: true, threshold: 100 })).toBe(false);
    const next = await ContextHistory.propose(root, 'session-a', turns, '', async (tail, _instructions, previous) => {
      expect(tail[0]?.sequence).toBe(7);
      expect(previous?.text).toBe('short summary');
      return 'updated summary';
    });
    expect(next.throughSequence).toBe(10);
  });

  // case: S-370.3
  it('branches through the selected turn without modifying the source', async () => {
    const root = await project();
    const manager = new SessionManager(root);
    const source = await manager.createSession({ mode: 'execute', task: 'source', agentId: 'orchestrator' });
    await manager.storeTurnSnapshot(source.id, turn(1, 'first'));
    await manager.storeTurnSnapshot(source.id, turn(2, 'second'));
    const proposal = await ContextHistory.propose(root, source.id, [turn(1, 'first'), turn(2, 'second')], '', async () => 'summary');
    await ContextHistory.decide(root, source.id, proposal.proposalId, true, [turn(1, 'first'), turn(2, 'second')]);
    const ctx = { cwd: root } as PluginContextV3;
    const input = { params: { sessionId: source.id }, body: { turnId: 'turn-1' } } as unknown as RestInput;
    const result = await branchHandler.execute(ctx, input) as { session: { id: string; branchSource?: unknown } };
    expect(result.session.branchSource).toEqual({ sessionId: source.id, turnId: 'turn-1' });
    expect((await ContextHistory.read(root, result.session.id)).summary).toBeUndefined();
    await manager.createUserTurn(result.session.id, 'branch continuation', 'run-new');
    expect((await manager.getTurns(result.session.id)).map(item => item.id)).toEqual(['turn-1', 'turn-run-new-user']);
    expect((await manager.getTurns(source.id)).map(item => item.id)).toEqual(['turn-1', 'turn-2']);
  });
  // case: S-370.2
  it('keeps original history on decline and applies only a current proposal', async () => {
    const root = await project();
    const turns = [turn(1, 'long '.repeat(100)), turn(2, 'next')];
    const proposed = await ContextHistory.propose(root, 'session-a', turns, 'retain paths', async () => 'summary');
    expect((await ContextHistory.read(root, 'session-a')).summary).toBeUndefined();
    expect(await ContextHistory.decide(root, 'session-a', proposed.proposalId, false, turns)).toBe(false);
    const second = await ContextHistory.propose(root, 'session-a', turns, '', async () => 'summary');
    await expect(ContextHistory.decide(root, 'session-a', second.proposalId, true, [turn(1, 'changed'), turns[1]!])).rejects.toThrow();
    expect(await ContextHistory.decide(root, 'session-a', second.proposalId, true, turns)).toBe(true);
    expect((await ContextHistory.read(root, 'session-a')).summary?.text).toBe('summary');
    expect(turns[0]?.steps).toHaveLength(1);
  });

  // case: S-370.1
  // case: S-370.4
  it('keeps unknown provider usage distinct from zero and local estimates', () => {
    expect(estimateContext([turn(1, 'hello')]).totalTokens).toBeGreaterThan(0);
    const usage = summarizeUsage([
      { category: 'main', inputTokens: 10, outputTokens: 2, cachedTokens: null, costUsd: null },
      { category: 'child', inputTokens: 5, outputTokens: 1, cachedTokens: 0, costUsd: 0.1 },
    ]);
    expect(usage.categories.main.cachedTokens).toBeNull();
    expect(usage.totals).toMatchObject({ inputTokens: 15, outputTokens: 3, cachedTokens: null, costUsd: null });
  });
});

describe('compaction continuity', () => {
  // case: S-370.12
  it('keeps late completions visible past the applied boundary', async () => {
    const root = await project();
    const turns = [turn(1, 'first'), turn(2, 'pending'), turn(3, 'third')];
    turns[1]!.status = 'streaming';
    const proposal = await ContextHistory.propose(root, 'late', turns, '', async tail => {
      expect(tail.map(item => item.sequence)).toEqual([1]);
      return 'first';
    });
    expect(proposal.throughSequence).toBe(1);
    turns[1] = turn(2, 'finished');
    await ContextHistory.decide(root, 'late', proposal.proposalId, true, turns);
    await ContextHistory.propose(root, 'late', turns, '', async tail => {
      expect(tail.map(item => item.sequence)).toEqual([2, 3]);
      return 'all';
    });
  });
  // case: S-370.13
  it('feeds bounded portions in order and never proposes a partial result', async () => {
    const root = await project();
    const turns = [turn(1, 'a'.repeat(110000)), turn(2, 'b'.repeat(110000))];
    const seen: number[] = [];
    await expect(ContextHistory.propose(root, 'long', turns, '', async (tail, _, previous) => {
      expect(JSON.stringify(tail).length).toBeLessThanOrEqual(200000);
      seen.push(...tail.map(item => item.sequence));
      if (previous) {
        expect(previous.text).toBe('first decision');
        throw new Error('second chunk unavailable');
      }
      return 'first decision';
    })).rejects.toThrow('second chunk unavailable');
    expect(seen).toEqual([1, 2]);
    expect(await ContextHistory.read(root, 'long')).toEqual({});
  });

  // case: S-370.56
  it('carries large text through bounded serialized portions without splitting Unicode', async () => {
    const root = await project();
    const content = 'first decision\n' + '\n"\\🎯'.repeat(50000) + '\nlatest correction';
    const turns = [turn(1, 'earlier'), turn(2, content), turn(3, 'later')];
    const seen: Array<{ sequence: number; content: string }> = [];
    let portions = 0;
    const proposal = await ContextHistory.propose(root, 'large-text', turns, '', async (batch, _, previous) => {
      expect(JSON.stringify(batch).length).toBeLessThanOrEqual(MAX_COMPACTION_CHARS);
      expect(previous?.text).toBe(portions ? `portion ${portions}` : undefined);
      for (const item of batch) {
        for (const step of item.steps) {
          if (step.type !== 'text') { continue; }
          expect(step.content).not.toMatch(/[\uD800-\uDFFF]/u);
          seen.push({ sequence: item.sequence, content: step.content });
        }
      }
      return `portion ${++portions}`;
    });
    expect(seen.at(0)).toEqual({ sequence: 1, content: 'earlier' });
    expect(seen.at(-1)).toEqual({ sequence: 3, content: 'later' });
    const largeParts = seen.slice(1, -1);
    expect(largeParts).toHaveLength(3);
    expect(largeParts.every(item => item.sequence === 2)).toBe(true);
    expect(largeParts.map(item => item.content).join('')).toBe(content);
    expect(proposal.text).toBe(`portion ${portions}`);
    expect(proposal.throughSequence).toBe(3);
    await expect(ContextHistory.decide(root, 'large-text', proposal.proposalId, true, turns)).resolves.toBe(true);
    expect(turns[1]!.steps).toEqual(turn(2, content).steps);
  });

  // case: S-370.56
  it('filters rejected reports before splitting and keeps the applied summary after a failed portion', async () => {
    const root = await project();
    const summary = { text: 'already applied', throughSequence: 1 };
    await ContextHistory.copySummary(root, 'large-report', summary);
    const assistant: Turn = {
      ...turn(2, ''),
      type: 'assistant',
      steps: [
        { type: 'text', id: 'rejected-draft', timestamp: '', role: 'assistant', content: 'rejected-draft'.repeat(16500) },
        { type: 'tool_use', id: 'failed-report', timestamp: '', toolName: 'report', status: 'error', success: false,
          input: { answer: 'rejected-answer'.repeat(16500) }, error: 'required verification missing' },
        { type: 'text', id: 'next-attempt', timestamp: '', role: 'assistant', content: 'visible text '.repeat(35000) },
      ],
    };
    let calls = 0;
    const visible: Turn['steps'] = [];
    await expect(ContextHistory.propose(root, 'large-report', [turn(1, 'earlier'), assistant], '', async (batch, _, previous) => {
      expect(JSON.stringify(batch).length).toBeLessThanOrEqual(MAX_COMPACTION_CHARS);
      const projected = compactionTurns(batch);
      expect(JSON.stringify(projected)).not.toMatch(/rejected-(?:draft|answer)/);
      visible.push(...projected.flatMap(item => item.steps));
      if (++calls === 2) { throw new Error('continuation unavailable'); }
      expect(previous).toEqual(summary);
      return 'in-progress summary';
    })).rejects.toThrow('continuation unavailable');
    expect(visible).toContainEqual(expect.objectContaining({ id: 'failed-report', status: 'error', error: 'required verification missing' }));
    expect(visible).toContainEqual(expect.objectContaining({ id: 'next-attempt' }));
    expect(await ContextHistory.read(root, 'large-report')).toEqual({ summary });
    expect(assistant.steps.map(step => step.id)).toEqual(['rejected-draft', 'failed-report', 'next-attempt']);
  });

  // case: S-370.56
  it('reports an indivisible structured step without passing it to the provider', async () => {
    const root = await project();
    const assistant: Turn = {
      ...turn(1, ''),
      type: 'assistant',
      steps: [{ type: 'tool_use', id: 'large-read', timestamp: '', toolName: 'fs:read', status: 'done',
        input: {}, output: 'tool output'.repeat(25000) }],
    };
    await expect(ContextHistory.propose(root, 'large-step', [assistant], '', async () => {
      throw new Error('provider called');
    })).rejects.toThrow(/turn 1.*fs:read/);
    expect(await ContextHistory.read(root, 'large-step')).toEqual({});
  });
});

// case: S-370.51
it('keeps auto compaction before the complete exchange containing the protected tail', async () => {
  const {automaticCompactionPrefix} = await import('../../src/core/planning/context-history.js');
  const turns = Array.from({length: 9}, (_, i): Turn => ({
    ...turn(i + 1, 'entry'.repeat(100)), type: i % 2 ? 'assistant' : 'user',
  }));
  const settings = {autoCompaction: true, threshold: 100};
  expect(automaticCompactionPrefix([...turns].reverse()).map(t => t.sequence)).toEqual([1, 2, 3, 4]);
  expect(shouldAutoCompact(turns, {throughSequence: 4, text: 'summary'}, settings)).toBe(false);
  turns[3]!.status = 'streaming';
  expect(automaticCompactionPrefix(turns).map(t => t.sequence)).toEqual([1, 2]);
  expect(shouldAutoCompact(turns, {throughSequence: 2, text: 'summary'}, settings)).toBe(false);
});

// case: S-370.54
it('rejects stale bases during generation and approval even with unchanged turns', async () => {
  const root = await project();
  const turns = [turn(1, 'one'), turn(2, 'two'), turn(3, 'three')];
  await expect(ContextHistory.propose(root, 'race', turns.slice(0, 1), '', async () => {
    const next = await ContextHistory.propose(root, 'race', turns.slice(0, 2), '', async () => 'newer');
    await ContextHistory.decide(root, 'race', next.proposalId, true, turns);
    return 'older';
  })).rejects.toThrow(/summary changed/i);
  expect((await ContextHistory.read(root, 'race')).summary?.throughSequence).toBe(2);
  const pending = await ContextHistory.propose(root, 'race', turns, '', async () => 'merged');
  await ContextHistory.copySummary(root, 'race', {text: 'different', throughSequence: 2});
  await expect(ContextHistory.decide(root, 'race', pending.proposalId, true, turns)).rejects.toThrow(/summary changed/i);
  expect((await ContextHistory.read(root, 'race')).summary?.text).toBe('different');
});

// case: S-370.61
it('amortizes automatic refreshes when most tokens belong to the protected tail', () => {
  const turns = Array.from({length: 8}, (_, i) =>
    turn(i + 1, i >= 4 ? 'x'.repeat(100) : 'OK', i % 2 ? 'assistant' : 'user'));
  const settings = {autoCompaction: true, threshold: 100};
  const prior = {throughSequence: 2, text: 'summary'};
  expect(shouldAutoCompact(turns, undefined, settings)).toBe(true);
  expect(shouldAutoCompact(turns, prior, settings)).toBe(false);
  turns[7] = turn(8, 'x'.repeat(300), 'assistant');
  expect(shouldAutoCompact(turns, prior, settings)).toBe(true);
  turns[7] = turn(8, 'OK', 'assistant');
  turns[2] = turn(3, 'x'.repeat(200));
  expect(shouldAutoCompact(turns, prior, settings)).toBe(true);
  expect(shouldAutoCompact(turns, prior, {...settings, autoCompaction: false})).toBe(false);
});

// case: S-370.68
it('uses replayed text for automatic pressure and retains full transcript estimates for inspection', () => {
  const turns = Array.from({length: 8}, (_, i) => turn(i + 1, 'ok'));
  const assistant: Turn = {...turn(2, ''), type: 'assistant', steps: [
    {type: 'text', id: 'a', role: 'assistant', content: 'ACK', timestamp: ''},
    {type: 'tool_use', id: 'b', timestamp: '', status: 'done', success: true, input: {path: 'data'}, toolName: 'fs_read', output: 'x'.repeat(8000)},
  ]};
  turns[1] = assistant;
  const settings = {autoCompaction: true, threshold: 200};
  expect(estimateContext(turns).totalTokens).toBeGreaterThan(2000);
  expect(shouldAutoCompact(turns, undefined, settings)).toBe(false);
  assistant.steps = [{type: 'tool_use', id: 'c', timestamp: '', status: 'done', success: true, toolName: 'report', input: {answer: 'y'.repeat(1000)}}];
  expect(shouldAutoCompact(turns, undefined, settings)).toBe(true);
  turns[1] = {...assistant, steps: []};
  turns[2] = turn(3, 'z'.repeat(900));
  expect(shouldAutoCompact(turns, undefined, settings)).toBe(true);
});

// case: S-370.108
it('projects only request measurements and excludes inherited calls', async () => {
  const { eventUsage } = await import('../../src/rest/session-usage.js');
  const event = { type: 'llm:end' as const, runId: 'run', timestamp: new Date().toISOString(),
    sessionSeq: 4, data: { model: 'test-model', durationMs: 412, tokensUsed: 15, promptTokens: 12,
      completionTokens: 3, hasToolCalls: false, content: 'private-response' } };
  const usage = summarizeUsage(eventUsage([event, { ...event, metadata: { inheritedFromSessionId: 'parent' } }]));
  expect(usage.measurements).toEqual([expect.objectContaining({
    granularity: 'request', runId: 'run', model: 'test-model', durationMs: 412, sessionSeq: 4,
    inputTokens: 12, outputTokens: 3, cachedTokens: null,
  })]);
  expect(JSON.stringify(usage)).not.toContain('private-response');
});

// case: S-370.112
it('keeps bounded ordered user sources and excludes later turns and assistant assertions', () => {
  const turns = [
    turn(1, 'manual'), turn(2, 'Original ' + '🚀'.repeat(700) + ' suffix'),
    turn(3, 'intermediate'), turn(4, 'Correction ' + '\u0001'.repeat(400)),
    turn(5, 'assistant answer', 'assistant'), turn(6, 'live'),
  ];
  const summary = {text: 'prior', throughSequence: 5};
  expect(earlierUserExcerpts(turns, summary)).toBeUndefined();
  const data = earlierUserExcerpts(turns, {...summary, automaticFrom: 2})!;
  expect(data.length).toBeLessThan(2048);
  expect(JSON.parse(data)).toEqual([
    expect.objectContaining({sequence: 2, start: expect.stringContaining('Original'), end: expect.stringContaining('suffix')}),
    expect.objectContaining({sequence: 4, start: expect.stringContaining('Correction')}),
  ]);
  expect(data).not.toMatch(/manual|intermediate|assistant answer|live|\\ud[89ab][0-9a-f]{2}/i);
});
