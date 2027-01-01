/**
 * @module @kb-labs/core-platform/quotas
 *
 * Barrel exports for ADR-0075 (Rev 10) hierarchical adapter quotas,
 * authoritative `femto_usd` ledger, alerts, and SaaS metering seam.
 */

export * from './types.js';
export * from './errors.js';
export * from './femto-math.js';
export * from './scope-keys.js';
export * from './presets.js';
export * from './pricing-catalog.js';
export * from './ledger-engine.js';
export {
  resolveLlmFemtoRates,
  resolveEmbeddingFemtoRate,
  type ResolvedLlmFemtoRates,
  type ResolvedEmbeddingFemtoRate,
} from '../usage-pricing.js';
