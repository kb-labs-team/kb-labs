export interface PendingMessage {
  id: string;
  text: string;
}

export interface QueueState {
  sessionId: string | null;
  queueRevision: number;
  pendingMessages: PendingMessage[];
}

export function initialQueue(sessionId: string | null): QueueState {
  return { sessionId, queueRevision: -1, pendingMessages: [] };
}

export function updateQueue(
  state: QueueState,
  update: { sessionId: string; queueRevision: number; pendingMessages: PendingMessage[] },
): QueueState {
  if (state.sessionId !== update.sessionId || update.queueRevision < state.queueRevision) { return state; }
  return { ...state, queueRevision: update.queueRevision, pendingMessages: update.pendingMessages };
}

export interface CorrectionState {
  correctionId: string;
  status: 'routed' | 'applied' | 'rejected';
}

export function updateCorrection(
  state: CorrectionState | undefined,
  update: CorrectionState,
): CorrectionState {
  if (state?.correctionId === update.correctionId && state.status !== 'routed') { return state; }
  return update;
}
