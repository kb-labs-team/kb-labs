import type { LLMMessage } from '@kb-labs/sdk';
import type { LLMCtx, LLMCallPatch } from '../../../sdk/index.js';

// Progress runs after working memory. Associate advisory text with that exact
// request object only. Invalidated checkpoints release their reminders too.
const reminders = new WeakMap<LLMMessage, LLMMessage>();

export function appendReminder(ctx: LLMCtx, content: string): LLMCallPatch {
  const reminder: LLMMessage = { role: 'user', content };
  const last = ctx.messages.at(-1);
  if (last?.role === 'user') {reminders.set(last, reminder);}
  return { messages: [...ctx.messages, reminder] };
}

export function checkpointReminder(checkpoint: LLMMessage): LLMMessage | undefined {
  return reminders.get(checkpoint);
}
