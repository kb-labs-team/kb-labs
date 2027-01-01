/**
 * @module @kb-labs/core-ipc/proxy
 *
 * Proxy adapters for cross-process platform service access.
 */

export { RemoteAdapter } from './remote-adapter.js';
export { CacheProxy } from './cache-proxy.js';
export { LLMProxy, createLLMProxy, extractCanonicalUsage, type LLMProxyOptions, type LLMUsageListener } from './llm-proxy.js';
export { EmbeddingsProxy } from './embeddings-proxy.js';
export { VectorStoreProxy } from './vector-store-proxy.js';
export { StorageProxy } from './storage-proxy.js';
export { DocumentDatabaseProxy } from './document-database-proxy.js';
export { KVStoreProxy } from './kv-store-proxy.js';
export { ConfigProxy, createConfigProxy } from './config-proxy.js';
export { EventBusProxy } from './event-bus-proxy.js';
export { InvokeProxy, createInvokeProxy } from './invoke-proxy.js';
export { LoggerProxy, createLoggerProxy } from './logger-proxy.js';
export { NotifierProxy, createNotifierProxy } from './notifier-proxy.js';
export { QuotasHostProxy, createQuotasHostProxy } from './quotas-host-proxy.js';
export { ProcessExecutorProxy } from './process-executor-proxy.js';
export { McpProxy } from './mcp-proxy.js';
export { createProxyPlatform, type CreateProxyPlatformOptions } from './create-proxy-platform.js';
