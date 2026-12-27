/**
 * @module @kb-labs/marketplace-npm
 * pnpm-based PackageSource for KB Labs marketplace.
 */

export {
  DEFAULT_QUARANTINE_MIN_RELEASE_AGE_MINUTES,
  NpmPackageSource,
  PackageInstallError,
  PackageMetadataError,
  PlatformArtifactPinsError,
  evaluateQuarantinePolicy,
  extractTarballSafely,
  projectPackageManagerDiagnostics,
  resolveQuarantineMode,
} from './npm-source.js';
export type {
  NpmPackageSourceOptions,
  PackageManagerDiagnostic,
  QuarantineDecision,
  QuarantinePolicy,
  QuarantinePolicyMode,
  QuarantineWarningEvent,
} from './npm-source.js';
export { RegistryPackageSource, RegistryPackageError } from './registry-source.js';
export type { RegistrySourceOptions } from './registry-source.js';
export { CompositeRegistryCatalog, RegistryCatalogClient, RegistryCatalogClientError } from './registry-catalog-client.js';
export type { RegistryCatalogClientOptions } from './registry-catalog-client.js';
export { registryEndpointUrl } from './registry-url.js';
