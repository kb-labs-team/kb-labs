import { describe, expect, it } from 'vitest';
import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import { diffTurn } from '../../src/core/planning/turn-diff.js';
import type { AgentEvent, Turn } from '../../src/contracts/index.js';

describe('streaming assistant turns', () => {
  // case: S-364.19
  it('emits ordered text deltas and retains one complete answer', () => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    const process = (event: AgentEvent) => assembler.processEvent(event);
    process({ ...base, type: 'agent:start', data: {
      task: 'hello', tier: 'default', maxIterations: 1, toolCount: 1,
    } } as AgentEvent);
    let turn = assembler.peekTurn('turn-agent')!;
    let before = structuredClone(turn) as Turn;
    turn = process({ ...base, type: 'llm:stream', data: { chunk: 'Hello' } })!;
    expect(diffTurn(before, turn, 2)).toMatchObject([{ kind: 'turn:step:appended', step: { type: 'text', content: 'Hello' } }]);
    before = structuredClone(turn);
    turn = process({ ...base, type: 'llm:stream', data: { chunk: ' world' } })!;
    expect(diffTurn(before, turn, 3)).toMatchObject([{ kind: 'turn:step:updated', step: { content: 'Hello world' } }]);
    process({ ...base, type: 'llm:end', data: { content: 'Hello world', hasToolCalls: false } } as AgentEvent);
    turn = process({ ...base, type: 'agent:end', data: { success: true, summary: 'Hello world' } } as AgentEvent)!;
    expect(turn.steps.filter(step => step.type === 'text')).toHaveLength(1);
    expect(turn.steps[0]).toMatchObject({ type: 'text', content: 'Hello world' });
  });
  // case: S-364.19
  it('uses the final report answer when streamed text includes commentary', () => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    assembler.processEvent({ ...base, type: 'agent:start', data: {
      task: 'hello', tier: 'default', maxIterations: 1, toolCount: 1,
    } } as AgentEvent);
    assembler.processEvent({ ...base, type: 'llm:stream', data: { chunk: 'Commentary. Answer' } } as AgentEvent);
    const turn = assembler.processEvent({ ...base, type: 'agent:end', data: { success: true, summary: 'Answer' } } as AgentEvent)!;
    expect(turn.steps.filter(step => step.type === 'text')).toHaveLength(1);
    expect(turn.steps[0]).toMatchObject({ type: 'text', content: 'Answer' });
  });

  // case: S-364.19
  it('does not append a child agent stream to the root answer', () => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    assembler.processEvent({ ...base, type: 'agent:start', data: {
      task: 'hello', tier: 'default', maxIterations: 1, toolCount: 1,
    } } as AgentEvent);
    assembler.processEvent({ ...base, agentId: 'child', parentAgentId: 'agent',
      type: 'llm:stream', data: { chunk: 'Private child output' } } as AgentEvent);
    expect(assembler.peekTurn('turn-agent')?.steps).toHaveLength(0);
  });


  // case: S-364.27
  it('streams marked public updates across chunks and retains them through tool calls', () => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    const emit = (event: object) => assembler.processEvent({ ...base, ...event } as AgentEvent);
    emit({ type: 'agent:start', data: { task: 'hello' } });
    emit({ type: 'llm:stream', data: { chunk: '<pro' } });
    expect(assembler.peekTurn('turn-agent')?.steps).toHaveLength(0);
    emit({ type: 'llm:stream', data: { chunk: 'gress>The cache is local.' } });
    expect(assembler.peekTurn('turn-agent')?.steps).toHaveLength(0);
    emit({ type: 'llm:stream', data: { chunk: '</progress>' } });
    expect(assembler.peekTurn('turn-agent')?.steps[0]).toMatchObject({ type: 'text', content: 'The cache is local.' });
    emit({ type: 'llm:end', data: { content: '<progress>The cache is local.</progress>', hasToolCalls: true } });
    expect(assembler.peekTurn('turn-agent')?.steps[0]).toMatchObject({ type: 'text', content: 'The cache is local.' });
    const turn = emit({ type: 'agent:end', data: { success: true, summary: 'The store works.' } })!;
    expect(turn.steps.filter(step => step.type === 'text').map(step => step.content))
      .toEqual(['The cache is local.', 'The store works.']);
  });

  // case: S-364.27
  it('limits public updates and ignores duplicates and incomplete markers', () => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    const emit = (event: object) => assembler.processEvent({ ...base, ...event } as AgentEvent);
    emit({ type: 'agent:start', data: { task: 'hello' } });
    for (const content of ['<progress>First.</progress>', '<progress>First.</progress>',
      '<progress>Second.</progress>', '<progress>Third.</progress>', '<progress>Incomplete']) {
      emit({ type: 'llm:stream', data: { chunk: '  ' } });
      emit({ type: 'llm:stream', data: { chunk: content } });
      emit({ type: 'llm:end', data: { content, hasToolCalls: true } });
    }
    const turn = assembler.peekTurn('turn-agent')!;
    expect(turn.steps.filter(step => step.type === 'text').map(step => step.content)).toEqual(['First.', 'Second.']);
  });
});

