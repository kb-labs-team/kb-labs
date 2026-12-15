export { KBPlatform } from './client.js';
export type {
  KBPlatformOptions,
  LLMOptions,
  LLMResponse,
  LLMToolCallResponse,
  TelemetryEvent,
} from './types.js';
export type { UxResult } from '@kb-labs/core-platform/ux-result';
export { LLMProxy } from './adapters/llm.js';
export { CacheProxy } from './adapters/cache.js';
export { VectorStoreProxy } from './adapters/vector-store.js';
export { AnalyticsProxy } from './adapters/analytics.js';

export * from './adapters/activity.js';
export type { ActivityRecord, ActivityEvent, ActivityInteraction, ActivityAction, ActivityActionDescriptor, ActivityFilters, ActivityReference, ActivitySnapshot, ActivityReadResult, ActivityChangesResult, ActivityNotification, ActivityReceipt } from '@kb-labs/core-platform';
