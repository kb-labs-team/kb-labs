import { describe, expect, it } from 'vitest';
import { initialRunRecovery, reduceRunRecovery } from '../../src/studio/run-recovery';

describe('session run recovery', () => {
  // case: S-365.4
  it('restores the snapshot owner and ignores messages from other sessions', () => {
    let state = initialRunRecovery('session-a');
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-a', activeRunId: 'run-a' });
    expect(state).toMatchObject({ sessionId: 'session-a', runId: 'run-a', status: 'running' });
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-b', activeRunId: 'run-b' });
    expect(state.runId).toBe('run-a');
  });

  // case: S-365.6
  it('clears stale owners on switch and terminal snapshots and ignores late stops', () => {
    let state = initialRunRecovery('session-a');
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-a', activeRunId: 'run-a' });
    state = reduceRunRecovery(state, { type: 'select', sessionId: 'session-b' });
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-b', activeRunId: 'run-b' });
    state = reduceRunRecovery(state, { type: 'stop-result', sessionId: 'session-a', runId: 'run-a', outcome: 'stopping' });
    expect(state).toMatchObject({ sessionId: 'session-b', runId: 'run-b', status: 'running' });
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-b' });
    expect(state).toMatchObject({ runId: null, status: 'idle' });
  });

  // case: S-365.6
  it.each(['not_found', 'already_completed'] as const)('reports %s stop without claiming success', (outcome) => {
    let state = initialRunRecovery('session-a');
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-a', activeRunId: 'run-a' });
    state = reduceRunRecovery(state, { type: 'stop-result', sessionId: 'session-a', runId: 'run-a', outcome });
    expect(state).toMatchObject({ runId: null, status: 'idle', stopOutcome: outcome });
  });

  // case: S-365.3
  it('keeps the run owned until stop settles', () => {
    let state = initialRunRecovery('session-a');
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-a', activeRunId: 'run-a' });
    state = reduceRunRecovery(state, { type: 'stop-result', sessionId: 'session-a', runId: 'run-a', outcome: 'stopping' });
    expect(state).toMatchObject({ runId: 'run-a', status: 'stopping' });
    state = reduceRunRecovery(state, { type: 'finished', sessionId: 'session-a', runId: 'run-a', success: false, stopped: true });
    expect(state).toMatchObject({ runId: null, status: 'stopped' });
  });

  // case: S-365.5
  it('marks interrupted snapshots without starting a run', () => {
    const state = reduceRunRecovery(initialRunRecovery('session-a'), {
      type: 'snapshot', sessionId: 'session-a', recoveryStatus: 'interrupted',
    });
    expect(state).toMatchObject({ runId: null, status: 'interrupted' });
  });

  // case: S-365.4
  it('ignores a previous run completion when a new run is active', () => {
    let state = initialRunRecovery('session-a');
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-a', activeRunId: 'run-b' });
    state = reduceRunRecovery(state, { type: 'finished', sessionId: 'session-a', runId: 'run-a', success: false });
    expect(state).toMatchObject({ runId: 'run-b', status: 'running' });
    state = reduceRunRecovery(state, { type: 'finished', sessionId: 'session-a', runId: 'run-b', success: false });
    expect(state).toMatchObject({ runId: null, status: 'failed' });
    state = reduceRunRecovery(state, { type: 'snapshot', sessionId: 'session-a', activeRunId: 'run-b' });
    expect(state).toMatchObject({ runId: null, status: 'failed' });
  });
});
