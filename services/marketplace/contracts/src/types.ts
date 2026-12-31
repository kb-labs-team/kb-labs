/**
 * @module @kb-labs/marketplace-contracts/types
 * Shared types for the KB Labs marketplace ecosystem.
 */

import type { ManifestV3, MarketplaceLockEntry, MarketplaceResolvedIdentity, MarketplaceIdentityResolution, MarketplaceEntry, MarketplaceAdapterEntry } from '@kb-labs/plugin-contracts';
import type { EntityKind, EntitySignature } from '@kb-labs/plugin-contracts';

// ---------------------------------------------------------------------------
// PackageSource — abstraction over where packages come from
// ---------------------------------------------------------------------------

/**
 * A resolved package ready to be installed.
 */
export interface ResolvedPackage extends MarketplaceResolvedIdentity {
  /** How this package was sourced */
  source: 'marketplace' | 'local';
}

/**
 * Metadata about a successfully installed package.
 */
export interface InstalledPackage {
  /** Package identifier */
  id: string;
  /** Installed version */
  version: string;
  /** Absolute path to the installed package root */
  packageRoot: string;
  /** Computed integrity hash */
  integrity: string;
  /** Deterministic whole-package tree SHA-256 SRI hash (`sha256-<base64>`). */
  treeIntegrity?: string;
  /** SHA-256 of the installed archive bytes, when the source provides an archive. */
  artifactSha256?: string;
}

/**
 * Brief listing entry for search results.
 */
export interface PackageListing {
  id: string;
  version: string;
  description?: string;
  primaryKind: EntityKind;
  provides: EntityKind[];
  signature?: EntitySignature;
}

/**
 * Metadata required when publishing a package.
 */
export interface PublishMetadata {
  id: string;
  version: string;
  description?: string;
  primaryKind: EntityKind;
  provides: EntityKind[];
}

/**
 * Result of a publish operation.
 */
export interface PublishResult {
  id: string;
  version: string;
  signature?: EntitySignature;
  publishedAt: string;
}

/**
 * Abstraction over the source of packages.
 *
 * Currently: NpmPackageSource (pnpm add/remove).
 * Future: RegistryPackageSource (KB Labs marketplace registry API).
 *
 * MarketplaceService works through this interface — it never calls
 * pnpm or any other package manager directly.
 */
export interface PackageSource {
  /** Resolve a package spec (e.g., "@scope/pkg@^1.0.0") to installable metadata */
  resolve(spec: string): Promise<ResolvedPackage>;

  /** Install a resolved package into the workspace */
  install(pkg: ResolvedPackage, root: string, opts?: MarketplaceInstallOptions): Promise<InstalledPackage>;

  /** Commit or restore the package-manager mutation after Marketplace validation and lock updates. */
  commitInstall(packageId: string, root: string): Promise<void>;
  rollbackInstall(packageId: string, root: string): Promise<void>;

  /** Remove a package from the workspace */
  remove(packageId: string, root: string): Promise<void>;

  /** Search available packages (optional — not all sources support it) */
  search?(query: string, filter?: { kind?: EntityKind }): Promise<PackageListing[]>;

  /** Publish a package (optional — only registry source supports it) */
  publish?(tarball: Buffer, metadata: PublishMetadata): Promise<PublishResult>;

  /** Return a copy of this source with a per-request share token injected (optional) */
  withShareToken?(token: string): PackageSource;

  /** Auth headers for a resolved artifact URL, scoped by the source implementation to its trusted origin. */
  getArtifactRequestHeaders?(downloadUrl: string): Record<string, string>;
}

export interface MarketplaceInstallOptions {
  dev?: boolean;
  bootstrap?: {
    platformRuntimeCacheRoot: string;
    pnpm: { node: string; script: string; corepackHome: string; offline: boolean; cacheDir: string; storeDir: string };
    sealedArtifacts: Array<{ package: string; version: string; sha256: string }>;
    platformRuntimeArtifacts: Array<{ package: string; version: string; sha256: string; integrity: string }>;
    runtimeDependencies?: MarketplaceBootstrapRuntimeDependency[];
    sha256: string;
    preferCachedArchive?: boolean;
  };
}

