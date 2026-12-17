import { expect, it, vi } from 'vitest';
import { makeToolExecCtx } from '../../src/sdk/testing.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';
import { ObservabilityMiddleware } from '../../src/core/middleware/builtin/observability-middleware.js';
import { TurnAssembler } from '../../src/core/planning/turn-assembler.js';
import type { RunContext } from '../../src/sdk/index.js';
import type { AgentEvent } from '../../src/contracts/index.js';

// case: S-364.29
it('keeps parallel tool results associated with their invocation', () => {
  const events: AgentEvent[] = [];
  const run = { eventBus: createEventBus(), iteration: 1, tools: [], meta: { get: () => undefined } } as unknown as RunContext;
  const observer = new ObservabilityMiddleware('agent', undefined, 'session', e => events.push(e));
  observer.onStart(run);
  const first = makeToolExecCtx(run, { toolName: 'grep_search', toolCallId: 'first', input: { pattern: 'one' } });
  const second = { ...first, toolCallId: 'second', input: { pattern: 'two' } };
  const clock = vi.spyOn(Date, 'now');
  clock.mockReturnValue(1000);
  observer.beforeToolExec(first);
  clock.mockReturnValue(1100);
  observer.beforeToolExec(second);
  clock.mockReturnValue(1200);
  observer.afterToolExec(second, { toolCallId: 'second', success: false, output: 'failure' });
  clock.mockReturnValue(2200);
  observer.afterToolExec(first, { toolCallId: 'first', success: true, output: 'result' });
  clock.mockRestore();
  expect(events.filter(e => e.type === 'tool:end').map(e => e.data.durationMs)).toEqual([100, 1200]);
  expect(events.filter(e => e.type === 'tool:end').map(e => e.toolCallId)).toEqual(['second', 'first']);
  const assembler = new TurnAssembler();
  for (const event of events) { assembler.processEvent(event); }
  const steps = assembler.peekTurn('turn-agent')?.steps.filter(s => s.type === 'tool_use');
  expect(steps).toMatchObject([
    { toolCallId: 'first', input: { pattern: 'one' }, output: 'result', success: true },
    { toolCallId: 'second', input: { pattern: 'two' }, output: 'failure', success: false },
  ]);
});
