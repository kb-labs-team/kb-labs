export type RunStatus = 'idle' | 'running' | 'completed' | 'failed' | 'stopped' | 'stopping' | 'interrupted';
import type { StopResponse } from '../contracts/index.js';

export type StopOutcome = StopResponse['finalStatus'];

export interface RunRecovery {
  sessionId: string | null;
  runId: string | null;
  status: RunStatus;
  terminalRunId?: string;
  interruptedRunId?: string;
  stopOutcome?: StopOutcome;
}

type RunEvent =
  | { type: 'select'; sessionId: string | null }
  | { type: 'starting'; sessionId: string | null }
  | { type: 'started'; sessionId: string; runId: string }
  | { type: 'start-failed'; sessionId: string | null }
  | { type: 'snapshot'; sessionId: string; activeRunId?: string; recoveryStatus?: 'interrupted'; interruptedRunId?: string; runStatus?: 'running' | 'stopping' }
  | { type: 'finished'; sessionId: string; runId: string; success: boolean; stopped?: boolean }
  | { type: 'stop-result'; sessionId: string; runId: string; outcome: StopOutcome };

export function initialRunRecovery(sessionId: string | null): RunRecovery {
  return { sessionId, runId: null, status: 'idle' };
}

export function reduceRunRecovery(state: RunRecovery, event: RunEvent): RunRecovery {
  if (event.type === 'select') { return initialRunRecovery(event.sessionId); }
  if (event.sessionId !== state.sessionId) { return state; }
  switch (event.type) {
    case 'starting':
      return { sessionId: state.sessionId, runId: null, status: 'running' };
    case 'started':
      if (state.runId && state.runId !== event.runId) { return state; }
      if (state.terminalRunId === event.runId) { return state; }
      return { sessionId: state.sessionId, runId: event.runId, status: 'running' };
    case 'start-failed':
      return { sessionId: state.sessionId, runId: null, status: 'failed' };
    case 'snapshot':
      if (event.recoveryStatus === 'interrupted') {
        // Older hosts omit the marker. Only reuse a run already known in this session.
        const interruptedRunId = event.interruptedRunId ?? state.runId ?? state.interruptedRunId;
        if (interruptedRunId && interruptedRunId === state.terminalRunId) { return state; }
        return { sessionId: state.sessionId, runId: null, status: 'interrupted', interruptedRunId };
      }
      if (event.activeRunId && event.activeRunId === state.terminalRunId) { return state; }
      if (!event.activeRunId && state.terminalRunId) { return state; }
      return event.activeRunId
        ? { sessionId: state.sessionId, runId: event.activeRunId, status: event.runStatus ?? 'running' }
        : initialRunRecovery(state.sessionId);
    case 'finished':
      if (state.runId !== event.runId && state.interruptedRunId !== event.runId && !(state.status === 'running' && !state.runId)) { return state; }
      return { sessionId: state.sessionId, runId: null, status: event.stopped ? 'stopped' : event.success ? 'completed' : 'failed', terminalRunId: event.runId };
    case 'stop-result':
      if (state.runId !== event.runId) { return state; }
      if (event.outcome === 'stopping') {
        return { sessionId: state.sessionId, runId: state.runId, status: 'stopping', stopOutcome: event.outcome };
      }
      return { sessionId: state.sessionId, runId: null, status: 'idle',
        terminalRunId: event.runId, stopOutcome: event.outcome };
  }
}