export type MarketplaceSourceKind = 'registry' | 'npm';
export type MarketplaceSourceResolution = MarketplaceIdentityResolution;

export interface MarketplaceSource extends PackageSource {
  kind: MarketplaceSourceKind;
  /** Configured source URL, sanitized before it is returned to machine callers. */
  sourceUrl?: string;
  /** Configured Registry source URL used for catalog binding and lock provenance. */
  registrySourceUrl?: string;
  /** npm registry used for project-scope package dependency resolution. */
  dependencyRegistryUrl?: string;
  /** Public verification key resolved from this Registry source's config. */
  verificationKey?: string;
  resolveIdentity(identity: string, opts?: { channel?: 'stable' | 'canary' | 'candidate' }): Promise<MarketplaceSourceResolution>;
  /** Verify exact archive bytes without mutating the installation. */
  verifyArtifact?(pkg: ResolvedPackage, expectedSha256: string, options?: { offline?: boolean }): Promise<void>;
  /** Rehydrate an archive digest from source bytes after checking the package's published integrity pin. */
  rehydrateArtifactSha256?(pkg: ResolvedPackage, installedPackageRoot: string, options?: { offline?: boolean; expectedSha256?: string }): Promise<string>;
  /** Fetch/cache an exact runtime dependency archive and bind it as a pnpm override. */
  prepareRuntimeDependency?(dependency: MarketplaceBootstrapRuntimeDependency, root: string, options: { offline: boolean; pnpm: MarketplaceBootstrapRequest['pnpm']; platformRuntimeCacheRoot: string; materializeProvider?: boolean }): Promise<void>;
  /** Revalidate sealed and Marketplace runtime overrides after stage installs. */
  verifyBootstrapStage?(root: string, sealedArtifacts: Array<{ package: string; version: string; sha256: string }>, runtimeDependencies?: MarketplaceBootstrapRuntimeDependency[], platformRuntimeArtifacts?: MarketplaceBootstrapRequest['platformRuntimeArtifacts'], platformRuntimeCacheRoot?: string): Promise<void>;
  /**
   * Optional batch install for bootstrap operations sharing a single source.
   * Preserves all per-package sealed override, SHA-256, and post-add integrity checks
   * while invoking the underlying package manager once.
   */
  installBatch?(items: Array<{ pkg: ResolvedPackage; opts?: MarketplaceInstallOptions }>, root: string): Promise<InstalledPackage[]>;
  withShareToken?(token: string): MarketplaceSource;
}

/** Exact Marketplace inputs supplied by the platform candidate resolver. */
export interface MarketplaceBootstrapAdapterPin {
  id: string;
  package: string;
  version: string;
  sha256: string;
  integrity: string;
  source: { kind: MarketplaceSourceKind; url: string };
  runtimeDependencies?: MarketplaceBootstrapRuntimeDependency[];
}

export interface MarketplaceBootstrapRuntimeDependency {
  from: string;
  package: string;
  range: string;
  version: string;
  sha256: string;
  integrity: string;
  dependencyType: 'dependency' | 'optional' | 'peer';
  owner: 'platform' | 'marketplace';
  source?: { kind: MarketplaceSourceKind; url: string };
}

export type MarketplaceBootstrapPreservedEntry =
  | { id: string; kind: 'plugin'; entry: MarketplaceEntry }
  | { id: string; kind: 'adapter'; entry: MarketplaceAdapterEntry };

export interface MarketplaceBootstrapRequest {
  schema: 'kb.marketplace.bootstrap/v1';
  adapters: MarketplaceBootstrapAdapterPin[];
  preservedEntries?: MarketplaceBootstrapPreservedEntry[];
  sealedArtifacts: Array<{ package: string; version: string; sha256: string }>;
  platformRuntimeArtifacts: Array<{ package: string; version: string; sha256: string; integrity: string }>;
  platformRuntimeCacheRoot: string;
  pnpm: { node: string; script: string; corepackHome: string; offline: boolean; cacheDir: string; storeDir: string };
  mutationLock: { path: string; token: string };
}