// case: S-364.32
it('keeps harness progress separate from the final answer', () => {
  const assembler = new TurnAssembler();
  const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
  assembler.processEvent({ ...base, type: 'agent:start', data: { task: 'hello', tier: 'default', maxIterations: 4, toolCount: 1 } } as AgentEvent);
  for (let i = 0; i < 2; i++) {
    assembler.processEvent({ ...base, type: 'public:progress', data: { message: 'Checked files.' } });
  }
  const turn = assembler.processEvent({ ...base, type: 'agent:end', data: { success: true, summary: 'Done' } } as AgentEvent)!;
  expect(turn.steps.filter(step => step.type === 'text' && step.purpose === 'progress')).toHaveLength(1);
  expect(turn.steps.filter(step => step.type === 'text' && step.content === 'Done')).toHaveLength(1);
});

// case: S-369.5
it('syncs concurrent approval requests and removes only the answered one', () => {
  const assembler = new TurnAssembler();
  const base = { agentId: 'agent', sessionId: 'session', runId: 'run', timestamp: '2026-12-17T12:00:00Z' };
  assembler.processEvent({ ...base, type: 'agent:start', data: { task: 'edit', tier: 'medium', maxIterations: 5, toolCount: 2 } });
  const send = (id: string, pending: boolean) => assembler.processEvent({
    ...base, type: 'tool:confirmation', data: { pending, interaction: { id, prompt: 'Allow edit?', version: 1 } },
  });
  const before = structuredClone(assembler.peekTurn('turn-run-assistant')!);
  const first = send('a', true)!;
  expect(diffTurn(before, first, 2)).toMatchObject([{ kind: 'turn:metadata', patch: { toolConfirmations: [{ id: 'a' }] } }]);
  send('b', true);
  send('b', true);
  expect(send('a', false)?.metadata.toolConfirmations?.map(item => item.id)).toEqual(['b']);
  expect(send('b', false)?.metadata.toolConfirmations).toEqual([]);
});

// case: S-364.1
it('keeps failed and successful follow-ups distinct when the runner reuses an agent ID', async () => {
  const assembler = new TurnAssembler();
  const turns = new Map<string, Turn>();
  let seq = 0;
  for (const runId of ['first', 'second', 'third']) {
    const base = { agentId: 'codex-cli', runId, sessionId: 'chat', timestamp: '2026-12-29T05:10:00Z' };
    const next = async () => ++seq;
    await assembler.processEventAsync({ ...base, type: 'agent:start',
      data: { task: runId, tier: 'default', maxIterations: 1, toolCount: 1 } } as AgentEvent, next);
    const end = await assembler.processEventAsync({ ...base, type: 'agent:end',
      data: { success: runId === 'third', summary: runId } } as AgentEvent, next);
    expect(end?.metadata.agentId).toBe(base.agentId);
    turns.set(end!.id, end!);
  }
  expect([...turns.values()].map(turn => turn.sequence)).toEqual([1, 2, 3]);
});
