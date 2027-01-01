/**
 * @module @kb-labs/core-resource-broker/wrappers
 * Queued adapter wrappers.
 */

export {
  QueuedLLM,
  createQueuedLLM,
  type BeforeUpstreamAttempt,
  type QueuedLLMOptions,
  type QueuedLLMToolCallOptions,
} from './queued-llm.js';

export {
  QueuedEmbeddings,
  createQueuedEmbeddings,
  type QueuedEmbeddingsOptions,
} from './queued-embeddings.js';

export {
  QueuedVectorStore,
  createQueuedVectorStore,
  type QueuedVectorStoreOptions,
} from './queued-vector-store.js';

export {
  QueuedNotifierChannel,
  createQueuedNotifierChannel,
} from './queued-notifier-channel.js';
