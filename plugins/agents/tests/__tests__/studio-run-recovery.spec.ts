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

  // case: S-468.11
  it.each([
    [true, false, 'completed'], [false, false, 'failed'], [false, true, 'stopped'],
  ] as const)('settles only the interrupted owner (success=%s, stopped=%s)', (success, stopped, status) => {
    const sessionId = 'session-a';
    const snapshot = { type: 'snapshot', sessionId, recoveryStatus: 'interrupted', interruptedRunId: 'b' } as const;
    const state = reduceRunRecovery(initialRunRecovery(sessionId), snapshot);
    const finish = { type: 'finished', sessionId, runId: 'b', success, stopped } as const;
    expect(state.runId).toBeNull();
    expect(reduceRunRecovery(state, { ...finish, runId: 'a' })).toBe(state);
    expect(reduceRunRecovery(state, { ...finish, sessionId: 'other' })).toBe(state);
    const done = reduceRunRecovery(state, finish);
    expect(done).toMatchObject({ status, terminalRunId: 'b', runId: null });
    expect(reduceRunRecovery(done, snapshot)).toBe(done);
    expect(reduceRunRecovery(done, finish)).toBe(done);
    const newer = reduceRunRecovery(state, { type: 'started', sessionId, runId: 'c' });
    expect(reduceRunRecovery(newer, finish)).toBe(newer);
  });

  // case: S-468.11
  it('retains a known owner across legacy snapshots without guessing on cold connect', () => {
    const sessionId = 'a';
    const initial = initialRunRecovery(sessionId);
    const started = reduceRunRecovery(initial, { type: 'started', sessionId, runId: 'r' });
    const snapshot = { type: 'snapshot', sessionId, recoveryStatus: 'interrupted' } as const;
    const finish = { type: 'finished', sessionId, runId: 'r', success: true } as const;
    const interrupted = reduceRunRecovery(started, snapshot);
    expect(reduceRunRecovery(reduceRunRecovery(interrupted, snapshot), finish).status).toBe('completed');
    expect(reduceRunRecovery(reduceRunRecovery(initial, snapshot), finish).status).toBe('interrupted');
  });
});