export interface MarketplaceBootstrapResult {
  schema: 'kb.marketplace.bootstrap-result/v1';
  installed: Array<{
    id: string;
    kind: 'plugin' | 'adapter';
    package: string;
    version: string;
    sha256: string;
    integrity: string;
    source: { kind: MarketplaceSourceKind; url: string };
    signatureStatus: 'verified' | 'unsigned';
    enabled: boolean;
    managedBy?: 'release-default';
    resolvedPath?: string;
  }>;
}

export interface RegistryCatalogCompatibility {
  platformRange?: string;
  sdkRange?: string;
  compatible?: boolean;
  reason?: string;
}

export interface RegistryCatalogSummary {
  handle: string;
  name: string;
  fullName: string;
  identity?: string;
  version: string;
  stableVersion?: string;
  channels?: Record<string, { version: string; updatedAt: string; revision?: number }>;
  deprecated?: boolean;
  deprecateMessage?: string;
  primaryKind: EntityKind;
  description?: string;
  keywords?: string[];
  featured?: boolean;
  badges?: string[];
  trust?: string;
  installs?: number;
  compatibility?: RegistryCatalogCompatibility;
  publishedAt?: string;
}

export interface RegistryCatalogMeta {
  name: string;
  identity: string;
  version: string;
  description?: string;
  readme?: string;
  permissions?: string[];
  compatibility?: RegistryCatalogCompatibility;
}

export interface RegistryCatalogVersion {
  version: string;
  publishedAt: string;
  integrity: string;
  primaryKind: EntityKind;
  channel?: string;
  visibility?: string;
  yanked?: boolean;
  yankReason?: string;
  deprecated?: boolean;
  deprecateMessage?: string;
  sizeBytes?: number;
  releaseNotes?: string;
  signatureStatus?: 'verified' | 'unsigned' | 'invalid';
  meta?: RegistryCatalogMeta;
}

/** Public, allowlist-free Registry projection for Marketplace consumers. */
export interface RegistryCatalogPackage {
  handle: string;
  authorHandle: string;
  name: string;
  primaryKind: EntityKind;
  stableVersion?: string;
  channels?: Record<string, { version: string; updatedAt: string; revision?: number }>;
  deprecated?: boolean;
  deprecateMessage?: string;
  trust?: string;
  meta: RegistryCatalogMeta;
  versions: RegistryCatalogVersion[];
}

/** Explicit Registry-only installation request shared across CLI, Host, and Studio. */
export interface RegistryInstallRequest {
  /** Exact canonical `identity@version` spec. */
  spec: string;
  /** Permit installing a lower valid non-yanked version (default: false). */
  allowDowngrade?: boolean;
  /** Atomically replace an active local `--link` entry without deleting source files (default: false). */
  replaceLink?: boolean;
  /** Optimistic concurrency guard returning 409 if current installed version drifted. */
  expectedCurrentVersion?: string;
  /** Immutable optimistic concurrency fingerprint (`computeMarketplacePinRevision` or `'absent'`). */
  expectedPinRevision?: string;
}

export interface RegistryCatalogStatus {
  configured: boolean;
  trustedInstallAvailable: boolean;
  platformVersion?: string;
}

export interface UnconfiguredRegistryCatalogResponse {
  packages: RegistryCatalogSummary[];
  configured: false;
}

// ---------------------------------------------------------------------------
// Scope model — platform vs project
// ---------------------------------------------------------------------------

/**
 * A marketplace scope. Each scope has its own independent `marketplace.lock`
 * and manifest cache, rooted at a different directory.
 *
 * - `platform` — global installs shared across projects (in the platform root).
 * - `project`  — installs local to a single project (in the project root).
 * - `all`      — only valid as a query scope (`list`). Returns merged entries
 *                from both scopes with `scope` field attached to each entry.
 */
export type MarketplaceScope = 'platform' | 'project';
export type MarketplaceQueryScope = MarketplaceScope | 'all';

/**
 * Per-call scope binding for mutating operations (`install`, `link`,
 * `unlink`, `enable`, `disable`, `update`, `sync`) and for read operations
 * (`list`, `getEntry`).
 *
 * - `scope`       — which lock this call targets.
 * - `projectRoot` — required for `scope: 'project'` (ignored otherwise).
 *                   Absolute path. The service validates that this directory
 *                   exists and contains a `.kb/kb.config.{json,jsonc}` and is
 *                   not equal to the platform root.
 */
