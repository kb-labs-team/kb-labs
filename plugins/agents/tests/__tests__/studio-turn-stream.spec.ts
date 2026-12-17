import { describe, expect, it } from 'vitest';
import type { Turn, TurnDelta } from '../../src/contracts/index.js';
import { applyDelta, createInitialState, loadProjection } from '../../src/studio/turn-reducer.js';

const turn: Turn = {
  id: 'assistant', type: 'assistant', sequence: 2, startedAt: '2026-12-15T10:00:00Z',
  completedAt: null, status: 'streaming', metadata: { agentId: 'agent' }, steps: [],
};
const step = { type: 'text', id: 'text', timestamp: turn.startedAt, role: 'assistant', content: 'Hello' } as const;

describe('streaming turn patches', () => {
  // case: S-364.21
  it('applies distinct patches from one event and ignores repeated patches', () => {
    const created: TurnDelta = { kind: 'turn:created', seq: 1, turn };
    const appended: TurnDelta = { kind: 'turn:step:appended', seq: 1, turnId: turn.id, step };
    let state = applyDelta(createInitialState(), created).state;
    state = applyDelta(state, appended).state;
    state = applyDelta(state, created).state;
    state = applyDelta(state, appended).state;
    expect(state.turnsById.get(turn.id)?.steps).toEqual([step]);
    const updated: TurnDelta = { kind: 'turn:step:updated', seq: 2, turnId: turn.id, step: { ...step, content: 'Hello world' } };
    state = applyDelta(state, updated).state;
    expect(state.turnsById.get(turn.id)?.steps[0]).toMatchObject({ content: 'Hello world' });
  });

  // case: S-364.21
  it('ignores patches already included in a snapshot', () => {
    const state = loadProjection([{ ...turn, steps: [step] }], 1);
    const result = applyDelta(state, { kind: 'turn:created', seq: 1, turn });
    expect(result.status).toBe('duplicate');
    expect(result.state.turnsById.get(turn.id)?.steps).toEqual([step]);
  });
});
