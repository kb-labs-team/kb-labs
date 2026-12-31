/**
 * @module @kb-labs/marketplace-core
 * Unified marketplace service for KB Labs platform.
 */

export {
  MarketplaceService,
  AdapterScopeError,
  InvalidEntityError,
  MarketplaceConflictError,
  MarketplaceInstallRollbackError,
  MarketplaceBootstrapInstallError,
  MarketplaceVersionError,
  PackageClassificationError,
  loadAdapterManifestStatic,
  loadContainedPluginManifest,
  mergeScopedEntries,
  readContainedJsonStrict,
} from './marketplace-service.js';
export type {
  ContainedPluginManifestResult,
  MarketplaceServiceOptions,
  RegistryInstallOptions,
  RegistryInstallPreCommitContext,
} from './marketplace-service.js';
export { ScopeResolutionError, resolveScopeRoot, resolveQueryRoots } from './scope.js';
export type { ServiceRoots } from './scope.js';

export {
  readManifestCache,
  writeManifestCache,
  createEmptyManifestCache,
  setCacheEntry,
  removeCacheEntry,
} from './manifest-cache.js';

export { PluginStrategy, AdapterManifestLoadError, AdapterStrategy } from './strategies/index.js';