export interface ScopeContext {
  scope: MarketplaceScope;
  projectRoot?: string;
}

/**
 * Read-side context. Same as `ScopeContext`, but also admits `'all'` to merge
 * platform and project lists.
 */
export interface QueryScopeContext {
  scope: MarketplaceQueryScope;
  projectRoot?: string;
}

// ---------------------------------------------------------------------------
// EntityKindStrategy — extensibility contract for new entity types
// ---------------------------------------------------------------------------

/**
 * Public read-only API of MarketplaceService exposed to strategies.
 * Strategies must not depend on the full implementation.
 */
/**
 * Public metadata hint for a single adapter configSchema option.
 * Never includes default values or runtime secret material.
 */
export interface MarketplaceAdapterConfigHint {
  key: string;
  env?: string;
  required?: boolean;
  secret?: boolean;
  description?: string;
}

/**
 * Structured metadata extracted statically from an installed adapter's
 * AdapterManifest and active platform slot bindings.
 */
export interface MarketplaceAdapterMeta {
  implements?: string[];
  type?: string;
  capabilities?: Record<string, unknown>;
  activeSlots?: string[];
  configHints?: MarketplaceAdapterConfigHint[];
}

/** Marketplace entry with its package ID (key from lock record). */
export type MarketplaceEntryWithId = MarketplaceLockEntry & {
  id: string;
  version?: string;
  integrity?: string;
  primaryKind?: EntityKind;
  provides?: EntityKind[];
  displayName?: string;
  description?: string;
  author?: string;
  license?: string;
  pinRevision?: string;
  adapterMeta?: MarketplaceAdapterMeta;
};

/**
 * Marketplace entry annotated with the scope it came from. Returned by
 * `list()` so callers can always tell where a package was installed, without
 * having to probe locks themselves.
 */
export type ScopedMarketplaceEntry = MarketplaceEntryWithId & {
  scope: MarketplaceScope;
  /** Declared permissions from the cached plugin manifest for review. */
  permissions?: ManifestV3['permissions'];
  /**
   * Whether execution still requires explicit trust approval under S-433.
   * Derived from the same policy as runtime enforcement without mutating
   * cryptographic lock fields (`trust`, `signatureStatus`).
   */
  trustApprovalRequired?: boolean;
  /** Explains why a non-signed entry does not require trust approval. */
  trustReason?: 'release-default';
};

/**
 * Non-fatal warning surfaced by a marketplace operation.
 * Examples: a collision between platform and project lock (project wins),
 * a project-scope config ignored because the field is platform-only, etc.
 */
export interface MarketplaceDiagnostic {
  code: string;
  message: string;
  packageId?: string;
  scope?: MarketplaceScope;
}

export interface MarketplaceServiceAPI {
  /** List installed entries, optionally filtered by kind */
  list(ctx: QueryScopeContext, filter?: { kind?: EntityKind }): Promise<ScopedMarketplaceEntry[]>;
  /** Get a single entry by package ID */
  getEntry(ctx: ScopeContext, packageId: string): Promise<MarketplaceLockEntry | null>;
}

/** Public Registry catalog reader, configured separately from install sources. */
export interface MarketplaceRegistryCatalog {
  registryUrl: string;
  readonly registryUrls?: readonly string[];
  listPackages(query?: string): Promise<RegistryCatalogSummary[]>;
  getPackage(handle: string, name: string): Promise<RegistryCatalogPackage | null>;
}

/**
 * Strategy for handling a specific entity kind in the marketplace.
 *
 * Each entity type (plugin, adapter, workflow, etc.) can have custom
 * detection, extraction, and lifecycle hooks. Adding a new entity type
 * means implementing this interface — zero changes to core.
 */
export interface EntityKindStrategy {
  /** Which primary kind this strategy handles */
  kind: EntityKind;

  /**
   * Detect whether a package at the given root is of this entity kind.
   * Returns the kind if detected, null otherwise.
   */
  detectKind(packageRoot: string): Promise<EntityKind | null>;

