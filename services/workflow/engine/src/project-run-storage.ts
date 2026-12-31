import { requireWorkflowProjectId } from './project-scoped-cache.js'

export function workflowProjectStoragePrefix(projectId: string): string {
  const encodedProjectId = Buffer.from(
    requireWorkflowProjectId(projectId),
    'utf8',
  ).toString('hex')
  return `workflow/projects/project-${encodedProjectId}/`
}

export function workflowProjectRunPrefix(projectId: string): string {
  return `${workflowProjectStoragePrefix(projectId)}runs/`
}

export function workflowProjectSnapshotPrefix(projectId: string): string {
  return `${workflowProjectStoragePrefix(projectId)}snapshots/`
}

export function workflowSnapshotPath(projectId: string, runId: string): string {
  if (!isSafeWorkflowRunId(runId)) {
    throw new Error(`Invalid workflow run ID: ${runId}`)
  }
  return `${workflowProjectSnapshotPrefix(projectId)}${runId}.json`
}

export function workflowProjectDeadLetterPrefix(projectId: string): string {
  return `${workflowProjectStoragePrefix(projectId)}dlq/`
}

export function workflowDeadLetterPath(projectId: string, identityHash: string): string {
  if (!/^[a-f0-9]{32}$/.test(identityHash)) {
    throw new Error(`Invalid workflow dead-letter identity hash: ${identityHash}`)
  }
  return `${workflowProjectDeadLetterPrefix(projectId)}${identityHash}.json`
}

export function workflowLegacyHistoryMigrationDecisionPath(
  projectId: string,
  runId: string,
): string {
  if (!isSafeWorkflowRunId(runId)) {
    throw new Error(`Invalid workflow run ID: ${runId}`)
  }
  return `${workflowProjectStoragePrefix(projectId)}migrations/legacy-history-v1/${runId}.json`
}

export function workflowRunRecordPath(
  projectId: string,
  runId: string,
): string {
  if (!isSafeWorkflowRunId(runId)) {
    throw new Error(`Invalid workflow run ID: ${runId}`)
  }
  return `${workflowProjectRunPrefix(projectId)}${runId}.json`
}

export function isSafeWorkflowRunId(runId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(runId)
}
