import path from 'node:path';
import type { SpawnAgentRequest, TaskResult } from '../../contracts/index.js';

/** Check a delegated report against the requested, recorded file changes. */
export function evaluateDelegatedOutcome(
  request: SpawnAgentRequest,
  result: Pick<TaskResult, 'success' | 'reportOutcome' | 'filesCreated' | 'filesModified' | 'error'>,
  workingDir: string,
): { success: boolean; error?: string } {
  if (!result.success) { return { success: false, error: result.error ?? 'Child execution failed' }; }
  if (result.reportOutcome !== 'completed') {
    return { success: false, error: result.reportOutcome
      ? 'Child reported ' + result.reportOutcome
      : 'Child did not provide an explicit outcome' };
  }
  const changed = new Set([...result.filesCreated, ...result.filesModified].map(file => path.resolve(workingDir, file)));
  const missing = (request.requiredArtifacts ?? []).filter(file => !changed.has(path.resolve(workingDir, file)));
  if (missing.length) {
    return { success: false, error: 'Required artifacts were not changed: ' + missing.join(', ') };
  }
  return { success: true };
}
