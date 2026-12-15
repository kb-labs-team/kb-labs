const timestamp = '2026-12-15T10:00:00Z';
const base = { startedAt: timestamp, completedAt: timestamp, status: 'completed' };
const text = (id: string, role: string, content: string) => ({ id, type: 'text', timestamp, role, content });

export const transcriptUserText = 'Review the recent changes and explain the risks.';
export const transcriptAnswer = '## Review summary\n\nThe changes improve **project isolation**.\n\n- Preserve the active session.\n- Check the error handling.\n\n' + 'Long content remains readable and wraps within the conversation. '.repeat(16);
export const transcriptTurns = [
  { ...base, id: 'transcript-user', type: 'user', sequence: 1, metadata: { agentId: 'user' }, steps: [text('user-text', 'user', transcriptUserText)] },
  { ...base, id: 'transcript-report', type: 'assistant', sequence: 2, metadata: { agentId: 'orchestrator', agentName: 'Verbose Agent Name', model: { tier: 'large', effort: 'default', model: 'test-model-42', reason: 'routing reason' } }, steps: [
    { id: 'report', type: 'tool_use', timestamp, toolName: 'report', input: { answer: transcriptAnswer }, status: 'done' },
  ] },
  { ...base, id: 'transcript-tools', type: 'assistant', sequence: 3, status: 'streaming', completedAt: null, metadata: { agentId: 'orchestrator' }, steps: [
    { id: 'read', type: 'tool_use', timestamp, toolName: 'fs:read', input: { path: 'src/example.ts' }, status: 'done' },
    { id: 'search', type: 'tool_use', timestamp, toolName: 'search', input: { query: 'session' }, status: 'pending' },
    { id: 'failed', type: 'tool_use', timestamp, toolName: 'fs:write', input: { path: 'src/failed.ts' }, status: 'error', error: 'Permission denied' },
  ] },
  { ...base, id: 'transcript-failed', type: 'assistant', sequence: 4, status: 'failed', metadata: { agentId: 'orchestrator' }, error: { code: 'LLM_ERROR', message: 'LLM call failed: Circular reference detected' }, steps: [] },
];
