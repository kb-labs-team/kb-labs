import { expect, it, vi } from 'vitest';
import { ContextFilterMiddleware } from '../../src/core/middleware/builtin/context-filter-middleware.js';
import { makeLLMCtx, makeRunCtx } from '../../src/sdk/testing.js';
import { createEventBus } from '../../src/core/execution/event-bus-impl.js';

const complete = vi.hoisted(() => vi.fn(async (_prompt: string) => ({ content: 'Prior decision' })));
vi.mock('@kb-labs/sdk', () => ({ useLLM: () => ({ complete }) }));

// case: S-472.5
it('retains a stable compaction boundary and includes prior decisions in the next batch', async () => {
  const mw = new ContextFilterMiddleware({ enableCompaction: true, slidingWindowSize: 10 });
  const ctx = makeLLMCtx(makeRunCtx({ eventBus: createEventBus() }));
  const messages = Array.from({ length: 16 }, (_, i) => ({ role: 'assistant' as const, content: 'Step ' + i }));
  for (let n = 11; n <= 16; n++) {
    const patch = await mw.beforeLLMCall({ ...ctx, messages: [{ role: 'user', content: 'Original request' }, ...messages.slice(0, n)] });
    expect(patch?.messages?.[0]?.content).toBe('Original request');
    expect(patch?.messages?.at(-1)?.content).toBe('Step ' + (n - 1));
  }
  expect(complete).toHaveBeenCalledTimes(2);
  expect(complete.mock.calls[1]?.[0]).toContain('Prior decision');
  expect(complete.mock.calls[1]?.[0]).not.toContain('Step 0');
  messages[0] = { role: 'assistant', content: 'Correction' };
  await mw.beforeLLMCall({ ...ctx, messages: [{ role: 'user', content: 'Original request' }, ...messages] });
  expect(complete).toHaveBeenCalledTimes(3);
  expect(complete.mock.calls[2]?.[0]).toContain('Correction');
});

// case: S-472.6
it('does not compact merely because a short conversation has many rounds', async () => {
  complete.mockClear();
  const mw = new ContextFilterMiddleware({ enableCompaction: true, slidingWindowSize: 10, compactionThreshold: 1000 });
  const ctx = makeLLMCtx(makeRunCtx({ eventBus: createEventBus() }));
  ctx.messages = [{ role: 'user', content: 'Keep my request' },
    ...Array.from({ length: 14 }, (_, i) => ({ role: 'assistant' as const, content: 'Step ' + i }))];
  expect(await mw.beforeLLMCall(ctx)).toBeUndefined();
  expect(complete).not.toHaveBeenCalled();
  ctx.messages.push({ role: 'tool', content: 'Result'.repeat(1000) });
  const patch = await mw.beforeLLMCall(ctx);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(patch?.messages?.at(-1)?.content).toBe('Result'.repeat(1000));
});
