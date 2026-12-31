import { describe, expect, it } from 'vitest';
import type { LLMMessage } from '@kb-labs/sdk';
import { appendReminder, checkpointReminder } from '../../src/core/middleware/builtin/checkpoint-reminders.js';
import { makeLLMCtx } from '../../src/sdk/testing.js';

describe('checkpoint-reminders', () => {
  it('appends a user reminder and associates it with the exact last user message object', () => {
    const lastUser: LLMMessage = { role: 'user', content: 'checkpoint' };
    const ctx = makeLLMCtx(undefined, { messages: [lastUser] });

    const patch = appendReminder(ctx, 'Check verification before reporting.');

    expect(patch.messages).toEqual([
      lastUser,
      { role: 'user', content: 'Check verification before reporting.' },
    ]);
    expect(ctx.messages).toHaveLength(1);
    expect(checkpointReminder(lastUser)).toEqual({
      role: 'user',
      content: 'Check verification before reporting.',
    });

    const copy: LLMMessage = { role: 'user', content: 'checkpoint' };
    expect(checkpointReminder(copy)).toBeUndefined();
  });

  it('does not associate reminder when the last message is not a user message', () => {
    const assistantMsg: LLMMessage = { role: 'assistant', content: 'working' };
    const ctx = makeLLMCtx(undefined, { messages: [assistantMsg] });

    const patch = appendReminder(ctx, 'Keep going');

    expect(patch.messages).toHaveLength(2);
    expect(patch.messages?.[1]).toEqual({ role: 'user', content: 'Keep going' });
    expect(checkpointReminder(assistantMsg)).toBeUndefined();
  });

  it('handles an empty messages list without throwing', () => {
    const ctx = makeLLMCtx(undefined, { messages: [] });

    const patch = appendReminder(ctx, 'First reminder');

    expect(patch.messages).toEqual([{ role: 'user', content: 'First reminder' }]);
  });

  it('overwrites an earlier reminder for the same checkpoint object', () => {
    const lastUser: LLMMessage = { role: 'user', content: 'checkpoint' };
    const ctx = makeLLMCtx(undefined, { messages: [lastUser] });

    appendReminder(ctx, 'First');
    appendReminder(ctx, 'Second');

    expect(checkpointReminder(lastUser)).toEqual({ role: 'user', content: 'Second' });
  });
});
