import { describe, expect, it } from 'vitest';
import { createKernelState, summarizeAssistantTurn, recordRunHandoff, projectKernelPrompt } from '../../src/kernel/index.js';

describe('kernel prompt', () => {
  // case: S-370.11
  it('projects identical handoff and working summaries once and retains distinct summaries', async () => {
    let state = createKernelState({ sessionId: 's-prompt', workingDir: '/tmp/project', mode: 'assistant', task: 'continue' });
    state = summarizeAssistantTurn(state, 'Shared summary');
    state = recordRunHandoff(state, { runId: 'r-1', mode: 'assistant', createdAt: '2026-12-15T00:00:00Z', summary: ' Shared summary ' });
    const same = await projectKernelPrompt(state, [], []);
    expect(same.match(/Shared summary/g)).toHaveLength(1);
    state = summarizeAssistantTurn(state, 'Different working summary');
    const distinct = await projectKernelPrompt(state, [], []);
    expect(distinct).toContain('Shared summary');
    expect(distinct).toContain('Different working summary');
  });

});
