import { createHash } from 'node:crypto'

export function workflowDeadLetterIdentity(runId: string, jobId: string): string {
  return createHash('sha256').update(JSON.stringify([runId, jobId])).digest('hex').slice(0, 32)
}

export function workflowDeadLetterCacheKey(runId: string, jobId: string): string {
  return `workflow:dlq:${workflowDeadLetterIdentity(runId, jobId)}`
}
