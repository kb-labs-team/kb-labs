import { describe, expect, it } from 'vitest';
import { publicAssistantText, publicAssistantTextSteps, type Turn, type TurnStep } from '../../src/contracts/index.js';
import { compactionTurns } from '../../src/core/planning/context-summary.js';

const text = (id: string, content: string): TurnStep => ({
  type: 'text', id, content, timestamp: '', role: 'assistant',
});
const report = (success: boolean): TurnStep => ({
  type: 'tool_use', id: 'report', timestamp: '', toolName: 'report',
  status: 'done', success, input: { answer: 'Final answer' },
});

describe('public assistant text', () => {
  // case: S-364.23
  it('excludes rejected report drafts from compaction without changing stored history', () => {
    const turn: Turn = {
      id: 'turn', type: 'assistant', sequence: 1, startedAt: '', completedAt: '', status: 'completed',
      metadata: { agentId: 'agent' },
      steps: [text('a', 'Rejected answer'), report(false), text('b', 'Final answer'), report(true)],
    };
    const projected = compactionTurns([turn])[0]!;
    expect(projected.steps).toHaveLength(3);
    expect(projected.steps[0]).toMatchObject({ type: 'tool_use', toolName: 'report', success: false, input: {} });
    expect(projected.steps[0]).not.toMatchObject({ input: { answer: 'Final answer' } });
    expect(turn.steps).toHaveLength(4);
    expect(turn.steps[1]).toMatchObject({ input: { answer: 'Final answer' } });
  });
  // case: S-364.23
  it('replaces rejected report text while retaining later streaming text', () => {
    const steps = [text('a', 'Rejected answer'), report(false), text('b', 'Final answer')];
    expect(publicAssistantTextSteps({ steps }).map(step => step.id)).toEqual(['b']);
    expect(publicAssistantText({ steps: [...steps, report(true)] })).toBe('Final answer');
  });
  // case: S-364.23
  it('preserves multiple text steps when no report was rejected', () => {
    expect(publicAssistantText({ steps: [text('a', 'First'), text('b', 'Second')] })).toBe('First\n\nSecond');
    expect(publicAssistantText({ steps: [report(true)] })).toBe('Final answer');
    const legacy = report(true);
    if (legacy.type !== 'tool_use') { throw new Error('Expected report tool'); }
    delete legacy.success;
    expect(publicAssistantText({ steps: [legacy] })).toBe('Final answer');
    expect(publicAssistantText({ steps: [report(false)] })).toBeUndefined();
  });

  // case: S-364.27
  it('keeps a final report after progress without duplicating an already streamed answer', () => {
    const final = report(true);
    const steps = [text('progress', 'The cache points to the local store.'), {
      type: 'tool_use' as const, id: 'read', timestamp: '', toolName: 'read', status: 'done' as const, input: {},
    }, final];
    expect(publicAssistantText({ steps })).toBe('The cache points to the local store.\n\nFinal answer');
    expect(publicAssistantText({ steps: [...steps.slice(0, 2), text('answer', 'Final answer'), final] }))
      .toBe('The cache points to the local store.\n\nFinal answer');
  });
});