  /**
   * Extract all entity kinds this package provides.
   * Called after detectKind succeeds.
   */
  extractProvides(packageRoot: string): Promise<EntityKind[]>;

  /**
   * Resolve the canonical entity ID to use as the lock key.
   * If provided and returns a non-null value, it overrides the package.json name.
   * Useful when the manifest ID differs from the package name (e.g. after folder renames).
   */
  resolveId?(packageRoot: string): Promise<string | null>;

  /**
   * Post-install hook. Called after the package is installed and written to lock.
   * Example: adapter strategy validates that required adapter dependencies are installed.
   *
   * The `ctx` argument carries the scope of the triggering install/link so the
   * strategy can query/modify the correct lock (e.g. via `service.list(ctx)`).
   */
  afterInstall?(
    packageId: string,
    packageRoot: string,
    service: MarketplaceServiceAPI,
    ctx: ScopeContext,
  ): Promise<void>;

  /**
   * Pre-uninstall hook. Called before the package is removed.
   * Example: adapter strategy checks if other adapters depend on this one.
   */
  beforeUninstall?(
    packageId: string,
    service: MarketplaceServiceAPI,
    ctx: ScopeContext,
  ): Promise<void>;
}

// ---------------------------------------------------------------------------
// Manifest Cache
// ---------------------------------------------------------------------------

/**
 * Cached manifest entry. Stored in .kb/marketplace.manifests.json.
 * Different entity types have different manifest shapes (ManifestV3, AdapterManifest).
 * Caching avoids dynamic import on every discovery cycle.
 */
export interface ManifestCacheEntry {
  /** Which manifest type is stored */
  manifestType: 'plugin' | 'adapter';
  /** The manifest data. Type depends on manifestType. */
  manifest: ManifestV3 | Record<string, unknown>;
  /** ISO timestamp of when this entry was cached */
  cachedAt: string;
  /** Integrity hash of the source package when cached. Stale if different from lock. */
  integrity: string;
}

/**
 * Full manifest cache file schema.
 */
export interface ManifestCache {
  schema: 'kb.marketplace.manifests/1';
  entries: Record<string, ManifestCacheEntry>;
}

// ---------------------------------------------------------------------------
// Install / Doctor results
// ---------------------------------------------------------------------------

export interface InstallResultEntry {
  /** Exact Marketplace install spec supplied for this entry. */
  spec?: string;
  id: string;
  version: string;
  primaryKind: EntityKind;
  provides: EntityKind[];
  packageRoot: string;
  /** Scope this entry was written to. */
  scope: MarketplaceScope;
  source: MarketplaceSourceKind | 'local';
  signatureStatus: 'verified' | 'unsigned' | 'not-applicable';
  /** Deterministic whole-package tree SHA-256 SRI hash (`sha256-<base64>`). */
  treeIntegrity?: string;
  /** Deterministic pin revision digest of the committed lock entry. */
  pinRevision?: string;
}

export interface InstallResult {
  installed: InstallResultEntry[];
  warnings: string[];
  /**
   * Scope the install was executed in. Echoed back so callers (API, CLI)
   * can render scope-aware output without tracking the request side.
   */
  scope: MarketplaceScope;
  /**
   * Non-fatal diagnostics produced during the operation (e.g. collisions).
   * Separate from `warnings` (which are free-form strings) so that downstream
   * consumers can render them uniformly.
   */
  diagnostics?: MarketplaceDiagnostic[];
}

export interface SyncResult {
  added: Array<{ id: string; primaryKind: EntityKind; version: string }>;
  skipped: Array<{ id: string; reason: string }>;
  total: number;
}

export interface DoctorIssue {
  severity: 'error' | 'warning' | 'info';
  packageId: string;
  diagnosticCode?: string;
  message: string;
  path?: string;
  remediation?: string;
}

export interface MarketplaceProvenance {
  packageId: string;
  source: 'registry' | 'npm';
  integrity: string;
  signatureStatus: 'verified' | 'unsigned';
}

export interface DoctorReport {
  ok: boolean;
  total: number;
  issues: DoctorIssue[];
  provenance: MarketplaceProvenance[];
}
