import { describe, expect, it } from 'vitest';
import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import type { AgentEvent } from '../../src/contracts/index.js';

describe('failed assistant turns', () => {
  // case: S-471.8
  it.each([undefined, 'report_blocked', 'validation_failed', 'abort_signal'])('honors negative terminal status (%s)', async stopReason => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    await assembler.processEventAsync({ ...base, type: 'agent:start', data: {
      task: 'hello', tier: 'default', maxIterations: 1, toolCount: 1,
    } } as AgentEvent, async () => 1);
    const turn = await assembler.processEventAsync({ ...base, type: 'agent:end', data: {
      success: false, stopReason, summary: 'Missing required artifact',
      iterations: 1, tokensUsed: 0, durationMs: 1, filesCreated: [], filesModified: [],
    } } as AgentEvent, async () => 1);
    expect(turn?.status).toBe(stopReason === 'abort_signal' ? 'cancelled' : 'failed');
    if (stopReason !== 'abort_signal') { expect(turn?.error?.message).toContain('Missing required artifact'); }
  });

  // case: S-364.17
  it('records an execution failure as a structured failed turn', async () => {
    const assembler = new TurnAssembler();
    const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
    await assembler.processEventAsync({ ...base, type: 'agent:start', data: {
      task: 'hello', tier: 'default', maxIterations: 1, toolCount: 1,
    } } as AgentEvent, async () => 1);
    const turn = await assembler.processEventAsync({ ...base, type: 'agent:end', data: {
      success: false, stopReason: 'error', summary: 'LLM call failed: Circular reference detected',
      iterations: 1, tokensUsed: 0, durationMs: 1, filesCreated: [], filesModified: [],
    } } as AgentEvent, async () => 1);
    expect(turn?.status).toBe('failed');
    expect(turn?.error).toMatchObject({ code: 'AGENT_ERROR', message: 'LLM call failed: Circular reference detected' });
    expect(JSON.parse(JSON.stringify(turn))).toMatchObject({ status: 'failed', steps: [
      { type: 'error', message: 'LLM call failed: Circular reference detected' },
    ] });
  });
});

// case: S-473.16
it.each(['passed', 'pending', 'failed', 'unverified'] as const)('retains the %s check and the independent execution outcome', async status => {
  const assembler = new TurnAssembler();
  const base = { agentId: 'agent', sessionId: 'session', timestamp: '2026-12-15T10:00:00Z' };
  const success = status === 'passed' || status === 'unverified';
  const changeVerification = status === 'unverified' ? {status} : {status, tool: 'check'};
  await assembler.processEventAsync({ ...base, type: 'agent:start', data: {
    task: 'hello', tier: 'default', maxIterations: 1, toolCount: 1,
  } } as AgentEvent, async () => 1);
  const turn = await assembler.processEventAsync({ ...base, type: 'agent:end', data: {
    success, stopReason: success ? 'report_complete' : 'max_iterations', summary: 'Finished',
    iterations: 1, tokensUsed: 0, durationMs: 1, filesCreated: [], filesModified: ['example.txt'], changeVerification,
  } }, async () => 1);
  expect(JSON.parse(JSON.stringify(turn))).toMatchObject({
    status: success ? 'completed' : 'failed', metadata: {changeVerification},
  });
});
