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

// case: S-370.50
// case: S-370.65
it('does not reassert an earlier assignment after a correction in the live history or summary', async () => {
  const original = 'Route A, dock 04. Reply OK';
  let state = createKernelState({ sessionId: 'continued', workingDir: '/tmp/project', mode: 'assistant', task: original });
  state = summarizeAssistantTurn(state, 'ACK-8');
  state = recordRunHandoff(state, {runId: 'r1', mode: 'assistant', createdAt: '2026-12-15T00:00:00Z', summary: 'ACK-8'});
  state = {...state, currentTask: 'Current route?', constraints: ['Preserve leading zeros']};
  for (const history of [
    [{role: 'user' as const, content: original}, {role: 'user' as const, content: 'Correction: route B, dock 08'}],
    [{role: 'user' as const, metadata: {contextKind: 'conversation-summary'}, content: 'Older assignment'}],
    [{role: 'system' as const, content: 'Conversation summary:\nActive: route B, dock 08'}],
  ]) {
    const guidance = await projectKernelPrompt(state, [...history,
      {role: 'assistant', content: 'ACK-8'}, {role: 'user', content: state.currentTask}], []);
    expect(guidance).not.toContain(original);
    expect(guidance).not.toContain('ACK-8');
    expect(guidance).toContain('Preserve leading zeros');
  }
  expect(state.objective).toBe(original);
  expect(await projectKernelPrompt(state, [], [])).toContain(original);
});

// case: S-370.52
it('keeps the system prefix stable when a live answer already covers the activity rollup', async () => {
  const render = async (answer: string, lastVisible: string) => {
    let state = createKernelState({ sessionId: 'continued', workingDir: '/tmp/project', mode: 'assistant', task: 'hello' });
    state = recordRunHandoff(state, {runId: 'r1', mode: 'assistant', createdAt: '2026-12-15T00:00:00Z', summary: answer});
    state = {...state, rollup: {generatedAt: state.updatedAt, turnCount: 6, toolCallCount: 3,
      completedActionCount: 0, prunedEvidenceCount: 0,
      summary: 'Session activity: 6 turns, 3 tool calls. Narrative summary: Latest outcome: ' + answer}};
    return projectKernelPrompt(state, [{role: 'user', content: 'hello'}, {role: 'assistant', content: lastVisible}], []);
  };
  expect(await render('ACK-1', 'ACK-1')).toBe(await render('ACK-2', 'ACK-2'));
  expect(await render('different handoff', 'ACK-2')).toContain('different handoff');
});

// case: S-370.53
it('preserves independent rollup content before a repeated final answer', async () => {
  const kernel = createKernelState({ sessionId: 'continued', workingDir: '/tmp/project', mode: 'assistant', task: 'hello' });
  const state = recordRunHandoff(kernel, {runId: 'r1', mode: 'assistant', createdAt: kernel.updatedAt, summary: 'OK'});
  const render = (text: string) => projectKernelPrompt({...state, rollup: {
    generatedAt: state.updatedAt, turnCount: 6, toolCallCount: 3, completedActionCount: 0, prunedEvidenceCount: 0,
    summary: 'Session activity: 6 turns, 3 tool calls. Narrative summary: ' + text + 'Latest outcome: OK',
  }}, [{role: 'assistant', content: 'OK'}], []);
  expect(await render('Keep the original file. ')).toContain('Keep the original file.');
  expect(await render('Long session in progress with 6 turns and 3 tool calls. ')).not.toContain('Session activity:');
});

// case: S-370.67
it('keeps rollup evidence without promoting a superseded assistant answer', async () => {
  const kernel = createKernelState({sessionId: 'continued', workingDir: '/tmp/project', mode: 'assistant', task: 'hello'});
  const render = async (outcome: string) => {
    const summary = 'Session activity: 8 turns, 6 tool calls. Recent evidence anchors: fs_read (current.txt). Narrative summary: Keep the signed copy. Latest outcome: ' + outcome;
    const state = {...kernel, rollup: {summary, generatedAt: kernel.updatedAt, turnCount: 8, toolCallCount: 6, completedActionCount: 0, prunedEvidenceCount: 0}};
    const prompt = await projectKernelPrompt(state, [
      {role: 'assistant', content: 'previous-value'}, {role: 'user', content: 'Change to current-value'},
    ], []);
    expect(state.rollup.summary).toBe(summary);
    return prompt;
  };
  const duplicate = await render('previous-value');
  expect(duplicate).not.toContain('previous-value');
  expect(duplicate).toContain('current.txt');
  expect(duplicate).toContain('Keep the signed copy');
  expect(await render('Separate information')).toContain('Separate information');
});
