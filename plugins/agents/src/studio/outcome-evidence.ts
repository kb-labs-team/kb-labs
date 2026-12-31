import { createHash } from 'node:crypto';

export interface CompletedTurnEvidence {
  readonly outcomeId: string;
  readonly projectId: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId: string;
  readonly turnSequence: number;
  readonly evaluatorId: string;
  readonly artifactPath: string;
  readonly artifactDigest: string;
  readonly workspaceMode: 'local' | 'worktree';
  readonly completedAt: string;
}

/**
 * Computes a deterministic outcome ID per ADR-0073 §5 (`S-480.1`, `S-468.11`).
 */
export function computeOutcomeId(parts: {
  projectId: string;
  sessionId: string;
  turnId: string;
  evaluatorId: string;
  artifactPath: string;
  artifactDigest: string;
}): string {
  const canonical = [
    parts.projectId,
    parts.sessionId,
    parts.turnId,
    parts.evaluatorId,
    parts.artifactPath,
    parts.artifactDigest,
  ].join('\0');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

/**
 * Monotonic reconciliation guard (`S-468.11`, `S-480.6`): an older turn/run
 * event can never overwrite a newer terminal outcome for the same session.
 */
export function shouldApplyOutcome(
  current: CompletedTurnEvidence | undefined,
  incoming: CompletedTurnEvidence,
): boolean {
  if (!current) { return true; }
  if (incoming.sessionId !== current.sessionId) { return false; }
  if (incoming.turnSequence > current.turnSequence) { return true; }
  if (incoming.turnSequence < current.turnSequence) { return false; }
  return incoming.completedAt.localeCompare(current.completedAt) >= 0;
}
