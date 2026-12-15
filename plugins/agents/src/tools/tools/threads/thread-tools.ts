import type { Tool } from '../../types.js';
import type { ProjectThreadService } from './thread-service.js';

const threadId = { type: 'string', description: 'Project thread ID. Use current for inspection of this thread.' };
const limit = { type: 'integer', description: 'Maximum number of results in this page.' };
const cursor = { type: 'string', description: 'Continuation returned by the previous page.' };

export function createThreadTools(service: ProjectThreadService): Tool[] {
  const define = (
    name: string, description: string, properties: Record<string, unknown>, required: string[],
    operation: (input: Record<string, unknown>) => Promise<unknown>,
  ): Tool => ({
    definition: { type: 'function', function: { name, description,
      parameters: { type: 'object', properties: structuredClone(properties), required } } },
    executor: async input => {
      try {
        const unexpected = Object.keys(input).filter(key => !(key in properties));
        if (unexpected.length) { throw new Error('Unsupported arguments: ' + unexpected.join(', ')); }
        return { success: true, output: JSON.stringify(await operation(input)) };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  });
  return [
    define('thread_list', 'List project threads by optional name. Follow nextCursor for more results.',
      { name: { type: 'string', description: 'Case-insensitive name filter.' }, limit, cursor }, [], input => service.list(input)),
    define('thread_info', 'Inspect a thread and its request context timeline without reading messages or starting work. Use current or a thread ID.',
      { threadId, limit, cursor, detail: { type: 'string', enum: ['summary', 'sources'], description: 'Include safe source aggregates.' } }, ['threadId'], input => service.info(input)),
    define('thread_read', 'Read a bounded page of conversation turns from a project thread.',
      { threadId, limit, cursor }, ['threadId'], input => service.read(input)),
    ...(service.canSend ? [define('thread_send', 'Send an ordinary message to an explicit project thread. This can start a turn and incur model usage. A busy target queues it. Reuse the same key only when retrying the same message.',
      { threadId, message: { type: 'string', description: 'Message to send.' },
        idempotencyKey: { type: 'string', description: 'Unique key for this delivery, reused on retry.' } },
      ['threadId', 'message', 'idempotencyKey'], input => service.send(input))] : []),
    define('thread_compact', 'Propose a summary for review. Does not apply it or start the target thread.',
      { threadId, instructions: { type: 'string', description: 'Optional summary instructions.' } },
      ['threadId'], input => service.compact(input)),
  ];
}
