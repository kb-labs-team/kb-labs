/**
 * Platform module — adapter pipeline and governance.
 */

export {
  computeAllowedIpcAdapters,
  createHostGovernedIpcPlatform,
  type HostGovernedIpcPlatform,
} from './host-ipc-governance.js';
export {
  assemblePlatform,
  applyPluginGovernance,
  applyPluginGovernance as applyGovernance,
  getPlatformQuotaEngine,
  setPlatformQuotaEngine,
  getPlatformQuotaMetadata,
  setPlatformQuotaMetadata,
  type PlatformQuotaMetadata,
} from './pipeline.js';
export { makeAssemblyHook } from './assembly-hook.js';
export type { PlatformConfig, LoadedMiddleware } from './pipeline.js';
export { ADAPTER_REGISTRY, ADAPTER_REGISTRY_KEYS } from './adapter-registry.js';
export type { AdapterRegistryKey } from './adapter-registry.js';
export {
  PIPELINE_SLOTS,
  SLOT_ORDER,
  validateMiddlewareDecl,
} from './pipeline-slots.js';
export type { SlotName, SlotDef, SystemStageName, AdapterMiddlewareDecl } from './pipeline-slots.js';
export type { AdapterMiddlewareFn, MiddlewareContext, AdapterLifecycle, GovernanceDef, IPCDef, AdapterDescriptor } from './middleware.js';
export {
  normalizeExecutionScope,
  encodeScopeSegment,
  formatCacheScopePrefix,
  formatStorageScopePrefix,
  encodeSqlIdentifierToken,
} from './execution-scope.js';
export type { ExecutionScope, ExecutionScopeInput } from './execution-scope.js';
export {
  resolveBillingContext,
  deriveChildBillingContext,
  type ResolveBillingContextInput,
  type DeriveChildBillingContextOverrides,
} from './billing-context.js';
export {
  DEFAULT_EVENT_BUS_MAX_PAYLOAD_BYTES,
  DEFAULT_EVENT_BUS_PUBLISHES_PER_MIN,
  DEFAULT_CACHE_MAX_VALUE_BYTES,
  DEFAULT_FS_MAX_SINGLE_WRITE_BYTES,
  DEFAULT_FS_RUN_WRITE_BYTES,
  DEFAULT_EMBEDDINGS_MAX_BATCH_ITEMS,
  DEFAULT_VECTOR_STORE_MAX_UPSERT_BATCH,
  DEFAULT_STORAGE_MAX_OBJECT_BYTES,
  DEFAULT_DOCUMENT_MAX_DOC_BYTES,
  DEFAULT_KV_MAX_VALUE_BYTES,
  QUOTAS_IPC_DESCRIPTOR,
  measureCanonicalJsonBytes,
  createHostQuotasClient,
  createQuotaExecutionHandle,
  enforceByteLimit,
  enforceBatchItemLimit,
  enforceBurstLimit,
  runWithQuotaReservation,
  runWithNotifierQuota,
  QuotaByteCountingTransform,
  inspectLlmModelAllowlist,
  assertAllowedModel,
  wrapLlmWithQuota,
  type QuotaExecutionHandle,
  type QuotaLLMOptions,
  type ImmutableLLMExecutionBinding,
} from './quota-binding.js';
export {
  wrapDocumentDatabase,
  wrapKVStore,
  validateDatabaseGrants,
} from './database-governance.js';
export type { ManifestForGrantValidation, DatabaseQuotaOptions } from './database-governance.js';
