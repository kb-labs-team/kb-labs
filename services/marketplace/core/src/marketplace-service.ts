/**
 * @module @kb-labs/marketplace-core/marketplace-service
 * Unified marketplace service — install/uninstall/enable/disable for all entity types.
 *
 * Every mutating method is explicitly scope-bound (`platform` or `project`).
 * There is no implicit default: callers pass a `ScopeContext` per call so
 * the service can target the right `.kb/marketplace.lock`.
 *
 * Works through PackageSource abstraction — never calls pnpm directly.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { IntegrityMismatchError, type IExtensionStore } from '@kb-labs/core-extension-store';
import { declaredManifestPath, entryRequiresTrustApproval, type ILogger } from '@kb-labs/core-platform';
import { createErrorEnvelope, createUntrustedErrorEnvelope, ErrorEnvelopeError, type DetailsFor } from '@kb-labs/core-platform/error-envelope';
import { resolveMarketplaceLockScope } from '@kb-labs/core-discovery';
import { glob } from 'glob';
import semver from 'semver';
import type { MarketplaceLock, MarketplaceLockEntry, MarketplaceEntry, MarketplaceAdapterEntry, EntityKind } from '@kb-labs/plugin-contracts';
import {
  readMarketplaceLockAtPath,
  resolveMarketplaceLockPath,
  writeMarketplaceLockAtPath,
  addToMarketplaceLockAtPath,
  removeFromMarketplaceLockAtPath,
  createEmptyLock,
  createMarketplaceEntry,
  createInstallOwnedRelativePath,
  enablePlugin,
  disablePlugin,
  DiagnosticCollector,
  loadManifestFile,
  extractEntityKinds,
  DiscoveryManager,
  validateMarketplaceLock,
  computePackageIntegrity,
} from '@kb-labs/core-discovery';
import { isManifestV3, type ManifestV3 } from '@kb-labs/plugin-contracts';

import {
  ABSENT_PIN_REVISION,
  computeMarketplacePinRevision,
  type MarketplaceSource,
  type MarketplaceSourceKind,
  type MarketplaceBootstrapRequest,
  type MarketplaceBootstrapResult,
  type MarketplaceBootstrapAdapterPin,
  type MarketplaceBootstrapRuntimeDependency,
  type MarketplaceBootstrapPreservedEntry,
  type MarketplaceRegistryCatalog,
  type RegistryInstallRequest,
  type PackageSource,
  type EntityKindStrategy,
  type MarketplaceServiceAPI,
  type MarketplaceEntryWithId,
  type ScopedMarketplaceEntry,
  type ScopeContext,
  type QueryScopeContext,
  type MarketplaceScope,
  type MarketplaceDiagnostic,
  type MarketplaceAdapterConfigHint,
  type MarketplaceAdapterMeta,
  type InstallResult,
  type InstallResultEntry,
  type InstalledPackage,
  type SyncResult,
  type DoctorReport,
  type DoctorIssue,
} from '@kb-labs/marketplace-contracts';
import { readManifestCache, setCacheEntry, removeCacheEntry } from './manifest-cache.js';
import { PluginStrategy } from './strategies/plugin-strategy.js';
import { AdapterStrategy, AdapterManifestLoadError } from './strategies/adapter-strategy.js';
import { resolveScopeRoot, resolveQueryRoots, type ServiceRoots } from './scope.js';
import { isLocalInstallSpec, prepareLocalPackageInstall } from './local-package.js';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface MarketplaceServiceOptions {
  /** Platform workspace root — always required. Used for `scope: 'platform'`. */
  platformRoot: string;
  /**
   * Default project root. Optional — a daemon serving multiple projects can
   * leave this unset and pass `ctx.projectRoot` per call. When both are
   * provided, per-call `ctx.projectRoot` wins.
   */
  projectRoot?: string;
  /** Ordered identity sources from platform config; Registry precedes npm when configured. */
  sources: MarketplaceSource[];
  /** Public Registry catalog endpoint paired with an explicitly configured source. */
  registryCatalog?: MarketplaceRegistryCatalog;
  /** Shared machine store. When set, packages never enter project node_modules. */
  extensionStore?: IExtensionStore;
  /** Platform logger used by lifecycle strategies. */
  logger: ILogger;
  /** Resolve whether a marketplace adapter package currently owns a platform slot. */
  resolveSelectedAdapterSlot: (packageId: string) => Promise<string | null>;
  /** Resolve all platform slots currently bound to a marketplace adapter package. */
  resolveAdapterSlots?: (packageId: string) => Promise<string[]>;
  /** Additional strategies beyond built-in plugin/adapter */
  strategies?: EntityKindStrategy[];
  /**
   * Permit installing local directories/`.tgz` archives and `--external` live
   * links outside the scope root. Must be `true` ONLY in local topology.
   */
  allowLocalPaths?: boolean;
  /** Optional hot-reload callback invoked after `marketplace.sources` changes. */
  reloadSources?: () => Promise<{ sources: MarketplaceSource[]; registryCatalog?: MarketplaceRegistryCatalog }>;
}

export interface RegistryInstallPreCommitContext {
  ctx: ScopeContext;
  canonicalId: string;
  existingEntry: MarketplaceLockEntry | null;
  existingPackageRoot: string | null;
  stagedPackageRoot: string | null;
  targetPrimaryKind: EntityKind;
  targetProvides: EntityKind[];
  targetVersion: string;
  targetIntegrity: string;
  signatureStatus: 'verified' | 'unsigned';
}

export interface RegistryInstallOptions {
  preCommitGuard?: (ctx: RegistryInstallPreCommitContext) => Promise<void>;
}

export class MarketplaceConflictError extends Error {
  readonly code = 'KB_CONFLICT' as const;
  readonly httpStatus = 409 as const;
  readonly hint: string;
  readonly details: Record<string, string>;

  constructor(
    readonly reason: 'pin_revision_mismatch' | 'current_version_mismatch' | 'local_link_active' | 'ambiguous_identity' | 'adapter_replace_unsupported',
    message: string,
    hint: string,
    details: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'MarketplaceConflictError';
    this.hint = hint;
    this.details = { reason, ...details };
  }
}

export class MarketplaceVersionError extends Error {
  readonly code: 'INTEGRITY_MISMATCH' | 'VERSION_NOT_HIGHER' | 'DOWNGRADE_NOT_ALLOWED' | 'INVALID_VERSION' | 'VERSION_YANKED';
  readonly hint: string;

  constructor(
    code: MarketplaceVersionError['code'],
    readonly packageId: string,
    readonly installedVersion: string,
    readonly requestedVersion: string,
  ) {
    super(code === 'INTEGRITY_MISMATCH'
      ? `Installed ${packageId}@${installedVersion} has an immutable integrity pin that differs from the registry.`
      : code === 'VERSION_NOT_HIGHER'
        ? `Marketplace update for ${packageId} resolved ${requestedVersion}, which is not higher than installed version ${installedVersion}.`
        : code === 'DOWNGRADE_NOT_ALLOWED'
          ? `Downgrading ${packageId} from ${installedVersion} to ${requestedVersion} requires allowDowngrade (--allow-downgrade).`
          : code === 'VERSION_YANKED'
            ? `Version ${requestedVersion} of ${packageId} has been yanked and cannot be installed.`
            : `Marketplace resolved invalid version ${requestedVersion} for ${packageId}; installed version is ${installedVersion}.`);
    this.name = 'MarketplaceVersionError';
    this.code = code;
    this.hint = code === 'INTEGRITY_MISMATCH'
      ? `Do not replace ${packageId}@${installedVersion}; publish a higher version, then run "kb marketplace install ${packageId}@latest".`
      : code === 'VERSION_NOT_HIGHER'
        ? `Only a version higher than ${installedVersion} can be installed. Publish one, then run "kb marketplace update ${packageId}".`
        : code === 'DOWNGRADE_NOT_ALLOWED'
          ? `Re-run with "--allow-downgrade" to explicitly install ${packageId}@${requestedVersion} over ${installedVersion}.`
          : code === 'VERSION_YANKED'
            ? `Choose a non-yanked version of ${packageId} from the Registry and retry installation.`
            : `Check the registry version metadata for ${packageId}, then retry the Marketplace operation.`;
  }
}

type StoreReferenceCheck = 'unreferenced' | 'referenced' | 'unverifiable';

function lockReferencesPackageVersion(
  lock: MarketplaceLock | null,
  packageId: string,
  version: string,
): boolean {
  if (!lock) { return false; }
  const entries = [
    ...Object.entries(lock.plugins),
    ...Object.entries(lock.adapters ?? {}),
  ];
  return entries.some(([id, entry]) =>
    entry.source === 'marketplace'
    && entry.version === version
    && (id === packageId || ('package' in entry && entry.package === packageId)));
}

const DEFAULT_OFFICIAL_HANDLES = new Set(['kb-labs']);
const DEFAULT_OFFICIAL_SCOPES = new Set(['@kb-labs']);

function getScopedNamespace(value: string): string | undefined {
  const separator = value.indexOf('/');
  if (!value.startsWith('@') || separator <= 1 || separator === value.length - 1) { return undefined; }
  return value.slice(0, separator).toLowerCase();
}

function getHandlePrefix(value: string): string | undefined {
  const separator = value.indexOf('/');
  if (value.startsWith('@') || separator <= 0 || separator === value.length - 1) { return undefined; }
  return value.slice(0, separator).toLowerCase();
}

function isOfficialNamespaceValue(value: string | undefined): boolean {
  if (!value) { return false; }
  const normalized = value.trim().toLowerCase();
  if (!normalized) { return false; }
  if (DEFAULT_OFFICIAL_HANDLES.has(normalized)) { return true; }
  const scope = getScopedNamespace(normalized);
  if (scope && DEFAULT_OFFICIAL_SCOPES.has(scope)) { return true; }
  const handle = getHandlePrefix(normalized);
  return Boolean(handle && DEFAULT_OFFICIAL_HANDLES.has(handle));
}

function isReservedOfficialArtifact(
  resolved: Awaited<ReturnType<PackageSource['resolve']>>,
): boolean {
  return isOfficialNamespaceValue(resolved.id)
    || isOfficialNamespaceValue(resolved.canonicalIdentity)
    || isOfficialNamespaceValue(resolved.signatureSubject);
}

function verifyResolvedArtifact(
  resolved: Awaited<ReturnType<PackageSource['resolve']>>,
  source: MarketplaceSource,
  scope: MarketplaceScope,
): { signatureStatus: 'verified' | 'unsigned' } {
  if (source.kind !== 'registry') { return { signatureStatus: 'unsigned' }; }
  if (!resolved.integrity) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
      details: { package: resolved.id, scope },
    }));
  }
  const signature = resolved.signature;
  if (!signature) {
    // Reserved official namespaces always require a valid Ed25519 signature.
    // Third-party packages without a signature may install as unsigned/untrusted
    // (integrity is still enforced above).
    if (isReservedOfficialArtifact(resolved)) {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_SIGNATURE_INVALID', {
        details: { package: resolved.id, scope },
      }));
    }
    return { signatureStatus: 'unsigned' };
  }
  const verificationKey = source.verificationKey;
  if (signature.algorithm !== 'ed25519' || !resolved.signatureSubject || !verificationKey) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_SIGNATURE_INVALID', {
      details: { package: resolved.id, scope },
    }));
  }
  const payload = Buffer.from(JSON.stringify({ integrity: resolved.integrity, pkg: `${resolved.signatureSubject}@${resolved.version}` }));
  let valid = false;
  try {
    const canonicalKey = canonicalizeEd25519PublicKeyPem(verificationKey);
    valid = crypto.verify(null, payload, { key: canonicalKey, format: 'pem' }, Buffer.from(signature.value, 'base64'));
  } catch {
    valid = false;
  }
  if (!valid) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_SIGNATURE_INVALID', {
      details: { package: resolved.id, scope },
    }));
  }
  return { signatureStatus: 'verified' };
}

async function readLockOrThrow(
  root: string,
  scope: MarketplaceScope,
  readScope: MarketplaceScope = scope,
  resolvedLockPath?: string,
): Promise<MarketplaceLock | null> {
  const diagnostics = new DiagnosticCollector();
  const lockPath = resolvedLockPath ?? await resolveMarketplaceLockPath(root, scope);
  const lock = await readMarketplaceLockAtPath(lockPath, diagnostics, readScope);
  const error = diagnostics.getEvents().find(event => event.severity === 'error');
  if (!error) {return lock;}
  if (error.code === 'MARKETPLACE_PROVENANCE_REQUIRED' && error.context?.pluginId) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_PROVENANCE_REQUIRED', {
      details: { package: error.context.pluginId, scope },
    }));
  }
  throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_LOCK_INVALID', {
    details: {
      path: error.context?.filePath ?? lockPath,
      reason: error.message,
      scope,
    },
    ...(error.code === 'MARKETPLACE_ARCHIVE_DIGEST_REQUIRED' && error.remediation ? { hint: error.remediation } : {}),
  }));
}

function pluginNotInstalled(id: string, scope: MarketplaceScope): ErrorEnvelopeError {
  return new ErrorEnvelopeError(createErrorEnvelope('KB_PLUGIN_NOT_INSTALLED', {
    details: { package: id, scope, scopeDescription: scope === 'project' ? 'this project' : 'the platform' },
  }));
}

function pluginRegistryRequiredError(spec: string, scope: MarketplaceScope): ErrorEnvelopeError {
  return new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_RESOLUTION_FAILED', {
    details: { package: spec, scope },
    message: `Plugin "${spec}" must be resolved from the configured Marketplace Registry and cannot fall back to npm.`,
    hint: `Publish "${spec}" to the configured Marketplace Registry, then run \`kb marketplace install ${spec} --scope ${scope}\`.`,
  }));
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

interface LocalEnrichedMeta {
  version?: string;
  integrity?: string;
  primaryKind?: EntityKind;
  provides?: EntityKind[];
}

const LOCAL_META_CACHE_TTL_MS = 30_000;
const IGNORED_FINGERPRINT_DIRS = new Set(['node_modules', '.git']);

async function collectStatFingerprintEntries(
  dirPath: string,
  relativePrefix: string,
  out: string[],
): Promise<void> {
  let names: string[];
  try {
    names = (await fs.readdir(dirPath))
      .filter((name) => !IGNORED_FINGERPRINT_DIRS.has(name))
      .sort();
  } catch {
    out.push(`unreadable:${relativePrefix}`);
    return;
  }

  const results = await Promise.all(
    names.map(async (name) => {
      const absPath = path.join(dirPath, name);
      const relPath = relativePrefix ? `${relativePrefix}/${name}` : name;
      try {
        const info = await fs.lstat(absPath);
        if (info.isSymbolicLink()) {
          return { kind: 'symlink' as const, relPath, absPath, token: `symlink:${relPath}:${info.mtimeMs}:${info.size}` };
        }
        if (info.isDirectory()) {
          return { kind: 'dir' as const, relPath, absPath, token: `dir:${relPath}:${info.mtimeMs}` };
        }
        return { kind: 'file' as const, relPath, absPath, token: `file:${relPath}:${info.mtimeMs}:${info.size}` };
      } catch {
        return { kind: 'missing' as const, relPath, absPath, token: `missing:${relPath}` };
      }
    }),
  );

  const subdirs: Array<{ absPath: string; relPath: string }> = [];
  for (const item of results) {
    out.push(item.token);
    if (item.kind === 'dir') {
      subdirs.push({ absPath: item.absPath, relPath: item.relPath });
    }
  }
  await Promise.all(subdirs.map((sub) => collectStatFingerprintEntries(sub.absPath, sub.relPath, out)));
}

async function computeLocalMetaFingerprint(packageRoot: string): Promise<string> {
  const entries: string[] = [];
  await collectStatFingerprintEntries(packageRoot, '', entries);
  entries.sort();
  return crypto.createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 24);
}

export class MarketplaceService implements MarketplaceServiceAPI {
  private readonly roots: ServiceRoots;
  private sources: MarketplaceSource[];
  private registryCatalog?: MarketplaceRegistryCatalog;
  private readonly reloadSourcesHook?: () => Promise<{ sources: MarketplaceSource[]; registryCatalog?: MarketplaceRegistryCatalog }>;
  private readonly extensionStore?: IExtensionStore;
  private readonly logger: ILogger;
  private readonly allowLocalPaths: boolean;
  private readonly resolveSelectedAdapterSlot: (packageId: string) => Promise<string | null>;
  private readonly resolveAdapterSlots?: (packageId: string) => Promise<string[]>;
  private readonly strategies = new Map<EntityKind, EntityKindStrategy>();
  /**
   * Package-manager and marketplace-lock mutations share a scope root. They
   * must never overlap: pnpm can mutate node_modules while another request
   * reads/writes the same lock, which previously made concurrent HTTP callers
   * observe partial state. The daemon owns one service instance, so a
   * per-scope promise queue is the correct transaction boundary here.
   */
  private readonly mutationTails = new Map<string, Promise<void>>();
  private readonly localMetaCache = new Map<string, { fingerprint: string; expiresAt: number; value: LocalEnrichedMeta }>();
  private readonly localMetaInFlight = new Map<string, Promise<LocalEnrichedMeta>>();
  private sourceReloadTail: Promise<void> = Promise.resolve();

  constructor(opts: MarketplaceServiceOptions) {
    this.roots = { platformRoot: opts.platformRoot, projectRoot: opts.projectRoot };
    this.sources = opts.sources;
    this.registryCatalog = opts.registryCatalog;
    this.reloadSourcesHook = opts.reloadSources;
    this.extensionStore = opts.extensionStore;
    this.logger = opts.logger;
    this.allowLocalPaths = opts.allowLocalPaths ?? false;
    this.resolveSelectedAdapterSlot = opts.resolveSelectedAdapterSlot;
    this.resolveAdapterSlots = opts.resolveAdapterSlots;

    // Built-in strategies
    this.registerStrategy(new PluginStrategy());
    this.registerStrategy(
      new AdapterStrategy(this.logger, opts.platformRoot, (packageId) => this.resolvePrimarySelectedSlot(packageId)),
    );

    // User-supplied strategies
    if (opts.strategies) {
      for (const s of opts.strategies) {
        this.registerStrategy(s);
      }
    }
  }

  registerStrategy(strategy: EntityKindStrategy): void {
    this.strategies.set(strategy.kind, strategy);
  }

  /** Hot-reload configured Marketplace sources and catalog clients without restarting Host. */
  async reloadSources(): Promise<void> {
    if (!this.reloadSourcesHook) { return; }
    const run = this.sourceReloadTail.then(async () => {
      const next = await this.reloadSourcesHook!();
      this.sources = next.sources;
      this.registryCatalog = next.registryCatalog;
    });
    this.sourceReloadTail = run.then(() => undefined, () => undefined);
    await run;
  }

  /** Protected platform root used for platform-owned trust grants (`S-433.1`). */
  getPlatformRoot(): string {
    return this.roots.platformRoot;
  }

  /** Resolve the filesystem root for `ctx`, honoring constructor `projectRoot` (`S-433`). */
  resolveScopeRoot(ctx: ScopeContext): string {
    return resolveScopeRoot(this.roots, ctx);
  }

  /** Whether local filesystem paths (`--link` / `live-dev-path`) are allowed on this host. */
  allowsLocalPaths(): boolean {
    return this.allowLocalPaths;
  }

  /**
   * Install the platform candidate's exact adapter pins as one Marketplace
   * transaction. All archive pins are verified before package-manager mutation.
   */
  async bootstrapAdapters(request: MarketplaceBootstrapRequest): Promise<MarketplaceBootstrapResult> {
    validateBootstrapRequest(request);
    const ctx: ScopeContext = { scope: 'platform' };
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    const expectedMutationPath = await resolveMarketplaceMutationLockPath(scopeRoot, 'platform');
    const expectedRuntimeCacheRoot = path.resolve(path.dirname(expectedMutationPath), 'cache');
    if (path.resolve(request.mutationLock.path) !== expectedMutationPath ||
      path.resolve(request.platformRuntimeCacheRoot) !== expectedRuntimeCacheRoot) {
      throw bootstrapInputError('Marketplace bootstrap cache root or mutation lease does not match the platform installation layout.');
    }
    return this.withScopeMutation(scopeRoot, 'platform', async () => {
      const progress = createBootstrapProgressEmitter(request.adapters.length + (request.preservedEntries?.length ?? 0));
      progress.emit('prepare', 'mixed', 0, 'started');
      try {
      const allPreservedRecords = (request.preservedEntries ?? []).map(preservedEntryToRecord);
      const preservedRecords: BootstrapPreservedRecord[] = [];
      for (const record of allPreservedRecords) {
        if (record.entry.source === 'local') {
          if (!this.allowLocalPaths) {
            throw bootstrapInputError(
              `Preserved local Marketplace ${record.kind} "${record.id}" is not allowed outside local deployment topology.`,
            );
          }
          const rawLink = record.entry.link;
          const resolvedLocal = await materializePreservedLocalLink(scopeRoot, rawLink);
          if (!resolvedLocal.exists) {
            this.logger.warn(`Skipping preserved local Marketplace ${record.kind} "${record.id}": linked directory does not exist`, {
              id: record.id,
              kind: record.kind,
              link: rawLink,
            });
            continue;
          }
          if (resolvedLocal.link !== rawLink) {
            record.entry = { ...record.entry, link: resolvedLocal.link as typeof rawLink };
          }
        }
        preservedRecords.push(record);
      }
      if (request.adapters.length === 0 && preservedRecords.length === 0) {
        return { schema: 'kb.marketplace.bootstrap-result/v1', installed: [] };
      }
      const preservedById = new Map(preservedRecords.map(record => [record.id, record]));
      const replacedManagedDefaults = new Set<string>();
      for (const pin of request.adapters) {
        const record = preservedById.get(pin.id);
        if (record && record.kind !== 'adapter') {
          throw bootstrapInputError(`Candidate default adapter ${pin.id} conflicts with a preserved plugin identity.`);
        }
        if (record?.entry.source === 'local') {
          throw bootstrapInputError(`Candidate default adapter ${pin.id} conflicts with a preserved local selection.`);
        }
        const preserved = record?.candidate;
        if (preserved && record?.kind === 'adapter' && 'managedBy' in record.entry && record.entry.managedBy === 'release-default') {
          replacedManagedDefaults.add(pin.id);
        } else if (preserved && (preserved.package !== pin.package || preserved.version !== pin.version ||
          preserved.integrity !== pin.integrity || preserved.sha256 !== pin.sha256 || preserved.sourceKind !== pin.source.kind ||
          normalizeBootstrapSourceUrl(preserved.sourceUrl) !== normalizeBootstrapSourceUrl(pin.source.url))) {
          throw bootstrapInputError(`Candidate default adapter ${pin.id} conflicts with a different preserved user selection.`);
        }
      }
      const candidates: BootstrapCandidate[] = [
        ...request.adapters.filter(pin => !preservedById.has(pin.id) || replacedManagedDefaults.has(pin.id)).map(pin => {
          const matchedPreserved = preservedById.get(pin.id);
          const matchesExact = matchedPreserved && preservedPinMatches(pin, matchedPreserved);
          return {
            id: pin.id, kind: 'adapter' as const, package: pin.package, version: pin.version,
            sha256: pin.sha256, integrity: pin.integrity, sourceKind: pin.source.kind, sourceUrl: pin.source.url,
            runtimeDependencies: pin.runtimeDependencies,
            enabled: matchedPreserved?.entry.enabled ?? true,
            managedBy: 'release-default' as const,
            ...(matchesExact ? { expectedEntry: matchedPreserved.entry } : {}),
            sourceChannel: (matchesExact ? matchedPreserved.candidate?.sourceChannel : undefined) ?? 'ordered' as const,
            sourceKeyFingerprint: matchesExact ? matchedPreserved.candidate?.sourceKeyFingerprint : undefined,
            signatureStatus: matchesExact ? matchedPreserved.candidate?.signatureStatus : undefined,
          };
        }),
        ...preservedRecords.flatMap(record => record.candidate && !replacedManagedDefaults.has(record.id) ? [record.candidate] : []),
      ];
      const candidateIds = new Map<string, BootstrapCandidate>();
      const candidatePackages = new Map<string, BootstrapCandidate>();
      for (const candidate of candidates) {
        const lowerPkg = candidate.package.toLowerCase();
        const priorById = candidateIds.get(candidate.id);
        const priorByPkg = candidatePackages.get(lowerPkg);
        if (priorById || priorByPkg) {
          const prior = priorById ?? priorByPkg!;
          const crossSource = prior.sourceKind !== candidate.sourceKind;
          throw bootstrapInputError(
            crossSource
              ? `Candidate and preserved Marketplace entries contain conflicting ${prior.sourceKind} vs ${candidate.sourceKind} identities for ${candidate.package}.`
              : 'Candidate and preserved Marketplace entries contain conflicting identities.',
          );
        }
        candidateIds.set(candidate.id, candidate);
        candidatePackages.set(lowerPkg, candidate);
      }
      const prepared: Array<{ pin: typeof candidates[number]; source: MarketplaceSource; resolved: Awaited<ReturnType<MarketplaceSource['resolve']>>; signatureStatus: 'verified' | 'unsigned'; preferCachedArchive: boolean; preservedSourceUrl?: string; canonicalKeyFingerprint?: string }> = [];
      progress.setTotal(candidates.length);
      for (const pin of candidates) {
        const exactPreserved = isExactPreservedEntry(pin);
        const expectedSourceSummary = {
          kind: pin.sourceKind,
          url: redactSourceUrlForDiagnostic(pin.sourceUrl),
        };
        const configuredSourcesSummary = this.sources.map(candidate => ({
          kind: candidate.kind,
          url: redactSourceUrlForDiagnostic(candidate.sourceUrl ?? candidate.registrySourceUrl ?? ''),
        }));
        const diagnosticContext = {
          packageId: pin.id,
          version: pin.version,
          expectedSource: expectedSourceSummary,
          configuredSources: configuredSourcesSummary,
        };
        const match = matchConfiguredSource(
          this.sources,
          {
            kind: pin.sourceKind,
            url: pin.sourceUrl,
            ...(pin.sourceKind === 'registry' && pin.sourceKeyFingerprint ? { keyFingerprint: pin.sourceKeyFingerprint } : {}),
          },
          { requireVerifyArtifact: true },
        );
        if (match.status === 'ambiguous') {
          throw bootstrapInputError(
            `Configured sources ambiguously match candidate pin ${pin.id} (${pin.package}@${pin.version}): expected ${pin.sourceKind}:${expectedSourceSummary.url}.`,
            { reason: 'REGISTRY_SOURCE_AMBIGUOUS', ...diagnosticContext },
          );
        }
        if (match.status === 'key-mismatch') {
          throw bootstrapInputError(
            `Configured Registry key does not match preserved provenance for ${pin.id} (${pin.package}@${pin.version}).`,
            { reason: 'REGISTRY_KEY_MISMATCH', ...diagnosticContext },
          );
        }
        let source: MarketplaceSource | undefined = match.status === 'matched' ? match.source : undefined;
        let usedFallbackSource = false;
        if ((!source || !source.verifyArtifact) && exactPreserved && pin.sourceKind === 'npm') {
          const fallbackMatches = this.sources.filter(candidate => candidate.kind === 'npm' && Boolean(candidate.verifyArtifact));
          if (fallbackMatches.length > 1) {
            throw bootstrapInputError(
              `Configured sources ambiguously match preserved candidate pin ${pin.id} (${pin.package}@${pin.version}): expected ${pin.sourceKind}:${expectedSourceSummary.url}, matched ${fallbackMatches.length} sources.`,
              { reason: 'REGISTRY_SOURCE_AMBIGUOUS', ...diagnosticContext },
            );
          }
          source = fallbackMatches[0];
          usedFallbackSource = Boolean(source);
        }
        if (!source || !source.verifyArtifact) {
          const configuredDesc = configuredSourcesSummary.length > 0
            ? configuredSourcesSummary.map(item => `${item.kind}:${item.url}`).join(', ')
            : 'none';
          throw bootstrapInputError(
            `Configured source does not match candidate pin ${pin.id} (${pin.package}@${pin.version}): expected ${pin.sourceKind}:${expectedSourceSummary.url}, configured [${configuredDesc}].`,
            { reason: 'REGISTRY_SOURCE_MISSING', ...diagnosticContext },
          );
        }
        const preservedResolved = exactPreserved
          ? buildPreservedResolvedPackage(pin, source.kind)
          : undefined;
        let resolved: Awaited<ReturnType<PackageSource['resolve']>>;
        let preferCachedArchive = false;
        if (request.pnpm.offline) {
          if (!exactPreserved && (pin.managedBy !== 'release-default' || pin.sourceKind === 'registry')) {
            throw bootstrapInputError(
              `Offline Marketplace archive for ${pin.id} is not backed by an exact preserved lock entry or an unsigned npm release pin.`,
              { reason: 'REGISTRY_ARCHIVE_UNAVAILABLE', ...diagnosticContext },
            );
          }
          resolved = preservedResolved ?? buildPreservedResolvedPackage(pin, source.kind);
        } else if (exactPreserved && preservedResolved) {
          let cachedVerified = false;
          try {
            await source.verifyArtifact(preservedResolved, pin.sha256, { offline: true });
            cachedVerified = true;
          } catch (error) {
            if (!isOfflineArchiveCacheMiss(error)) {
              throw error;
            }
            cachedVerified = false;
          }
          if (cachedVerified) {
            resolved = preservedResolved;
            preferCachedArchive = true;
          } else if (usedFallbackSource) {
            throw bootstrapInputError(
              `Preserved Marketplace archive for ${pin.kind} ${pin.package}@${pin.version} is missing from the local cache and the configured source URL differs from ${expectedSourceSummary.url}.`,
              { reason: 'REGISTRY_ARCHIVE_UNAVAILABLE', ...diagnosticContext },
            );
          } else {
            const resolutionIdentity = source.kind === 'registry' ? pin.id : pin.package;
            const resolution = await source.resolveIdentity(`${resolutionIdentity}@${pin.version}`);
            if (resolution.status !== 'found') {
              throw bootstrapInputError(
                `Pinned package ${pin.package}@${pin.version} was not resolved by its configured source.`,
                { reason: 'REGISTRY_ARCHIVE_UNAVAILABLE', ...diagnosticContext },
              );
            }
            resolved = { ...resolution.package, source: 'marketplace' as const };
          }
        } else {
          const resolutionIdentity = source.kind === 'registry' ? pin.id : pin.package;
          const resolution = await source.resolveIdentity(`${resolutionIdentity}@${pin.version}`);
          if (resolution.status !== 'found') {
            throw bootstrapInputError(
              `Pinned package ${pin.package}@${pin.version} was not resolved by its configured source.`,
              { reason: 'REGISTRY_ARCHIVE_UNAVAILABLE', ...diagnosticContext },
            );
          }
          resolved = { ...resolution.package, source: 'marketplace' as const };
        }
        const resolvedManifestId = resolved.canonicalIdentity ?? resolved.id;
        const mismatches: string[] = [];
        if (resolved.id !== pin.package) { mismatches.push(`package: expected ${pin.package}, got ${resolved.id}`); }
        if (source.kind === 'registry' && resolvedManifestId !== pin.id) { mismatches.push(`id: expected ${pin.id}, got ${resolvedManifestId}`); }
        if (resolved.version !== pin.version) { mismatches.push(`version: expected ${pin.version}, got ${resolved.version}`); }
        if (resolved.integrity !== pin.integrity) { mismatches.push(`integrity: expected ${pin.integrity}, got ${resolved.integrity}`); }
        if (resolved.primaryKind !== pin.kind) { mismatches.push(`kind: expected ${pin.kind}, got ${resolved.primaryKind ?? 'unknown'}`); }
        if (mismatches.length > 0) {
          throw bootstrapInputError(
            `Resolved ${pin.kind} metadata does not match the candidate pin for ${pin.package}@${pin.version} (${mismatches.join(', ')}).`,
            { reason: 'REGISTRY_PROVENANCE_UNSUPPORTED', ...diagnosticContext },
          );
        }
        let canonicalKeyFingerprint: string | undefined;
        if (exactPreserved && source.kind === 'registry' && (pin.sourceChannel || pin.sourceKeyFingerprint)) {
          if (!keyFingerprintMatches(source.verificationKey, pin.sourceKeyFingerprint)) {
            throw bootstrapInputError(
              `Configured Registry key does not match preserved provenance for ${pin.id} (${pin.package}@${pin.version}).`,
              { reason: 'REGISTRY_KEY_MISMATCH', ...diagnosticContext },
            );
          }
          canonicalKeyFingerprint = keyFingerprint(source.verificationKey);
        }
        let verification: { signatureStatus: 'verified' | 'unsigned' };
        try {
          verification = verifyResolvedArtifact(resolved, source, 'platform');
        } catch (error) {
          if (source.kind === 'registry' && error instanceof ErrorEnvelopeError) {
            if (error.envelope.code === 'KB_MARKETPLACE_SIGNATURE_INVALID') {
              const reason: BootstrapDiagnosticReason = resolved.signature
                ? 'REGISTRY_KEY_MISMATCH'
                : 'REGISTRY_PROVENANCE_UNSUPPORTED';
              throw bootstrapInputError(
                resolved.signature
                  ? `Registry signature verification failed for ${pin.id} (${pin.package}@${pin.version}).`
                  : `Registry bootstrap package ${pin.id} must have a verified Ed25519 signature.`,
                { reason, ...diagnosticContext },
              );
            }
            if (error.envelope.code === 'KB_MARKETPLACE_INTEGRITY_MISMATCH') {
              throw bootstrapInputError(
                `Registry integrity metadata is missing or invalid for ${pin.id} (${pin.package}@${pin.version}).`,
                { reason: 'REGISTRY_PROVENANCE_UNSUPPORTED', ...diagnosticContext },
              );
            }
          }
          throw error;
        }
        if (source.kind === 'registry' && verification.signatureStatus !== 'verified') {
          throw bootstrapInputError(
            `Registry bootstrap package ${pin.id} must have a verified Ed25519 signature.`,
            { reason: 'REGISTRY_PROVENANCE_UNSUPPORTED', ...diagnosticContext },
          );
        }
        if (pin.signatureStatus && pin.signatureStatus !== verification.signatureStatus) {
          throw bootstrapInputError(
            `Marketplace signature status changed for preserved entry ${pin.id}.`,
            { reason: 'REGISTRY_PROVENANCE_UNSUPPORTED', ...diagnosticContext },
          );
        }
        if (!preferCachedArchive) {
          try {
            await source.verifyArtifact(resolved, pin.sha256, { offline: request.pnpm.offline });
          } catch (error) {
            if (isOfflineArchiveCacheMiss(error)) {
              throw bootstrapInputError(
                `Marketplace archive for ${pin.id} (${pin.package}@${pin.version}) is unavailable in the local cache.`,
                { reason: 'REGISTRY_ARCHIVE_UNAVAILABLE', ...diagnosticContext },
              );
            }
            throw error;
          }
        }
        prepared.push({
          pin,
          source,
          resolved,
          signatureStatus: verification.signatureStatus,
          preferCachedArchive,
          ...(usedFallbackSource ? { preservedSourceUrl: pin.sourceUrl } : {}),
          ...(canonicalKeyFingerprint ? { canonicalKeyFingerprint } : {}),
        });
        progress.emit('materialize', source.kind, prepared.length, 'running');
      }

      const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
      const runtimeDependencies = collectBootstrapRuntimeDependencies(request.adapters, request.sealedArtifacts, request.platformRuntimeArtifacts);
      const marketplacePeerProviders = new Set(runtimeDependencies
        .filter(item => item.owner === 'marketplace' && item.dependencyType === 'peer')
        .map(item => item.package));
      const runtimeArchivePaths = runtimeDependencies.filter(item => item.owner === 'marketplace')
        .map(item => path.join(request.platformRuntimeCacheRoot, 'marketplace', 'packages', `${item.sha256}.tgz`));
      const transactionState = await snapshotMarketplaceState(scopeRoot, ctx.scope, lockPath, [
        path.join(scopeRoot, 'package.json'), path.join(scopeRoot, 'pnpm-workspace.yaml'), path.join(scopeRoot, 'pnpm-lock.yaml'),
        ...runtimeArchivePaths,
      ]);
      const completed: Array<{ source: MarketplaceSource; packageName: string }> = [];
      const stagedPackages: Array<{ pin: BootstrapCandidate; install: InstallResult; canonicalKeyFingerprint?: string }> = [];
      let verifiedLock: MarketplaceLock | undefined;
      try {
        for (const dependency of runtimeDependencies.filter(item => item.owner === 'marketplace')) {
          const match = dependency.source
            ? matchConfiguredSource(this.sources, { kind: dependency.source.kind, url: dependency.source.url })
            : { status: 'missing' as const };
          if (match.status === 'ambiguous') {
            throw bootstrapInputError(
              `Configured sources ambiguously match runtime dependency ${dependency.package}@${dependency.version}.`,
              {
                reason: 'REGISTRY_SOURCE_AMBIGUOUS',
                packageId: dependency.package,
                version: dependency.version,
                ...(dependency.source ? { expectedSource: { kind: dependency.source.kind, url: dependency.source.url } } : {}),
                configuredSources: this.sources.map(candidate => ({
                  kind: candidate.kind,
                  url: candidate.sourceUrl ?? candidate.registrySourceUrl ?? '',
                })),
              },
            );
          }
          const source = match.status === 'matched' ? match.source : undefined;
          if (!source?.prepareRuntimeDependency) {
            throw bootstrapInputError(`No configured source can materialize runtime dependency ${dependency.package}@${dependency.version}.`);
          }
          await source.prepareRuntimeDependency(dependency, scopeRoot, {
            offline: request.pnpm.offline,
            pnpm: request.pnpm,
            platformRuntimeCacheRoot: request.platformRuntimeCacheRoot,
            materializeProvider: marketplacePeerProviders.has(dependency.package),
          });
        }
        await this.writePreservedLocalEntries(lockPath, preservedRecords);
        // Phase 1 (acquisition): pre-materialize every direct tarball into
        // <platformRuntimeCacheRoot>/marketplace/packages/<sha256>.tgz via
        // scoped authenticated fetches BEFORE starting offline resolution.
        for (const item of prepared) {
          const preMaterialize = (item.source as {
            preMaterializeArtifact?: (
              pkg: Awaited<ReturnType<MarketplaceSource['resolve']>>,
              expectedSha256: string,
              options: { platformRuntimeCacheRoot: string; offline?: boolean },
            ) => Promise<string>;
          }).preMaterializeArtifact;
          if (typeof preMaterialize === 'function') {
            await preMaterialize.call(item.source, item.resolved, item.pin.sha256, {
              platformRuntimeCacheRoot: request.platformRuntimeCacheRoot,
              offline: request.pnpm.offline || item.preferCachedArchive,
            });
          }
        }
        // Phase 2 (resolution): run ONE isolated installBatch pass using the
        // pre-materialized file:// archives. Enforce pnpm --offline when the
        // caller requested offline mode (so online cold-store bootstraps can
        // still resolve unpinned transitive npm dependencies from the registry
        // while direct pins come strictly from the verified local archive cache).
        const resolutionPnpm = request.pnpm;
        const isMixedBatchCapable = (source: MarketplaceSource): boolean =>
          typeof source.installBatch === 'function'
          && 'supportsMixedOfflineBatch' in source
          && Boolean((source as { supportsMixedOfflineBatch?: boolean }).supportsMixedOfflineBatch);
        const mixedOfflineCapable = (
          prepared.find(item => isMixedBatchCapable(item.source))?.source
          ?? this.sources.find(isMixedBatchCapable)
        );
        const hasRegistryItems = prepared.some(item => item.source.kind === 'registry');
        const homogeneousSource = prepared.length >= 2 && prepared.every(item => item.source === prepared[0]?.source)
          ? prepared[0]?.source
          : undefined;
        // Route Registry-only (1+ items), mixed Registry+npm, and multi-pin batches
        // through ONE mandatory --offline installBatch resolver.
        const batchSource = (hasRegistryItems && mixedOfflineCapable)
          ? mixedOfflineCapable
          : prepared.length >= 2
            ? (homogeneousSource ?? mixedOfflineCapable)
            : mixedOfflineCapable;
        const canBatch = Boolean(prepared.length >= 1 && batchSource && typeof batchSource.installBatch === 'function');
        if (!canBatch && prepared.length > 0) {
          throw bootstrapInputError(
            'Mandatory single-pass offline bootstrap requires a batch-capable offline resolver source.',
          );
        }
        const batchSourceKind = batchSource === homogeneousSource && homogeneousSource ? homogeneousSource.kind : 'mixed';
        progress.emit('resolve', batchSourceKind, 0, 'running');
        let preinstalledByIndex: InstalledPackage[] | undefined;
        if (canBatch && batchSource?.installBatch) {
          preinstalledByIndex = await batchSource.installBatch(
            prepared.map(item => ({
              pkg: item.resolved,
              opts: {
                bootstrap: {
                  pnpm: resolutionPnpm,
                  platformRuntimeCacheRoot: request.platformRuntimeCacheRoot,
                  sealedArtifacts: request.sealedArtifacts,
                  platformRuntimeArtifacts: request.platformRuntimeArtifacts,
                  runtimeDependencies: item.pin.runtimeDependencies,
                  sha256: item.pin.sha256,
                  preferCachedArchive: true,
                },
              },
            })),
            scopeRoot,
          );
          if (preinstalledByIndex.length !== prepared.length) {
            throw bootstrapInputError(`Batch install returned ${preinstalledByIndex.length} packages for ${prepared.length} pins.`);
          }
          for (const item of prepared) {
            completed.push({ source: homogeneousSource && batchSource === homogeneousSource ? item.source : batchSource, packageName: item.pin.package });
          }
        }
        for (let idx = 0; idx < prepared.length; idx += 1) {
          const item = prepared[idx]!;
          const preinstalled = preinstalledByIndex?.[idx];
          const install = await this.installInScope(
            ctx,
            scopeRoot,
            [`${item.pin.package}@${item.pin.version}`],
            undefined,
            false,
            item.pin.kind,
            item.source.kind,
            item.pin.sourceChannel ?? 'ordered',
            undefined,
            lockPath,
            {
              source: item.source,
              resolved: item.resolved,
              expectedId: item.pin.id,
              sha256: item.pin.sha256,
              pnpm: resolutionPnpm,
              platformRuntimeCacheRoot: request.platformRuntimeCacheRoot,
              sealedArtifacts: request.sealedArtifacts,
              platformRuntimeArtifacts: request.platformRuntimeArtifacts,
              runtimeDependencies: item.pin.runtimeDependencies,
              enabled: item.pin.enabled,
              managedBy: item.pin.managedBy,
              deferCommit: true,
              ...(preinstalled ? { preinstalled } : {}),
              ...(item.preferCachedArchive || canBatch ? { preferCachedArchive: true } : {}),
              ...(item.preservedSourceUrl ? { preservedSourceUrl: item.preservedSourceUrl } : {}),
              ...(item.pin.expectedEntry ? { expectedEntry: item.pin.expectedEntry } : {}),
            },
          );
          stagedPackages.push({ pin: item.pin, install, ...(item.canonicalKeyFingerprint ? { canonicalKeyFingerprint: item.canonicalKeyFingerprint } : {}) });
          if (!preinstalled) {
            completed.push({ source: item.source, packageName: item.pin.package });
          }
        }
        progress.emit('verify', batchSourceKind, prepared.length, 'running');
        const stageVerifier = completed.find(item => item.source.kind === 'registry' && item.source.verifyBootstrapStage)?.source ??
          this.sources.find(source => source.verifyBootstrapStage);
        if (!stageVerifier?.verifyBootstrapStage) { throw bootstrapInputError('No configured Marketplace source can verify the staged sealed package graph.'); }
        await stageVerifier.verifyBootstrapStage(scopeRoot, request.sealedArtifacts, runtimeDependencies, request.platformRuntimeArtifacts, request.platformRuntimeCacheRoot);
        verifiedLock = await this.verifyBootstrapStageLock(lockPath, stagedPackages, preservedRecords);
        progress.emit('commit', batchSourceKind, prepared.length, 'running');
        for (const item of completed) { await item.source.commitInstall(item.packageName, scopeRoot); }
      } catch (error) {
        progress.emit('rollback', 'mixed', 0, 'failed');
        const rollbackErrors: unknown[] = [];
        for (const item of completed.reverse()) {
          try { await item.source.rollbackInstall(item.packageName, scopeRoot); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
        }
        try { await restoreMarketplaceState(transactionState); } catch (rollbackError) { rollbackErrors.push(rollbackError); }
        const failure = rollbackErrors.length
          ? new AggregateError([error, ...rollbackErrors], 'Marketplace adapter bootstrap rollback failed.') : error;
        if (findPackageManagerFailure(failure)) { throw new MarketplaceBootstrapInstallError(failure, rollbackErrors.length > 0); }
        throw failure;
      }

      if (!verifiedLock) { throw bootstrapInputError('Staged Marketplace lock verification did not complete.'); }

      progress.emit('complete', 'mixed', prepared.length, 'ok');
      return {
        schema: 'kb.marketplace.bootstrap-result/v1',
        installed: prepared.map(({ pin, source, signatureStatus, preservedSourceUrl }) => {
          const entry = pin.kind === 'plugin' ? verifiedLock.plugins[pin.id] : verifiedLock.adapters?.[pin.id];
          if (!entry || entry.source !== 'marketplace') { throw bootstrapInputError(`Staged Marketplace entry ${pin.id} disappeared after verification.`); }
          return {
            id: pin.id,
            kind: pin.kind,
            package: pin.package,
            version: pin.version,
            sha256: pin.sha256,
            integrity: pin.integrity,
            source: { kind: source.kind, url: normalizeBootstrapSourceUrl(preservedSourceUrl ?? source.sourceUrl ?? pin.sourceUrl) },
            signatureStatus,
            enabled: entry.enabled ?? true,
            ...(pin.kind === 'adapter' && 'managedBy' in entry && entry.managedBy === 'release-default'
              ? { managedBy: 'release-default' as const } : {}),
            resolvedPath: 'resolvedPath' in entry ? entry.resolvedPath : undefined,
          };
        }),
      };
      } catch (error) {
        progress.emit('complete', 'mixed', 0, 'failed');
        throw error;
      } finally {
        progress.stop();
      }
    }, request.mutationLock);
  }

  private async writePreservedLocalEntries(lockPath: string, records: BootstrapPreservedRecord[]): Promise<void> {
    const localEntries = records.filter(record => record.entry.source === 'local');
    if (localEntries.length === 0) { return; }
    const diagnostics = new DiagnosticCollector();
    const lock = await readMarketplaceLockAtPath(lockPath, diagnostics, 'platform') ?? createEmptyLock();
    if (diagnostics.getEvents().some(event => event.severity === 'error')) {
      throw bootstrapInputError('Staged Marketplace lock is invalid before local entries can be preserved.');
    }
    for (const record of localEntries) {
      const localEntry = record.entry as Extract<MarketplaceEntry | MarketplaceAdapterEntry, { source: 'local' }>;
      if (record.kind === 'adapter') {
        const adapterEntry = localEntry as Extract<MarketplaceAdapterEntry, { source: 'local' }>;
        (lock.adapters ??= {})[record.id] = {
          source: 'local',
          link: adapterEntry.link,
          enabled: adapterEntry.enabled ?? true,
          ...(adapterEntry.package ? { package: adapterEntry.package } : {}),
          ...(adapterEntry.artifactSha256 ? { artifactSha256: adapterEntry.artifactSha256 } : {}),
          ...(adapterEntry.version ? { version: adapterEntry.version } : {}),
          ...(adapterEntry.integrity ? { integrity: adapterEntry.integrity } : {}),
        };
      } else {
        lock.plugins[record.id] = localEntry;
      }
    }
    await writeMarketplaceLockAtPath(lockPath, lock, 'platform');
  }

  private async verifyBootstrapStageLock(
    lockPath: string,
    stagedPackages: Array<{ pin: BootstrapCandidate; install: InstallResult; canonicalKeyFingerprint?: string }>,
    preservedRecords: BootstrapPreservedRecord[],
  ): Promise<MarketplaceLock> {
    const diagnostics = new DiagnosticCollector();
    const lock = await readMarketplaceLockAtPath(lockPath, diagnostics, 'platform');
    if (!lock || diagnostics.getEvents().some(event => event.severity === 'error')) {
      throw bootstrapInputError('Staged Marketplace lock failed validation after package installation.');
    }
    const expectedIds = new Set([...preservedRecords.map(record => record.id), ...stagedPackages.map(item => item.pin.id)]);
    for (const [kind, entries] of [['plugin', lock.plugins], ['adapter', lock.adapters ?? {}]] as const) {
      for (const [id, entry] of Object.entries(entries)) {
        if (entry.source === 'marketplace' || entry.source === 'local') {
          if (!expectedIds.has(id)) { throw bootstrapInputError(`Staged Marketplace lock contains unrequested ${kind} ${id}.`); }
        }
        if (entry.source === 'local' && !this.allowLocalPaths) {
          throw bootstrapInputError(`Staged Marketplace lock contains local ${kind} ${id} outside local topology.`);
        }
      }
    }
    for (const record of preservedRecords) {
      const managedDefaultReplaced = record.kind === 'adapter' && 'managedBy' in record.entry &&
        record.entry.managedBy === 'release-default' && stagedPackages.some(({ pin }) =>
          pin.id === record.id && pin.kind === 'adapter' && pin.managedBy === 'release-default');
      if (managedDefaultReplaced) { continue; }
      const entry = record.kind === 'plugin' ? lock.plugins[record.id] : lock.adapters?.[record.id];
      if (!entry || entry.source !== record.entry.source || entry.enabled !== record.entry.enabled) {
        throw bootstrapInputError(`Staged Marketplace lock did not preserve ${record.id} state.`);
      }
      if (record.entry.source === 'local' && (!('link' in entry) || entry.link !== record.entry.link)) {
        throw bootstrapInputError(`Staged Marketplace lock did not preserve local link ${record.id}.`);
      }
      if (record.entry.source === 'marketplace') {
        const expected = record.entry as unknown as Record<string, unknown>;
        const actual = entry as unknown as Record<string, unknown>;
        const stagedCanonicalFp = stagedPackages.find(item => item.pin.id === record.id)?.canonicalKeyFingerprint;
        for (const [field, value] of Object.entries(expected)) {
          if (field === 'resolvedPath') { continue; }
          if (field === 'marketplaceSourceKeyFingerprint' && stagedCanonicalFp && actual[field] === stagedCanonicalFp) { continue; }
          if (JSON.stringify(actual[field]) !== JSON.stringify(value)) {
            throw bootstrapInputError(`Staged Marketplace lock did not preserve ${field} for ${record.id}.`);
          }
        }
      }
    }
    for (const { pin, install, canonicalKeyFingerprint } of stagedPackages) {
      const entry = pin.kind === 'plugin' ? lock.plugins[pin.id] : lock.adapters?.[pin.id];
      const installEntry = install.installed.find(item => item.id === pin.id);
      const archiveSha256 = entry && 'artifactSha256' in entry ? entry.artifactSha256 : undefined;
      const managedBy = entry && pin.kind === 'adapter' && 'managedBy' in entry && entry.managedBy === 'release-default'
        ? 'release-default' : undefined;
      if (!entry || entry.source !== 'marketplace' || !('package' in entry) ||
        entry.package !== pin.package || entry.version !== pin.version || entry.integrity !== pin.integrity ||
        archiveSha256 !== pin.sha256 || entry.enabled !== pin.enabled || managedBy !== pin.managedBy ||
        !installEntry || installEntry.version !== pin.version || installEntry.primaryKind !== pin.kind) {
        throw bootstrapInputError(`Staged Marketplace entry ${pin.id} does not match the verified pin.`);
      }
      const expectedEntry = pin.expectedEntry;
      if (expectedEntry) {
        const expected = expectedEntry as unknown as Record<string, unknown>;
        const actual = entry as unknown as Record<string, unknown>;
        for (const [field, value] of Object.entries(expected)) {
          if (field === 'resolvedPath') { continue; }
          if (field === 'marketplaceSourceKeyFingerprint' && canonicalKeyFingerprint && actual[field] === canonicalKeyFingerprint) { continue; }
          if (JSON.stringify(actual[field]) !== JSON.stringify(value)) {
            throw bootstrapInputError(`Staged Marketplace entry ${pin.id} changed preserved ${field} metadata.`);
          }
        }
      }
      const manifestPath = path.join(installEntry.packageRoot, 'package.json');
      let manifest: { name?: unknown; version?: unknown };
      try { manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as typeof manifest; }
      catch { throw bootstrapInputError(`Staged package manifest is missing for ${pin.package}.`); }
      if (manifest.name !== pin.package || manifest.version !== pin.version) {
        throw bootstrapInputError(`Staged package manifest does not match ${pin.package}@${pin.version}.`);
      }
      if ('resolvedPath' in entry && entry.resolvedPath) {
        const resolvedPath = path.resolve(this.roots.platformRoot, entry.resolvedPath);
        const relative = path.relative(path.resolve(this.roots.platformRoot), resolvedPath);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          throw bootstrapInputError(`Staged install path for ${pin.id} escapes the platform root.`);
        }
        const realRoot = await fs.realpath(this.roots.platformRoot);
        const realPath = await fs.realpath(resolvedPath);
        const realRelative = path.relative(realRoot, realPath);
        if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
          throw bootstrapInputError(`Staged install path for ${pin.id} resolves outside the platform root.`);
        }
      }
    }
    return lock;
  }

  registryCatalogStatus(): { configured: boolean; trustedInstallAvailable: boolean } {
    return {
      configured: Boolean(this.registryCatalog),
      trustedInstallAvailable: this.hasTrustedRegistryInstallSource(),
    };
  }

  listRegistryCatalogPackages(query?: string): Promise<Array<Awaited<ReturnType<MarketplaceRegistryCatalog['listPackages']>>[number]> | { packages: []; configured: false }> {
    if (!this.registryCatalog) {
      if (this.hasValidNonRegistrySource()) {
        return Promise.resolve({ packages: [], configured: false });
      }
      return Promise.reject(this.registryCatalogConfigurationError());
    }
    return this.registryCatalog.listPackages(query);
  }

  getRegistryCatalogPackage(handle: string, name: string) {
    if (!this.registryCatalog) { return Promise.reject(this.registryCatalogConfigurationError()); }
    return this.registryCatalog.getPackage(handle, name);
  }

  private hasValidNonRegistrySource(): boolean {
    return this.sources.some(source => source.kind === 'npm');
  }

  private hasTrustedRegistryInstallSource(): boolean {
    const catalog = this.registryCatalog;
    if (!catalog) { return false; }
    const urls = catalog.registryUrls && catalog.registryUrls.length > 0
      ? catalog.registryUrls
      : (catalog.registryUrl ? [catalog.registryUrl] : []);
    const normalizedCatalogUrls = new Set(
      urls.map(url => normalizeSourceUrl(url)).filter((u): u is string => Boolean(u)),
    );
    if (normalizedCatalogUrls.size === 0) { return false; }
    return this.sources.some(source => source.kind === 'registry' && source.verificationKey?.trim() &&
      source.registrySourceUrl && normalizedCatalogUrls.has(normalizeSourceUrl(source.registrySourceUrl) ?? ''));
  }

  private registryCatalogConfigurationError(): ErrorEnvelopeError {
    return new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_INVALID', {
      details: { path: 'marketplace.sources' },
    }));
  }

  private registryUpdateConfigurationError(entry: MarketplaceLock['plugins'][string], packageId: string): ErrorEnvelopeError {
    const url = 'marketplaceSourceUrl' in entry ? entry.marketplaceSourceUrl ?? '(missing URL)' : '(missing URL)';
    const fingerprint = 'marketplaceSourceKeyFingerprint' in entry
      ? entry.marketplaceSourceKeyFingerprint ?? '(missing key fingerprint)'
      : '(missing key fingerprint)';
    const channel = 'marketplaceSourceChannel' in entry ? entry.marketplaceSourceChannel ?? 'missing channel' : 'missing channel';
    return new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_INVALID', {
      details: { path: 'marketplace.sources' },
      message: `The configured Registry no longer matches the source recorded for "${packageId}" (${url}, ${fingerprint}, ${channel}).`,
      hint: `Restore the recorded Registry source and ordered channel, or reinstall "${packageId}" from its intended source.`,
    }));
  }

  // -------------------------------------------------------------------------
  // Install
  // -------------------------------------------------------------------------

  async install(
    ctx: ScopeContext,
    specs: string[],
    opts?: { dev?: boolean; shareToken?: string; replace?: boolean },
  ): Promise<InstallResult> {
    if (specs.some(spec => spec.startsWith('kb:'))) {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        details: { field: 'specs' },
        message: 'Marketplace install specs do not use the Registry CLI "kb:" prefix.',
        hint: 'Use the Marketplace package identity, for example "@scope/name", without the "kb:" prefix.',
      }));
    }
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    return this.withScopeMutation(scopeRoot, ctx.scope, () => this.installInScope(ctx, scopeRoot, specs, opts, false));
  }

  /** Install one exact Registry adapter release into the platform graph. */
  async installAdapter(spec: string): Promise<InstallResult> {
    this.requireTrustedRegistryInstallSource();
    if (!getExactSpecVersion(spec)) {
      throw new InvalidEntityError('Registry adapter installation requires a canonical identity and exact version.');
    }
    const ctx: ScopeContext = { scope: 'platform' };
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    return this.withScopeMutation(scopeRoot, 'platform', () => this.installInScope(ctx, scopeRoot, [spec], undefined, false, 'adapter', 'registry', 'catalog'));
  }

  /** Install one exact Registry plugin release into the target scope (no npm fallback). */
  async installRegistryPackage(
    ctx: ScopeContext,
    requestOrSpec: string | RegistryInstallRequest,
    opts?: RegistryInstallOptions,
  ): Promise<InstallResult> {
    this.requireTrustedRegistryInstallSource();
    const request: RegistryInstallRequest = typeof requestOrSpec === 'string'
      ? { spec: requestOrSpec }
      : requestOrSpec;
    const spec = typeof request.spec === 'string' ? request.spec.trim() : '';
    if (!spec || spec.startsWith('kb:')) {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        details: { field: 'spec' },
        message: spec.startsWith('kb:')
          ? 'Marketplace install specs do not use the Registry CLI "kb:" prefix.'
          : 'Registry plugin installation requires a canonical identity and exact version.',
        hint: 'Use a canonical package identity with an exact version, for example "@scope/name@1.0.0".',
      }));
    }
    if (/\s/.test(spec)) {
      throw new InvalidEntityError('Registry plugin installation requires a single canonical identity and exact version.');
    }
    const requestedVersion = getExactSpecVersion(spec);
    if (!requestedVersion) {
      throw new InvalidEntityError('Registry plugin installation requires a canonical identity and exact version.');
    }
    const requestedIdentity = stripSpecVersion(spec);
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    return this.withScopeMutation(scopeRoot, ctx.scope, () =>
      this.installRegistryPackageInScope(ctx, scopeRoot, {
        ...request,
        spec,
        requestedIdentity,
        requestedVersion,
      }, opts),
    );
  }

  private async installRegistryPackageInScope(
    ctx: ScopeContext,
    scopeRoot: string,
    request: RegistryInstallRequest & { requestedIdentity: string; requestedVersion: string },
    opts?: RegistryInstallOptions,
  ): Promise<InstallResult> {
    const { spec, requestedIdentity, requestedVersion } = request;
    const allowDowngrade = request.allowDowngrade === true;
    const replaceLink = request.replaceLink === true;
    const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
    const lock = await readLockOrThrow(scopeRoot, ctx.scope, ctx.scope, lockPath);

    // Step 2: Lookup existing plugin entry by canonical identity (reject adapter or ambiguous matches).
    const existingMatch = findExistingPluginLockEntry(lock, requestedIdentity);
    if (existingMatch.kind === 'adapter') {
      throw new MarketplaceConflictError(
        'adapter_replace_unsupported',
        `"${requestedIdentity}" is currently installed as an adapter ("${existingMatch.id}"). Plugin Registry cutover cannot replace an adapter entry.`,
        'Manage adapter entries with the adapter installation workflow.',
        { package: requestedIdentity, scope: ctx.scope, matchedId: existingMatch.id },
      );
    }
    if (existingMatch.kind === 'ambiguous') {
      throw new MarketplaceConflictError(
        'ambiguous_identity',
        `"${requestedIdentity}" matches multiple lock entries (${existingMatch.ids.join(', ')}). Refusing ambiguous replacement.`,
        'Remove duplicate legacy aliases from .kb/marketplace.lock before retrying.',
        { package: requestedIdentity, scope: ctx.scope, matches: existingMatch.ids.join(',') },
      );
    }
    const existingEntry = existingMatch.kind === 'found' ? existingMatch.entry : null;
    const existingKey = existingMatch.kind === 'found' ? existingMatch.id : requestedIdentity;
    const actualPinRevision = computeEntryPinRevision(existingKey, existingEntry);

    // Step 3: Optimistic concurrency guards inside lock (zero side effects on mismatch).
    if (request.expectedPinRevision !== undefined && request.expectedPinRevision !== actualPinRevision) {
      throw new MarketplaceConflictError(
        'pin_revision_mismatch',
        `Package "${requestedIdentity}" changed since it was last read (expected pinRevision ${request.expectedPinRevision}, current ${actualPinRevision}).`,
        'Re-read the installed package state and retry with the updated expectedPinRevision.',
        {
          package: requestedIdentity,
          scope: ctx.scope,
          expectedPinRevision: request.expectedPinRevision,
          currentPinRevision: actualPinRevision,
        },
      );
    }
    if (request.expectedCurrentVersion !== undefined) {
      const currentVersion = existingEntry?.version;
      if (currentVersion !== request.expectedCurrentVersion) {
        throw new MarketplaceConflictError(
          'current_version_mismatch',
          `Package "${requestedIdentity}" version changed (expected ${request.expectedCurrentVersion}, current ${currentVersion ?? 'absent'}).`,
          'Re-read the installed package version and retry with the current expectedCurrentVersion.',
          {
            package: requestedIdentity,
            scope: ctx.scope,
            expectedCurrentVersion: request.expectedCurrentVersion,
            currentVersion: currentVersion ?? 'absent',
          },
        );
      }
    }

    // Step 4: Local link guard (source directory is untouched).
    if (existingEntry?.source === 'local' && !replaceLink) {
      throw new MarketplaceConflictError(
        'local_link_active',
        `"${requestedIdentity}" is currently linked from a local path ("${existingEntry.link}"). Refusing to replace it without --replace-link.`,
        `Re-run with \`kb marketplace install ${spec} --replace-link --scope ${ctx.scope}\`. Your local source directory will not be deleted.`,
        {
          package: requestedIdentity,
          scope: ctx.scope,
          link: existingEntry.link,
        },
      );
    }

    // Step 5: Resolve exact Registry release (no npm fallback).
    const registrySources = this.sources.filter(candidate => candidate.kind === 'registry');
    let source: MarketplaceSource | undefined;
    let resolved: Awaited<ReturnType<MarketplaceSource['resolve']>> | undefined;
    const sourceResults: string[] = [];
    for (const candidateSource of registrySources) {
      const result = await candidateSource.resolveIdentity(spec);
      if (result.status === 'not-found-owned') {
        const yanked = await this.checkCatalogVersionYanked(requestedIdentity, requestedVersion);
        if (yanked) {
          throw new MarketplaceVersionError('VERSION_YANKED', requestedIdentity, existingEntry?.version ?? '', requestedVersion);
        }
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_IDENTITY_RESERVED', {
          details: { package: spec, scope: ctx.scope },
        }));
      }
      if (result.status === 'not-found-unowned') {
        sourceResults.push(`${candidateSource.kind}: ${result.status}`);
        continue;
      }
      if ((result.package as { yanked?: boolean }).yanked === true) {
        throw new MarketplaceVersionError('VERSION_YANKED', requestedIdentity, existingEntry?.version ?? '', requestedVersion);
      }
      sourceResults.push(`${candidateSource.kind}: found`);
      source = candidateSource;
      resolved = { ...result.package, source: 'marketplace' };
      break;
    }
    if (!source || !resolved) {
      const yanked = await this.checkCatalogVersionYanked(requestedIdentity, requestedVersion);
      if (yanked) {
        throw new MarketplaceVersionError('VERSION_YANKED', requestedIdentity, existingEntry?.version ?? '', requestedVersion);
      }
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_PLUGIN_NOT_FOUND', {
        details: { plugin: spec },
        cause: sourceResults.join('; '),
      }));
    }

    if (resolved.primaryKind !== 'plugin') {
      throw new InvalidEntityError(
        `Marketplace plugin installation requires a Registry package classified as "plugin"; "${resolved.id}" is "${resolved.primaryKind ?? 'unknown'}".`,
      );
    }
    const expectedRegistryIdentity = resolved.canonicalIdentity ?? resolved.id;
    if (requestedIdentity !== expectedRegistryIdentity) {
      throw new InvalidEntityError(
        `Registry resolved "${expectedRegistryIdentity}" for requested identity "${requestedIdentity}".`,
      );
    }
    if (requestedVersion !== resolved.version) {
      throw new InvalidEntityError(
        `Registry resolved version "${resolved.version}" for explicitly requested version "${requestedVersion}".`,
      );
    }

    // Check catalog yanked status even if the resolved response omitted it.
    if (await this.checkCatalogVersionYanked(expectedRegistryIdentity, resolved.version)) {
      throw new MarketplaceVersionError('VERSION_YANKED', expectedRegistryIdentity, existingEntry?.version ?? '', resolved.version);
    }

    // Signature & official-namespace trust policy (always fail-closed on invalid signature).
    const verification = verifyResolvedArtifact(resolved, source, ctx.scope);

    // Version comparison matrix against existing non-local entry.
    const existingPackageRoot = existingEntry
      ? (await this.resolveEntryPath(scopeRoot, existingEntry).catch(() => undefined)) ?? null
      : null;
    if (existingEntry && existingEntry.source !== 'local') {
      const installedVersion = existingEntry.version;
      if (!semver.valid(installedVersion) || !semver.valid(resolved.version)) {
        throw new MarketplaceVersionError('INVALID_VERSION', resolved.id, installedVersion, resolved.version);
      }
      const order = semver.compare(resolved.version, installedVersion);
      if (order === 0) {
        if (resolved.integrity !== existingEntry.integrity) {
          throw new MarketplaceVersionError('INTEGRITY_MISMATCH', resolved.id, installedVersion, resolved.version);
        }
        // P1-02 & P1-03: Idempotent fast path requires canonical key match AND verified operational artifact
        // (path exists, plugin kind, matching manifest id & version, and matching treeIntegrity when recorded).
        const strategy = this.strategies.get('plugin');
        const isCanonicalKey = existingKey === expectedRegistryIdentity;
        let operational = false;
        if (isCanonicalKey && existingPackageRoot) {
          const exists = await fs.access(existingPackageRoot).then(() => true, () => false);
          if (exists && (await this.detectKind(existingPackageRoot).catch(() => null)) === 'plugin') {
            const detectedId = strategy?.resolveId
              ? await strategy.resolveId(existingPackageRoot).catch(() => null)
              : expectedRegistryIdentity;
            const pkgVersion = await fs.readFile(path.join(existingPackageRoot, 'package.json'), 'utf8')
              .then(raw => (JSON.parse(raw) as { version?: unknown }).version)
              .catch(() => undefined);
            const expectedTree = 'treeIntegrity' in existingEntry ? existingEntry.treeIntegrity : undefined;
            const actualTree = expectedTree
              ? await computePackageIntegrity(existingPackageRoot).catch(() => undefined)
              : undefined;
            operational = detectedId === expectedRegistryIdentity
              && pkgVersion === existingEntry.version
              && (!expectedTree || actualTree === expectedTree);
          }
        }
        if (operational) {
          if (opts?.preCommitGuard) {
            await opts.preCommitGuard({
              ctx,
              canonicalId: existingKey,
              existingEntry,
              existingPackageRoot,
              stagedPackageRoot: existingPackageRoot,
              targetPrimaryKind: 'plugin',
              targetProvides: existingEntry.provides ?? ['plugin'],
              targetVersion: existingEntry.version,
              targetIntegrity: existingEntry.integrity,
              signatureStatus: verification.signatureStatus,
            });
          }
          // P0-04: Complete any interrupted post-commit sibling cleanup on idempotent retry.
          if (!this.extensionStore) {
            const ownedDir = resolveOwnedRegistryVersionDir(scopeRoot, existingEntry);
            if (ownedDir) {
              const activeDirName = path.basename(ownedDir.versionDir);
              const siblings = await fs.readdir(ownedDir.packageDir).catch(() => [] as string[]);
              for (const sibling of siblings) {
                if (sibling === activeDirName) { continue; }
                await fs.rm(path.join(ownedDir.packageDir, sibling), { recursive: true, force: true }).catch(() => undefined);
              }
            }
          }
          return {
            installed: [{
              spec,
              id: existingKey,
              version: existingEntry.version,
              primaryKind: 'plugin',
              provides: existingEntry.provides ?? ['plugin'],
              packageRoot: existingPackageRoot!,
              scope: ctx.scope,
              source: 'registry',
              signatureStatus: verification.signatureStatus,
              ...('treeIntegrity' in existingEntry && existingEntry.treeIntegrity ? { treeIntegrity: existingEntry.treeIntegrity } : {}),
              pinRevision: actualPinRevision,
            }],
            warnings: [],
            scope: ctx.scope,
          };
        }
        // Otherwise fall through to staging/commit to canonicalize or repair the installation.
      }
      if (order < 0 && !allowDowngrade) {
        throw new MarketplaceVersionError('DOWNGRADE_NOT_ALLOWED', resolved.id, installedVersion, resolved.version);
      }
    }

    // Stage BEFORE touching existing artifacts, config, or lock.
    const usesExtensionStore = this.extensionStore !== undefined;
    const encodedId = encodeURIComponent(expectedRegistryIdentity);
    const stageToken = crypto.randomUUID();
    const versionedRoot = path.join(scopeRoot, '.kb', 'registry-packages', encodedId);
    const stageRoot = path.join(versionedRoot, `${resolved.version}-${stageToken}`);
    let committed = false;
    try {
      const result = usesExtensionStore
        ? await this.installInStore(
          resolved,
          ctx.scope,
          ctx.scope === 'project' ? source.dependencyRegistryUrl : undefined,
          ctx.scope === 'platform',
          resolved.downloadUrl ? source.getArtifactRequestHeaders?.(resolved.downloadUrl) : undefined,
          { scopeRoot, scope: ctx.scope, lockPath, lock },
        )
        : await (async () => {
          await fs.mkdir(stageRoot, { recursive: true });
          return source.install(resolved, stageRoot);
        })();

      let verifiedArtifactSha256 = result.artifactSha256;
      let rehydratedStoreDigest = false;
      if (usesExtensionStore && !verifiedArtifactSha256) {
        if (!source.rehydrateArtifactSha256) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
            details: { package: result.id, scope: ctx.scope },
            message: 'The immutable extension-store entry has no archive SHA-256 and its source cannot verify and match the exact archive.',
          }));
        }
        verifiedArtifactSha256 = await source.rehydrateArtifactSha256(resolved, result.packageRoot);
        rehydratedStoreDigest = true;
      }
      if (usesExtensionStore && verifiedArtifactSha256 && source.verifyArtifact) {
        await source.verifyArtifact(resolved, verifiedArtifactSha256);
      }
      if (usesExtensionStore && rehydratedStoreDigest && verifiedArtifactSha256) {
        if (!this.extensionStore?.backfillArtifactSha256 || !resolved.integrity) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
            details: { package: result.id, scope: ctx.scope },
            message: 'The verified archive digest could not be tied to the immutable extension-store identity.',
          }));
        }
        await this.extensionStore.backfillArtifactSha256({
          name: resolved.id,
          version: resolved.version,
          expectedIntegrity: resolved.integrity,
          artifactSha256: verifiedArtifactSha256,
        });
      }

      const primaryKind = await this.detectKind(result.packageRoot);
      if (primaryKind === null) {
        throw new InvalidEntityError(
          `Package "${result.id}" (resolved from "${spec}") is not a valid KB Labs entity — no plugin/adapter/workflow manifest found. Nothing was installed.`,
        );
      }
      this.assertScopeAllowsKind(ctx.scope, primaryKind);
      if (primaryKind !== 'plugin') {
        throw new InvalidEntityError(
          `Marketplace plugin installation requires an installed manifest classified as "plugin"; "${result.id}" is "${primaryKind}".`,
        );
      }

      const strategy = this.strategies.get(primaryKind);
      const canonicalId = strategy?.resolveId
        ? await strategy.resolveId(result.packageRoot)
        : result.id;
      if (!canonicalId) {
        throw new InvalidEntityError(
          `Package "${result.id}" (resolved from "${spec}") does not declare a canonical entity ID.`,
        );
      }
      if (canonicalId !== expectedRegistryIdentity) {
        throw new InvalidEntityError(
          `Package requested as "${expectedRegistryIdentity}" declares manifest identity "${canonicalId}".`,
        );
      }
      const provides = strategy ? await strategy.extractProvides(result.packageRoot) : [primaryKind];

      const archiveSha256 = verifiedArtifactSha256;
      if (!archiveSha256 || !/^[a-f0-9]{64}$/.test(archiveSha256)) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
          details: { package: result.id, scope: ctx.scope },
          message: 'Marketplace source did not provide a verified archive SHA-256.',
        }));
      }

      // Step 6: Pre-commit guard (P0.6 authProvider check BEFORE touching lock, config, or active artifacts).
      if (opts?.preCommitGuard) {
        await opts.preCommitGuard({
          ctx,
          canonicalId,
          existingEntry,
          existingPackageRoot,
          stagedPackageRoot: result.packageRoot,
          targetPrimaryKind: primaryKind,
          targetProvides: provides,
          targetVersion: result.version,
          targetIntegrity: result.integrity,
          signatureStatus: verification.signatureStatus,
        });
      }

      // Step 7: Atomic durable commit of .kb/marketplace.lock (tmp + fsync + rename).
      // Preserve existing enabled state; NEVER delete existing local link source directory.
      const trust: 'trusted' | 'untrusted' = verification.signatureStatus === 'verified' ? 'trusted' : 'untrusted';
      const packagePath = usesExtensionStore ? undefined : relativeToRoot(scopeRoot, result.packageRoot);
      const treeIntegrity = await computePackageIntegrity(result.packageRoot);
      const entry = createMarketplaceEntry({
        version: result.version,
        integrity: result.integrity,
        artifactSha256: archiveSha256,
        ...(treeIntegrity ? { treeIntegrity } : {}),
        primaryKind,
        provides,
        trust,
        signature: resolved.signature,
        marketplaceSignatureSubject: resolved.signatureSubject,
        marketplaceSource: source.kind,
        marketplaceSourceUrl: source.sourceUrl || source.registrySourceUrl
          ? normalizeBootstrapSourceUrl(source.sourceUrl ?? source.registrySourceUrl!)
          : undefined,
        marketplaceSourceChannel: 'catalog',
        marketplaceSourceKeyFingerprint: verification.signatureStatus === 'verified'
          ? keyFingerprint(source.verificationKey)
          : undefined,
        signatureStatus: verification.signatureStatus,
        enabled: existingEntry?.enabled ?? true,
        source: 'marketplace',
        package: result.id,
        resolvedPath: packagePath,
      });

      const nextLock: MarketplaceLock = lock
        ? { ...lock, plugins: { ...lock.plugins }, ...(lock.adapters ? { adapters: { ...lock.adapters } } : {}) }
        : createEmptyLock();
      // P1-02: Reconcile any legacy alias key atomically when committing the canonical identity.
      if (existingKey !== canonicalId && existingKey in nextLock.plugins) {
        delete nextLock.plugins[existingKey];
      }
      nextLock.plugins[canonicalId] = {
        ...entry,
        enabled: existingEntry?.enabled ?? entry.enabled ?? true,
      } as MarketplaceLock['plugins'][string];
      if (!usesExtensionStore) {
        await source.commitInstall(result.id, stageRoot);
      }
      await writeMarketplaceLockDurable(lockPath, nextLock, ctx.scope);
      committed = true;

      if (!this.extensionStore) {
        await this.cacheManifest(scopeRoot, canonicalId, result.packageRoot, primaryKind, result.integrity, undefined, ctx.scope, lockPath);
        if (existingKey !== canonicalId) {
          await removeCacheEntry(scopeRoot, existingKey, ctx.scope, lockPath).catch(() => undefined);
        }
      }

      const warnings: string[] = [];
      if (strategy?.afterInstall) {
        try {
          await strategy.afterInstall(canonicalId, result.packageRoot, this, ctx);
        } catch (err) {
          warnings.push(`afterInstall for ${canonicalId}: ${(err as Error).message}`);
        }
      }

      // Idempotent post-commit cleanup: prune superseded staged version directories (never local link dirs).
      if (!usesExtensionStore) {
        const activeDirName = path.basename(stageRoot);
        const siblings = await fs.readdir(versionedRoot).catch(() => [] as string[]);
        for (const sibling of siblings) {
          if (sibling === activeDirName) { continue; }
          await fs.rm(path.join(versionedRoot, sibling), { recursive: true, force: true }).catch(() => undefined);
        }
      }

      const committedPinRevision = computeEntryPinRevision(canonicalId, nextLock.plugins[canonicalId]);
      return {
        installed: [{
          spec,
          id: canonicalId,
          version: result.version,
          primaryKind,
          provides,
          packageRoot: result.packageRoot,
          scope: ctx.scope,
          source: 'registry',
          signatureStatus: verification.signatureStatus,
          ...(treeIntegrity ? { treeIntegrity } : {}),
          pinRevision: committedPinRevision,
        }],
        warnings,
        scope: ctx.scope,
      };
    } catch (error) {
      if (!committed && !usesExtensionStore) {
        await source.rollbackInstall(resolved.id, stageRoot).catch(() => undefined);
        await fs.rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }
  }

  private async checkCatalogVersionYanked(identity: string, version: string): Promise<boolean> {
    if (!this.registryCatalog) { return false; }
    const normalized = identity.startsWith('@') ? identity.slice(1) : identity;
    const slashIdx = normalized.indexOf('/');
    if (slashIdx <= 0 || slashIdx === normalized.length - 1) { return false; }
    const handle = normalized.slice(0, slashIdx);
    const name = normalized.slice(slashIdx + 1);
    try {
      const pkg = await this.registryCatalog.getPackage(handle, name);
      if (!pkg || (pkg.meta.identity && pkg.meta.identity !== identity)) {
        return false;
      }
      return pkg.versions.some((v) => v.version === version && v.yanked === true) === true;
    } catch {
      return false;
    }
  }

  private requireTrustedRegistryInstallSource(): void {
    if (!this.hasTrustedRegistryInstallSource()) { throw this.registryCatalogConfigurationError(); }
  }

  private async installInScope(
    ctx: ScopeContext,
    scopeRoot: string,
    specs: string[],
    opts?: { dev?: boolean; shareToken?: string; replace?: boolean },
    isUpdate = false,
    expectedKind?: EntityKind,
    requiredSource?: MarketplaceSourceKind,
    sourceChannel: 'ordered' | 'catalog' = 'ordered',
    updatePins?: Map<string, { id: string; entry: MarketplaceLock['plugins'][string] }>,
    resolvedLockPath?: string,
    bootstrap?: { source: MarketplaceSource; resolved: Awaited<ReturnType<MarketplaceSource['resolve']>>; expectedId: string; sha256: string; pnpm: MarketplaceBootstrapRequest['pnpm']; platformRuntimeCacheRoot: string; sealedArtifacts: MarketplaceBootstrapRequest['sealedArtifacts']; platformRuntimeArtifacts: MarketplaceBootstrapRequest['platformRuntimeArtifacts']; runtimeDependencies?: MarketplaceBootstrapRuntimeDependency[]; enabled: boolean; managedBy?: 'release-default'; deferCommit: boolean; preinstalled?: InstalledPackage; preferCachedArchive?: boolean; preservedSourceUrl?: string; expectedEntry?: MarketplaceLock['plugins'][string] | NonNullable<MarketplaceLock['adapters']>[string] },
  ): Promise<InstallResult> {
    const installed: InstallResultEntry[] = [];
    const warnings: string[] = [];
    const diagnostics: MarketplaceDiagnostic[] = [];
    if (specs.some(spec => spec.startsWith('kb:'))) {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
        details: { field: 'specs' },
        message: 'Marketplace install specs do not use the Registry CLI "kb:" prefix.',
        hint: 'Use the Marketplace package identity, for example "@scope/name", without the "kb:" prefix.',
      }));
    }
    const lockPath = resolvedLockPath ?? await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
    const lock = await readLockOrThrow(scopeRoot, ctx.scope, ctx.scope, lockPath);

    const hasRegistrySource = this.sources.some(configuredSource => configuredSource.kind === 'registry');
    const restrictPluginsToRegistry = !bootstrap && hasRegistrySource;

    for (const spec of specs) {
      if (!bootstrap && isLocalInstallSpec(spec)) {
        if (!this.allowLocalPaths) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'specs' },
            message: `Local path install "${spec}" is only allowed in local deployment topology.`,
            hint: 'Publish the package to the Marketplace Registry or switch to local topology.',
          }));
        }
        const localStoreRoot = this.extensionStore
          ? path.join(path.dirname(this.extensionStore.entriesDir), 'local')
          : path.join(scopeRoot, '.kb', 'local-packages');
        const prepared = await prepareLocalPackageInstall(spec, localStoreRoot);
        const primaryKind = await this.detectKind(prepared.packageRoot);
        if (primaryKind === null) {
          await fs.rm(prepared.packageRoot, { recursive: true, force: true });
          throw new InvalidEntityError(
            `Cannot install local package "${prepared.id}" (${spec}) — no valid plugin/adapter/workflow manifest found.`,
          );
        }
        this.assertScopeAllowsKind(ctx.scope, primaryKind);
        const strategy = this.strategies.get(primaryKind);
        const provides = strategy ? await strategy.extractProvides(prepared.packageRoot) : [primaryKind];
        const canonicalId = (strategy?.resolveId ? await strategy.resolveId(prepared.packageRoot) : null) ?? prepared.id;

        const existingEntry = lock?.plugins[canonicalId] ?? lock?.adapters?.[canonicalId];
        if (existingEntry && existingEntry.source === 'marketplace' && !opts?.replace) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'specs' },
            message: `"${canonicalId}" is currently installed from marketplace (${existingEntry.version}). Refusing to overwrite with a local build without --replace.`,
            hint: `Re-run with \`kb marketplace install ${spec} --replace --scope ${ctx.scope}\` to replace it with your local build.`,
          }));
        }

        const entry = createMarketplaceEntry({
          version: prepared.version,
          integrity: prepared.integrity,
          artifactSha256: prepared.artifactSha256,
          resolvedPath: prepared.packageRoot,
          source: 'local',
          primaryKind,
          provides,
          enabled: existingEntry?.enabled ?? true,
          package: prepared.id,
        });
        await addToMarketplaceLockAtPath(lockPath, canonicalId, entry, ctx.scope);
        await this.cacheManifest(scopeRoot, canonicalId, prepared.packageRoot, primaryKind, prepared.integrity, undefined, ctx.scope, lockPath);
        if (strategy?.afterInstall) {
          await strategy.afterInstall(canonicalId, prepared.packageRoot, this, ctx);
        }
        installed.push({
          spec,
          id: canonicalId,
          version: prepared.version,
          primaryKind,
          provides,
          packageRoot: prepared.packageRoot,
          scope: ctx.scope,
          source: 'local',
          signatureStatus: 'not-applicable',
        });
        continue;
      }
      const updatePin = updatePins?.get(spec);
      let candidateSources = bootstrap ? [bootstrap.source] : [
        ...this.sources.filter(candidate => candidate.kind === 'registry'),
        ...this.sources.filter(candidate => candidate.kind !== 'registry'),
      ];
      if (updatePin?.entry.source === 'marketplace' && updatePin.entry.marketplaceSource === 'registry') {
        const { entry, id } = updatePin;
        if (!entry.marketplaceSourceUrl || !entry.marketplaceSourceChannel) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_PROVENANCE_REQUIRED', {
            details: { package: id, scope: ctx.scope },
          }));
        }
        if (entry.marketplaceSourceChannel !== 'ordered' && entry.marketplaceSourceChannel !== 'catalog') {
          throw this.registryUpdateConfigurationError(entry, id);
        }
        if (entry.signatureStatus === 'unsigned' && !entry.marketplaceSourceKeyFingerprint) {
          if (
            isOfficialNamespaceValue(id)
            || isOfficialNamespaceValue(entry.package)
            || isOfficialNamespaceValue(entry.marketplaceSignatureSubject)
          ) {
            throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_PROVENANCE_REQUIRED', {
              details: { package: id, scope: ctx.scope },
            }));
          }
          const match = matchConfiguredSource(this.sources, {
            kind: 'registry',
            url: entry.marketplaceSourceUrl!,
          });
          if (match.status !== 'matched') { throw this.registryUpdateConfigurationError(entry, id); }
          candidateSources = [match.source];
        } else {
          if (!entry.marketplaceSourceKeyFingerprint) {
            throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_PROVENANCE_REQUIRED', {
              details: { package: id, scope: ctx.scope },
            }));
          }
          const match = matchConfiguredSource(this.sources, {
            kind: 'registry',
            url: entry.marketplaceSourceUrl!,
            keyFingerprint: entry.marketplaceSourceKeyFingerprint,
          });
          if (match.status !== 'matched') { throw this.registryUpdateConfigurationError(entry, id); }
          candidateSources = [match.source];
        }
      }
      let source: MarketplaceSource | undefined = bootstrap?.source;
      let resolved: Awaited<ReturnType<MarketplaceSource['resolve']>> | undefined = bootstrap?.resolved;
      const sourceResults: string[] = [];
      let blockedNpmPluginFallback = false;
      for (const configuredSource of bootstrap ? [] : candidateSources) {
        if (requiredSource && configuredSource.kind !== requiredSource) { continue; }
        if (restrictPluginsToRegistry && expectedKind === 'plugin' && configuredSource.kind === 'npm') {
          blockedNpmPluginFallback = true;
          continue;
        }
        const candidateSource = opts?.shareToken && configuredSource.withShareToken
          ? configuredSource.withShareToken(opts.shareToken)
          : configuredSource;
        const result = await candidateSource.resolveIdentity(spec);
        if (result.status === 'not-found-owned') {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_IDENTITY_RESERVED', { details: { package: spec, scope: ctx.scope } }));
        }
        if (result.status === 'not-found-unowned') {
          sourceResults.push(`${candidateSource.kind}: ${result.status}`);
          continue;
        }
        sourceResults.push(`${candidateSource.kind}: found`);
        source = candidateSource;
        resolved = { ...result.package, source: 'marketplace' };
        break;
      }
      if (!source || !resolved) {
        if (blockedNpmPluginFallback) {
          throw pluginRegistryRequiredError(spec, ctx.scope);
        }
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_PLUGIN_NOT_FOUND', {
          details: { plugin: spec },
          cause: sourceResults.join('; '),
        }));
      }
      if (restrictPluginsToRegistry && source.kind === 'npm' && (expectedKind === 'plugin' || resolved.primaryKind === 'plugin')) {
        throw pluginRegistryRequiredError(spec, ctx.scope);
      }
      if (updatePin?.entry.source === 'marketplace' && updatePin.entry.marketplaceSource === 'registry' &&
        (resolved.id !== updatePin.entry.package || (resolved.canonicalIdentity ?? resolved.id) !== updatePin.id)) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_PACKAGE_INVALID', {
          message: `Registry update for "${updatePin.id}" resolved canonical identity "${resolved.canonicalIdentity ?? resolved.id}".`,
          hint: `Keep the installed Registry identity unchanged and reinstall "${updatePin.id}" only if you intend to replace it.`,
        }));
      }
      if (expectedKind && resolved.primaryKind !== expectedKind) {
        throw new InvalidEntityError(`Marketplace ${expectedKind} installation requires a Registry package classified as "${expectedKind}"; "${resolved.id}" is "${resolved.primaryKind ?? 'unknown'}".`);
      }
      const expectedRegistryIdentity = resolved.canonicalIdentity ?? resolved.id;
      if (!bootstrap && requiredSource === 'registry' && stripSpecVersion(spec) !== expectedRegistryIdentity) {
        throw new InvalidEntityError(`Registry resolved "${expectedRegistryIdentity}" for requested identity "${stripSpecVersion(spec)}".`);
      }
      const requestedVersion = getExactSpecVersion(spec);
      if (requiredSource === 'registry' && requestedVersion !== resolved.version) {
        throw new InvalidEntityError(`Registry resolved version "${resolved.version}" for explicitly requested version "${requestedVersion ?? ''}".`);
      }
      if (!resolved.primaryKind) {
        throw new PackageClassificationError(
          resolved.id,
          resolved.version,
        );
      }
      const verification = verifyResolvedArtifact(resolved, source, ctx.scope);
      if (!bootstrap && !isUpdate && source.kind === 'registry' && expectedRegistryIdentity) {
        const existingMatch = findExistingPluginLockEntry(lock, expectedRegistryIdentity);
        if (existingMatch.kind === 'ambiguous') {
          throw new MarketplaceConflictError(
            'ambiguous_identity',
            `"${expectedRegistryIdentity}" matches multiple lock entries (${existingMatch.ids.join(', ')}). Refusing ambiguous replacement.`,
            'Remove duplicate legacy aliases from .kb/marketplace.lock before retrying.',
            { package: expectedRegistryIdentity, scope: ctx.scope, matches: existingMatch.ids.join(',') },
          );
        }
        if (existingMatch.kind === 'adapter' && (expectedKind === 'plugin' || resolved.primaryKind === 'plugin')) {
          throw new MarketplaceConflictError(
            'adapter_replace_unsupported',
            `"${expectedRegistryIdentity}" is currently installed as an adapter ("${existingMatch.id}"). Plugin Registry cutover cannot replace an adapter entry.`,
            'Manage adapter entries with the adapter installation workflow.',
            { package: expectedRegistryIdentity, scope: ctx.scope, matchedId: existingMatch.id },
          );
        }
        if (existingMatch.kind === 'found' && existingMatch.entry.source === 'local') {
          throw new MarketplaceConflictError(
            'local_link_active',
            `"${expectedRegistryIdentity}" is currently linked from a local path ("${existingMatch.entry.link}"). Refusing to replace it without --replace-link.`,
            `Re-run with \`kb marketplace install ${spec} --replace-link --scope ${ctx.scope}\`. Your local source directory will not be deleted.`,
            {
              package: expectedRegistryIdentity,
              scope: ctx.scope,
              link: existingMatch.entry.link,
            },
          );
        }
      }
      const installedPin = findInstalledPin(
        lock,
        resolved.id,
        requiredSource === 'registry' ? expectedRegistryIdentity : undefined,
      );
      if (installedPin) {
        const installedVersion = installedPin.version;
        if (!semver.valid(installedVersion) || !semver.valid(resolved.version)) {
          throw new MarketplaceVersionError('INVALID_VERSION', resolved.id, installedVersion, resolved.version);
        }
        const order = semver.compare(resolved.version, installedVersion);
        if (order === 0 && resolved.integrity !== installedPin.integrity) {
          throw new MarketplaceVersionError('INTEGRITY_MISMATCH', resolved.id, installedVersion, resolved.version);
        }
        if (order < 0 || (isUpdate && order === 0)) {
          throw new MarketplaceVersionError('VERSION_NOT_HIGHER', resolved.id, installedVersion, resolved.version);
        }
      }
      // Project plugin pins use the shared version store (ADR-0048). Marketplace
      // plugin entry packages also use it at platform scope: adding them to the
      // installed platform root would make pnpm re-resolve the sealed graph.
      // Platform adapters remain in the platform graph for runtime resolution.
      const usesExtensionStore = this.extensionStore !== undefined &&
        (ctx.scope === 'project' || resolved.primaryKind === 'plugin');
      const marketplaceState = usesExtensionStore ? [] : await snapshotMarketplaceState(scopeRoot, ctx.scope, lockPath);
      const result = usesExtensionStore
        ? await this.installInStore(
          resolved,
          ctx.scope,
          ctx.scope === 'project' ? source.dependencyRegistryUrl : undefined,
          ctx.scope === 'platform',
          resolved.downloadUrl ? source.getArtifactRequestHeaders?.(resolved.downloadUrl) : undefined,
          { scopeRoot, scope: ctx.scope, lockPath, lock },
        )
        : bootstrap?.preinstalled
          ? bootstrap.preinstalled
          : await source.install(resolved, scopeRoot, bootstrap ? {
          bootstrap: { pnpm: bootstrap.pnpm, platformRuntimeCacheRoot: bootstrap.platformRuntimeCacheRoot, sealedArtifacts: bootstrap.sealedArtifacts, platformRuntimeArtifacts: bootstrap.platformRuntimeArtifacts, runtimeDependencies: bootstrap.runtimeDependencies, sha256: bootstrap.sha256, ...(bootstrap.preferCachedArchive ? { preferCachedArchive: true } : {}) },
        } : opts);
      let verifiedArtifactSha256 = result.artifactSha256;
      let rehydratedStoreDigest = false;
      if (usesExtensionStore && !verifiedArtifactSha256) {
        if (!source.rehydrateArtifactSha256) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
            details: { package: result.id, scope: ctx.scope },
            message: 'The immutable extension-store entry has no archive SHA-256 and its source cannot verify and match the exact archive. Install into a fresh platform root with `kb-create install --platform-root NEW_ROOT`, then retry Marketplace installation; the existing entry was left unchanged.',
          }));
        }
        try {
          verifiedArtifactSha256 = await source.rehydrateArtifactSha256(resolved, result.packageRoot, {
            ...(bootstrap ? { expectedSha256: bootstrap.sha256, offline: bootstrap.pnpm.offline || Boolean(bootstrap.preferCachedArchive) } : {}),
          });
          rehydratedStoreDigest = true;
        } catch {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
            details: { package: result.id, scope: ctx.scope },
            message: 'The immutable extension-store entry could not be matched byte-for-byte to a source archive with the same published integrity. Install into a fresh platform root with `kb-create install --platform-root NEW_ROOT`, then retry Marketplace installation; the existing entry was left unchanged.',
          }));
        }
      }
      if (bootstrap && verifiedArtifactSha256 && verifiedArtifactSha256 !== bootstrap.sha256) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
          details: { package: result.id, scope: ctx.scope },
          message: 'The immutable extension-store entry archive digest does not match the sealed Marketplace pin.',
        }));
      }
      if (usesExtensionStore && verifiedArtifactSha256 && source.verifyArtifact) {
        await source.verifyArtifact(resolved, bootstrap?.sha256 ?? verifiedArtifactSha256, { ...(bootstrap ? { offline: bootstrap.pnpm.offline || Boolean(bootstrap.preferCachedArchive) } : {}) });
      }
      if (usesExtensionStore && rehydratedStoreDigest && verifiedArtifactSha256) {
        if (!this.extensionStore?.backfillArtifactSha256 || !resolved.integrity) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
            details: { package: result.id, scope: ctx.scope },
            message: 'The verified archive digest could not be tied to the immutable extension-store identity.',
          }));
        }
        await this.extensionStore.backfillArtifactSha256({
          name: resolved.id,
          version: resolved.version,
          expectedIntegrity: resolved.integrity,
          artifactSha256: verifiedArtifactSha256,
        });
      }
      let canonicalId: string | null | undefined;
      try {

      // Detect primary kind via strategies. A null result means the installed
      // package is not a KB Labs entity (no plugin/adapter/... manifest) —
      // fail loudly and roll back the npm install instead of recording a bogus
      // lock entry (B-021).
      const primaryKind = await this.detectKind(result.packageRoot);
      if (primaryKind === null) {
        throw new InvalidEntityError(
          `Package "${result.id}" (resolved from "${spec}") is not a valid KB Labs entity — ` +
          `no plugin/adapter/workflow manifest found. Nothing was installed.`,
        );
      }
      this.assertScopeAllowsKind(ctx.scope, primaryKind);
      if (restrictPluginsToRegistry && source.kind === 'npm' && primaryKind === 'plugin') {
        throw pluginRegistryRequiredError(spec, ctx.scope);
      }
      if (expectedKind && primaryKind !== expectedKind) {
        throw new InvalidEntityError(`Marketplace ${expectedKind} installation requires an installed manifest classified as "${expectedKind}"; "${result.id}" is "${primaryKind}".`);
      }

      const strategy = this.strategies.get(primaryKind);
      canonicalId = strategy?.resolveId
        ? await strategy.resolveId(result.packageRoot)
        : result.id;
      if (!canonicalId) {
        throw new InvalidEntityError(
          `Package "${result.id}" (resolved from "${spec}") does not declare a canonical entity ID. ` +
          'Declare the ID in its KB manifest and retry the install.',
        );
      }
      const expectedCanonicalId = bootstrap?.expectedId ?? resolved.canonicalIdentity ?? resolved.id;
      if (canonicalId !== expectedCanonicalId) {
        throw new InvalidEntityError(
          `Package requested as "${expectedCanonicalId}" declares manifest identity "${canonicalId}". ` +
          `Publish the package with matching Registry identity and manifest ID, then rerun "kb marketplace install ${spec}".`,
        );
      }
      const provides = strategy
        ? await strategy.extractProvides(result.packageRoot)
        : [primaryKind];

      const trust: 'trusted' | 'untrusted' = verification.signatureStatus === 'verified' ? 'trusted' : 'untrusted';

      const archiveSha256 = bootstrap?.sha256 ?? verifiedArtifactSha256;
      if (!archiveSha256 || !/^[a-f0-9]{64}$/.test(archiveSha256)) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
          details: { package: result.id, scope: ctx.scope },
          message: 'Marketplace source did not provide a verified archive SHA-256.',
        }));
      }

      // Write to marketplace.lock
      const entryOptions = {
        version: result.version,
        integrity: result.integrity,
        artifactSha256: archiveSha256,
        managedBy: bootstrap?.managedBy,
        primaryKind,
        provides,
        trust,
        signature: resolved.signature,
        marketplaceSignatureSubject: resolved.signatureSubject,
        marketplaceSource: source.kind,
        marketplaceSourceUrl: bootstrap?.preservedSourceUrl
          ? normalizeBootstrapSourceUrl(bootstrap.preservedSourceUrl)
          : source.sourceUrl || source.registrySourceUrl
            ? normalizeBootstrapSourceUrl(source.sourceUrl ?? source.registrySourceUrl!) : undefined,
        marketplaceSourceChannel: source.kind === 'registry' ? sourceChannel : undefined,
        marketplaceSourceKeyFingerprint: source.kind === 'registry' && verification.signatureStatus === 'verified'
          ? keyFingerprint(source.verificationKey) : undefined,
        signatureStatus: verification.signatureStatus,
        enabled: bootstrap?.enabled,
      };
      const packagePath = relativeToRoot(scopeRoot, result.packageRoot);
      const entrySource = resolved.source;
      const treeIntegrity = entrySource === 'marketplace'
        && !(bootstrap?.expectedEntry && bootstrap.expectedEntry.treeIntegrity === undefined)
        ? await computePackageIntegrity(result.packageRoot)
        : undefined;
      const entry = entrySource === 'marketplace'
        ? createMarketplaceEntry({ ...entryOptions, ...(treeIntegrity ? { treeIntegrity } : {}), source: 'marketplace', package: result.id, resolvedPath: usesExtensionStore ? undefined : packagePath })
        : createMarketplaceEntry({ ...entryOptions, source: 'local', resolvedPath: packagePath });

      await addToMarketplaceLockAtPath(lockPath, canonicalId, entry, ctx.scope);

      // Cache manifest
      if (!this.extensionStore) {
        await this.cacheManifest(scopeRoot, canonicalId, result.packageRoot, primaryKind, result.integrity, undefined, ctx.scope, lockPath);
      }

      // Run post-install hook
      if (strategy?.afterInstall) {
        try {
          await strategy.afterInstall(canonicalId, result.packageRoot, this, ctx);
        } catch (err) {
          warnings.push(`afterInstall for ${canonicalId}: ${(err as Error).message}`);
        }
      }

      installed.push({
        spec,
        id: canonicalId,
        version: result.version,
        primaryKind,
        provides,
        packageRoot: result.packageRoot,
        scope: ctx.scope,
        source: source.kind,
        signatureStatus: verification.signatureStatus,
      });
      if (!usesExtensionStore && !bootstrap?.deferCommit) {await source.commitInstall(result.id, scopeRoot);}
      } catch (error) {
        if (!usesExtensionStore && !(bootstrap?.deferCommit && bootstrap?.preinstalled)) {
          const rollbackErrors: unknown[] = [];
          try {
            await source.rollbackInstall(result.id, scopeRoot);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
          try {
            await restoreMarketplaceState(marketplaceState);
          } catch (rollbackError) {
            rollbackErrors.push(rollbackError);
          }
          if (rollbackErrors.length > 0) {
            throw new MarketplaceInstallRollbackError(
              result.id, ctx.scope, source.kind, scopeRoot, error,
              new AggregateError(rollbackErrors, 'Marketplace install rollback failed'),
            );
          }
        }
        throw error;
      }
    }

    return { installed, warnings, scope: ctx.scope, diagnostics: diagnostics.length ? diagnostics : undefined };
  }

  // -------------------------------------------------------------------------
  // Uninstall
  // -------------------------------------------------------------------------

  async uninstall(ctx: ScopeContext, packageIds: string[]): Promise<void> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    await this.withScopeMutation(scopeRoot, ctx.scope, () => this.uninstallInScope(ctx, scopeRoot, packageIds));
  }

  private async uninstallInScope(ctx: ScopeContext, scopeRoot: string, packageIds: string[]): Promise<void> {
    const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
    for (const id of packageIds) {
      // Look up the entry first — if not tracked we skip source removal (idempotent).
      const lock = await readLockOrThrow(scopeRoot, ctx.scope, ctx.scope, lockPath);
      const entry = lock?.plugins[id] ?? lock?.adapters?.[id] ?? null;

      if (!entry) {
        throw pluginNotInstalled(id, ctx.scope);
      }

      // Run pre-uninstall hook
      const packageRoot = await this.resolveEntryPath(scopeRoot, entry);
      const fallbackKind: EntityKind | undefined = entry.primaryKind ?? (lock?.adapters && id in lock.adapters ? 'adapter' : undefined);
      const kind = packageRoot ? await this.detectKindForExistingEntry(packageRoot, fallbackKind) : (fallbackKind ?? null);
      const strategy = kind ? this.strategies.get(kind) : undefined;
      if (strategy?.beforeUninstall) {
        await strategy.beforeUninstall(id, this, ctx);
      }

      const packageName = entry.source === 'local' ? undefined : ('package' in entry ? (entry.package ?? id) : id);

      await removeFromMarketplaceLockAtPath(lockPath, id, ctx.scope);
      await removeCacheEntry(scopeRoot, id, ctx.scope, lockPath);
      const versionedRoot = resolveOwnedRegistryVersionDir(scopeRoot, entry);
      if (versionedRoot) {
        await fs.rm(versionedRoot.versionDir, { recursive: true, force: true }).catch(() => undefined);
        const remaining = await fs.readdir(versionedRoot.packageDir).catch(() => [] as string[]);
        if (remaining.length === 0) {
          await fs.rmdir(versionedRoot.packageDir).catch(() => undefined);
        }
      } else if (!this.extensionStore && packageName) {
        const source = entry.source === 'marketplace' ? this.sources.find(item => item.kind === entry.marketplaceSource) : this.sources[0];
        if (source) { await source.remove(packageName, scopeRoot); }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Link / Unlink
  // -------------------------------------------------------------------------

  async link(
    ctx: ScopeContext,
    packagePath: string,
    sourceManifest?: unknown,
    opts?: { external?: boolean },
  ): Promise<InstallResultEntry> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    return this.withScopeMutation(scopeRoot, ctx.scope, () => this.linkInScope(ctx, scopeRoot, packagePath, sourceManifest, opts));
  }

  private async linkInScope(
    ctx: ScopeContext,
    scopeRoot: string,
    packagePath: string,
    sourceManifest?: unknown,
    opts?: { external?: boolean },
  ): Promise<InstallResultEntry> {
    const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
    const absPath = path.resolve(scopeRoot, packagePath);
    const lexicalOutsideScope = !isPathInside(path.resolve(scopeRoot), absPath);
    if (lexicalOutsideScope && !(opts?.external === true && this.allowLocalPaths)) {
      throw new Error(
        `Path "${packagePath}" is outside ${ctx.scope} root "${scopeRoot}" — refusing to link`,
      );
    }
    const realScopeRoot = await fs.realpath(scopeRoot);
    const realAbsPath = await fs.realpath(absPath);
    const realStat = await fs.stat(realAbsPath);
    if (!realStat.isDirectory()) {
      throw new Error(`Path "${packagePath}" is not a directory — refusing to link`);
    }
    const outsideScope = !isPathInside(realScopeRoot, realAbsPath);

    // Path traversal guard (symlink-safe via realpath) — linked path must be
    // within the scope root unless external: true is passed in local topology.
    if (outsideScope && !(opts?.external === true && this.allowLocalPaths)) {
      throw new Error(
        `Path "${packagePath}" is outside ${ctx.scope} root "${scopeRoot}" — refusing to link`,
      );
    }

    const pkgJson = JSON.parse(
      await fs.readFile(path.join(realAbsPath, 'package.json'), 'utf-8'),
    );
    const id: string = pkgJson.name;
    const version: string = pkgJson.version ?? '0.0.0';

    // Scaffold can link a package before its TypeScript entry has been built.
    // In that case the caller supplies the generated manifest; it is still
    // validated here and becomes the canonical source for lock/cache metadata.
    const manifest = sourceManifest && isManifestV3(sourceManifest)
      ? sourceManifest as ManifestV3
      : undefined;
    const primaryKind = manifest ? 'plugin' : await this.detectKind(realAbsPath);
    if (primaryKind === null) {
      throw new InvalidEntityError(
        `Cannot link "${id}" (${realAbsPath}) — not a valid KB Labs entity ` +
        `(no plugin/adapter/workflow manifest found).`,
      );
    }
    this.assertScopeAllowsKind(ctx.scope, primaryKind);

    const strategy = this.strategies.get(primaryKind);
    const provides = manifest
      ? extractEntityKinds(manifest)
      : strategy
        ? await strategy.extractProvides(realAbsPath)
        : [primaryKind];

    const integrity = await computeIntegrity(realAbsPath);
    const resolvedId = manifest?.id ?? (strategy?.resolveId ? await strategy.resolveId(realAbsPath) : null);
    const canonicalId = resolvedId ?? id;

    const entry = createMarketplaceEntry({
      version,
      integrity,
      resolvedPath: outsideScope ? realAbsPath : relativeToRoot(realScopeRoot, realAbsPath),
      source: 'local',
      ...(primaryKind === 'adapter' && typeof id === 'string' && VALID_NPM_PACKAGE_NAME.test(id)
        ? { package: id }
        : {}),
      primaryKind,
      provides,
    });

    await addToMarketplaceLockAtPath(lockPath, canonicalId, entry, ctx.scope);
    await this.cacheManifest(scopeRoot, canonicalId, realAbsPath, primaryKind, integrity, manifest, ctx.scope, lockPath);

    if (strategy?.afterInstall) {
      await strategy.afterInstall(canonicalId, realAbsPath, this, ctx);
    }

    return { id: canonicalId, version, primaryKind, provides, packageRoot: realAbsPath, scope: ctx.scope, source: 'local', signatureStatus: 'not-applicable' };
  }

  async unlink(ctx: ScopeContext, packageId: string): Promise<void> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    await this.withScopeMutation(scopeRoot, ctx.scope, async () => {
      const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
      await removeFromMarketplaceLockAtPath(lockPath, packageId, ctx.scope);
      await removeCacheEntry(scopeRoot, packageId, ctx.scope, lockPath);
    });
  }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------

  async update(ctx: ScopeContext, packageIds?: string[]): Promise<InstallResult> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    return this.withScopeMutation(scopeRoot, ctx.scope, async () => {
      const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
      const lock = await readLockOrThrow(scopeRoot, ctx.scope, ctx.scope, lockPath);
      if (!lock) {
        return { installed: [], warnings: ['No marketplace.lock found'], scope: ctx.scope };
      }

      const ids = packageIds ?? Object.keys(lock.plugins);
      const warnings = packageIds
        ?.filter(id => !(id in lock.plugins))
        .map(id => `Plugin ${id} is not installed in the ${ctx.scope} scope and cannot be updated.`) ?? [];
      const updatePins = new Map<string, { id: string; entry: MarketplaceLock['plugins'][string] }>();
      const specs = ids.filter(id => id in lock.plugins).map(id => {
        const entry = lock.plugins[id]!;
        if (entry.source === 'marketplace' && entry.package) { updatePins.set(entry.package, { id, entry }); }
        return entry.package!;
      });

      const result = await this.installInScope(ctx, scopeRoot, specs, undefined, true, 'plugin', undefined, 'ordered', updatePins, lockPath);
      return { ...result, warnings: [...warnings, ...result.warnings] };
    });
  }

  // -------------------------------------------------------------------------
  // Enable / Disable
  // -------------------------------------------------------------------------

  async enable(ctx: ScopeContext, packageId: string): Promise<void> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    await this.withScopeMutation(scopeRoot, ctx.scope, async () => {
      const ok = await enablePlugin(scopeRoot, packageId, ctx.scope);
      if (!ok) {
        throw pluginNotInstalled(packageId, ctx.scope);
      }
    });
  }

  async disable(ctx: ScopeContext, packageId: string): Promise<void> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    await this.withScopeMutation(scopeRoot, ctx.scope, async () => {
      const ok = await disablePlugin(scopeRoot, packageId, ctx.scope);
      if (!ok) {
        throw pluginNotInstalled(packageId, ctx.scope);
      }
    });
  }

  private async withScopeMutation<T>(scopeRoot: string, scope: MarketplaceScope, action: () => Promise<T>, externalLock?: { path: string; token: string }): Promise<T> {
    const derivedLockPath = await resolveMarketplaceMutationLockPath(scopeRoot, scope);
    const expectedLockPath = externalLock
      ? path.resolve(externalLock.path)
      : derivedLockPath;
    if (externalLock && (scope !== 'platform' || expectedLockPath !== derivedLockPath)) {
      throw bootstrapInputError('Marketplace mutation lock path does not match the platform install root.');
    }
      const previous = this.mutationTails.get(expectedLockPath) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const tail = new Promise<void>(resolve => { release = resolve; });
    const queuedTail = previous.then(() => tail);
    this.mutationTails.set(expectedLockPath, queuedTail);

    await previous;
    try {
      return await withMarketplaceMutationFileLock(expectedLockPath, externalLock?.token, action, {
        allowStaleReclaim: scope === 'project',
      });
    } finally {
      this.localMetaCache.clear();
      release();
      if (this.mutationTails.get(expectedLockPath) === queuedTail) {
        this.mutationTails.delete(expectedLockPath);
      }
    }
  }

  private async installInStore(
    resolved: Awaited<ReturnType<PackageSource['resolve']>>,
    scope: MarketplaceScope,
    registryUrl?: string,
    usePlatformNpmrc = false,
    artifactHeaders?: Record<string, string>,
    currentLock?: { scopeRoot: string; scope: MarketplaceScope; lockPath: string; lock: MarketplaceLock | null },
  ): Promise<InstalledPackage> {
    const store = this.extensionStore;
    if (!store) {
      throw new Error('Extension store is not configured. Restart the platform with `kb-create start`.');
    }
    const request = {
      name: resolved.id,
      version: resolved.version,
      kind: 'plugin' as const,
      ...(resolved.downloadUrl ? { spec: resolved.downloadUrl } : {}),
      ...(resolved.integrity ? { expectedIntegrity: resolved.integrity } : {}),
      ...(registryUrl ? { registryUrl } : {}),
      ...(usePlatformNpmrc ? { usePlatformNpmrc: true } : {}),
      ...(usePlatformNpmrc ? { requireExplicitSpec: true } : {}),
      ...(artifactHeaders && Object.keys(artifactHeaders).length > 0 ? { artifactHeaders } : {}),
    };
    let entry: Awaited<ReturnType<typeof store.resolve>>;
    try {
      entry = await store.resolve(request);
    } catch (error) {
      if (!(error instanceof IntegrityMismatchError)) {
        throw error;
      }
      const healed = await this.tryHealOrphanedStoreEntry(store, resolved, scope, currentLock);
      if (!healed) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
          details: { package: resolved.id, scope },
          hint: `Do not replace ${resolved.id}@${resolved.version} if it is referenced by an active lock. Verify the source publication and active marketplace locks, then run "kb marketplace install ${resolved.id} --scope ${scope}" after resolving the mismatch.`,
        }));
      }
      try {
        entry = await store.resolve(request);
      } catch (retryError) {
        if (retryError instanceof IntegrityMismatchError) {
          throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
            details: { package: resolved.id, scope },
            hint: `Do not use this version. Verify the source publication for "${resolved.id}@${resolved.version}", then run "kb marketplace install ${resolved.id} --scope ${scope}" after correcting it.`,
          }));
        }
        throw retryError;
      }
    }
    return {
      id: entry.entry.name,
      version: entry.entry.version,
      packageRoot: entry.packageRoot,
      integrity: entry.entry.integrity,
      artifactSha256: entry.entry.artifactSha256,
    };
  }

  private async tryHealOrphanedStoreEntry(
    store: IExtensionStore,
    resolved: Awaited<ReturnType<PackageSource['resolve']>>,
    scope: MarketplaceScope,
    currentLock?: { scopeRoot: string; scope: MarketplaceScope; lockPath: string; lock: MarketplaceLock | null },
  ): Promise<boolean> {
    if (!resolved.integrity) { return false; }
    let existing: Awaited<ReturnType<typeof store.lookup>>;
    try {
      existing = await store.lookup({ name: resolved.id, version: resolved.version });
    } catch {
      return false;
    }
    if (!existing || existing.entry.integrity === resolved.integrity) {
      return false;
    }
    const refStatus = await this.checkStoreEntryReferences(store, resolved.id, resolved.version, currentLock);
    if (refStatus === 'referenced') {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
        details: { package: resolved.id, scope },
        hint: `Do not replace ${resolved.id}@${resolved.version} while it is referenced by an active lock. Verify the source publication or run "kb marketplace remove ${resolved.id} --scope ${scope}" first, then retry installation.`,
      }));
    }
    if (refStatus === 'unverifiable') {
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_INTEGRITY_MISMATCH', {
        details: { package: resolved.id, scope },
        hint: `Verify all active marketplace locks and project registry entries before retrying "kb marketplace install ${resolved.id}@${resolved.version} --scope ${scope}".`,
      }));
    }
    const resolvedEntriesDir = path.resolve(store.entriesDir);
    const resolvedEntryDir = path.resolve(existing.entryDir);
    if (!isPathInside(resolvedEntriesDir, resolvedEntryDir) || path.dirname(resolvedEntryDir) !== resolvedEntriesDir) {
      return false;
    }
    try {
      const stat = await fs.lstat(resolvedEntryDir);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        return false;
      }
      await fs.rm(resolvedEntryDir, { recursive: true, force: true });
    } catch {
      return false;
    }
    this.logger.warn('Purged orphaned extension-store entry with mismatched integrity before reinstall', {
      package: resolved.id,
      version: resolved.version,
      scope,
      entryDir: resolvedEntryDir,
      staleIntegrity: existing.entry.integrity,
      expectedIntegrity: resolved.integrity,
    });
    return true;
  }

  private async checkStoreEntryReferences(
    store: IExtensionStore,
    packageId: string,
    version: string,
    current?: { scopeRoot: string; scope: MarketplaceScope; lockPath: string; lock: MarketplaceLock | null },
  ): Promise<StoreReferenceCheck> {
    const checkedLockPaths = new Set<string>();
    if (current) {
      checkedLockPaths.add(path.resolve(current.lockPath));
      if (lockReferencesPackageVersion(current.lock, packageId, version)) {
        return 'referenced';
      }
    }

    const platformRootResolved = path.resolve(this.roots.platformRoot);
    const targets: Array<{ root: string; scope: MarketplaceScope }> = [
      { root: this.roots.platformRoot, scope: 'platform' },
    ];
    if (this.roots.projectRoot && path.resolve(this.roots.projectRoot) !== platformRootResolved) {
      targets.push({ root: this.roots.projectRoot, scope: 'project' });
    }
    if (current && path.resolve(current.scopeRoot) !== platformRootResolved) {
      targets.push({ root: current.scopeRoot, scope: current.scope });
    }

    // Check every project registered alongside the shared store (<KB_HOME>/projects.json).
    const projectsJsonPath = path.join(path.dirname(store.root), 'projects.json');
    try {
      const raw = await fs.readFile(projectsJsonPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { projects?: unknown }).projects)) {
        return 'unverifiable';
      }
      for (const record of (parsed as { projects: unknown[] }).projects) {
        if (!record || typeof record !== 'object' || typeof (record as { path?: unknown }).path !== 'string') {
          return 'unverifiable';
        }
        const projectPath = (record as { path: string }).path;
        if (!path.isAbsolute(projectPath)) {
          return 'unverifiable';
        }
        if (path.resolve(projectPath) !== platformRootResolved) {
          targets.push({ root: projectPath, scope: 'project' });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return 'unverifiable';
      }
    }

    for (const target of targets) {
      let lockPath: string;
      try {
        lockPath = await resolveMarketplaceLockPath(target.root, target.scope);
      } catch {
        return 'unverifiable';
      }
      const normalizedLockPath = path.resolve(lockPath);
      if (checkedLockPaths.has(normalizedLockPath)) { continue; }
      checkedLockPaths.add(normalizedLockPath);
      let targetLock: MarketplaceLock | null;
      try {
        targetLock = await readLockOrThrow(target.root, target.scope, target.scope, lockPath);
      } catch {
        return 'unverifiable';
      }
      if (lockReferencesPackageVersion(targetLock, packageId, version)) {
        return 'referenced';
      }
    }

    return 'unreferenced';
  }

  // -------------------------------------------------------------------------
  // List / GetEntry (MarketplaceServiceAPI)
  // -------------------------------------------------------------------------

  async list(
    ctx: QueryScopeContext,
    filter?: { kind?: EntityKind },
  ): Promise<ScopedMarketplaceEntry[]> {
    const targets = resolveQueryRoots(this.roots, ctx);

    // Collect per-scope entries. For 'all' we later apply project-wins.
    // P0-01: Compute pinRevision strictly from the raw persisted lock entry BEFORE filesystem enrichment
    // so list() -> installRegistryPackage({ expectedPinRevision }) always round-trips identically.
    const perScope: Array<{ scope: MarketplaceScope; entries: MarketplaceEntryWithId[] }> = [];
    for (const { scope, root } of targets) {
      const lock = await readLockOrThrow(root, scope);
      if (!lock) {
        perScope.push({ scope, entries: [] });
        continue;
      }
      const entries: MarketplaceEntryWithId[] = [
        ...Object.entries(lock.plugins).map(([id, entry]) => ({
          ...entry,
          id,
          pinRevision: computeEntryPinRevision(id, entry),
        })),
        ...Object.entries(lock.adapters ?? {}).map(([id, entry]) => ({
          ...entry,
          id,
          primaryKind: entry.primaryKind ?? ('adapter' as const),
          pinRevision: computeEntryPinRevision(id, entry),
        })),
      ];
      perScope.push({ scope, entries });
    }

    const merged = mergeScopedEntries(perScope);
    const manifests = new Map<MarketplaceScope, ReturnType<typeof readManifestCache>>();
    const enrichedOrNull = await Promise.all(merged.entries.map(async (entry): Promise<ScopedMarketplaceEntry | null> => {
      const entryScopeRoot = resolveScopeRoot(this.roots, { scope: entry.scope, projectRoot: ctx.projectRoot });
      const packageRoot = await this.resolveEntryPath(entryScopeRoot, entry);
      const needsKindDetection = entry.primaryKind !== 'adapter' && Boolean(packageRoot) && (Boolean(filter?.kind) || !entry.primaryKind);

      let localMeta: LocalEnrichedMeta | null = null;
      if (entry.source === 'local' && packageRoot) {
        localMeta = await this.resolveLocalEnrichedMeta(packageRoot, entry, needsKindDetection);
      }

      const detectedKind = entry.primaryKind === 'adapter'
        ? 'adapter'
        : localMeta?.primaryKind
          ?? (needsKindDetection && packageRoot
            ? await this.detectKindForExistingEntry(packageRoot, entry.primaryKind)
            : (entry.primaryKind ?? null));

      if (filter?.kind && (!packageRoot || detectedKind !== filter.kind)) {
        return null;
      }

      let next: ScopedMarketplaceEntry = entry;
      if (entry.source === 'local' && packageRoot && localMeta) {
        const version = localMeta.version ?? entry.version;
        const integrity = entry.integrity ?? localMeta.integrity;
        const primaryKind = entry.primaryKind ?? localMeta.primaryKind ?? detectedKind ?? undefined;
        const provides = entry.provides ?? localMeta.provides;
        next = {
          ...next,
          ...(version ? { version } : {}),
          ...(integrity ? { integrity } : {}),
          ...(primaryKind ? { primaryKind } : {}),
          ...(provides ? { provides } : {}),
        };
      }
      if (entry.source === 'local' && packageRoot && next.primaryKind === 'plugin' && next.integrity) {
        if (!manifests.has(entry.scope)) {
          manifests.set(entry.scope, readManifestCache(entryScopeRoot, entry.scope));
        }
        const cache = await manifests.get(entry.scope);
        const cached = cache?.entries?.[entry.id];
        if (cached?.manifestType === 'plugin' && cached.integrity === next.integrity) {
          // Distinguish a known empty declaration from missing or stale review data.
          const permissions = cached.manifest.permissions ?? {};
          next = { ...next, permissions: permissions as NonNullable<ScopedMarketplaceEntry['permissions']> };
        }
      }
      const isAdapter = next.primaryKind === 'adapter' || filter?.kind === 'adapter' || detectedKind === 'adapter';
      if (isAdapter) {
        const { ids: lookupIds } = await collectAdapterLookupIds(entry.id, entry, packageRoot);
        const activeSlots = await this.getAdapterSlots(lookupIds);
        const metadata = await extractAdapterMetadata(packageRoot, entry.id, activeSlots);
        next = {
          ...next,
          ...metadata,
        };
      }
      const trustApprovalRequired = entryRequiresTrustApproval({
        source: next.source,
        managedBy: 'managedBy' in next ? next.managedBy : undefined,
        trust: 'trust' in next ? next.trust : undefined,
        signatureStatus: 'signatureStatus' in next ? next.signatureStatus : undefined,
        link: 'link' in next ? next.link : undefined,
        resolvedPath: 'resolvedPath' in next ? next.resolvedPath : undefined,
        integrity: 'integrity' in next ? next.integrity : undefined,
        marketplaceSourceKeyFingerprint: 'marketplaceSourceKeyFingerprint' in next
          ? next.marketplaceSourceKeyFingerprint
          : undefined,
      }, next.scope === 'project' ? 'project' : 'platform');
      const isReleaseDefault = next.scope !== 'project' && next.source === 'marketplace' && 'managedBy' in next && next.managedBy === 'release-default';
      return {
        ...next,
        trustApprovalRequired,
        ...(isReleaseDefault ? { trustReason: 'release-default' as const } : {}),
      };
    }));
    return enrichedOrNull.filter((entry): entry is ScopedMarketplaceEntry => entry !== null);
  }

  private async resolveLocalEnrichedMeta(
    packageRoot: string,
    entry: ScopedMarketplaceEntry,
    detectKind: boolean,
  ): Promise<LocalEnrichedMeta> {
    const fingerprint = await computeLocalMetaFingerprint(packageRoot);
    const cacheKey = `${packageRoot}:${entry.primaryKind ?? ''}:${entry.integrity ? 'has-int' : 'no-int'}:${detectKind ? 'dk' : 'no-dk'}`;
    const cached = this.localMetaCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint && cached.expiresAt > Date.now()) {
      return cached.value;
    }

    const inFlightKey = `${cacheKey}:${fingerprint}`;
    const existing = this.localMetaInFlight.get(inFlightKey);
    if (existing) {
      return existing;
    }

    const work = (async (): Promise<LocalEnrichedMeta> => {
      const readVersion = async (): Promise<string | undefined> => {
        try {
          const pkgJson = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf-8')) as { version?: unknown };
          return typeof pkgJson.version === 'string' && pkgJson.version.trim() ? pkgJson.version.trim() : undefined;
        } catch {
          return undefined;
        }
      };

      const resolveKind = async (): Promise<EntityKind | undefined> => {
        if (entry.primaryKind === 'adapter') {
          return 'adapter';
        }
        if (!detectKind && entry.primaryKind) {
          return entry.primaryKind;
        }
        try {
          return (await this.detectKindForExistingEntry(packageRoot, entry.primaryKind)) ?? entry.primaryKind ?? undefined;
        } catch {
          return entry.primaryKind ?? undefined;
        }
      };

      const [version, integrity, primaryKind] = await Promise.all([
        readVersion(),
        entry.integrity ? Promise.resolve(entry.integrity) : computeIntegrity(packageRoot).catch(() => undefined),
        resolveKind(),
      ]);

      let provides = entry.provides;
      if (!provides && primaryKind) {
        const strategy = this.strategies.get(primaryKind);
        provides = strategy
          ? await strategy.extractProvides(packageRoot).catch((): EntityKind[] => [primaryKind])
          : [primaryKind];
      }

      const value: LocalEnrichedMeta = {
        ...(version ? { version } : {}),
        ...(integrity ? { integrity } : {}),
        ...(primaryKind ? { primaryKind } : {}),
        ...(provides ? { provides } : {}),
      };
      this.localMetaCache.set(cacheKey, {
        fingerprint,
        expiresAt: Date.now() + LOCAL_META_CACHE_TTL_MS,
        value,
      });
      return value;
    })();

    this.localMetaInFlight.set(inFlightKey, work);
    try {
      return await work;
    } finally {
      if (this.localMetaInFlight.get(inFlightKey) === work) {
        this.localMetaInFlight.delete(inFlightKey);
      }
    }
  }

  private async resolvePrimarySelectedSlot(candidateId: string): Promise<string | null> {
    if (this.resolveAdapterSlots) {
      const slots = await this.resolveAdapterSlots(candidateId);
      const first = slots.find(Boolean);
      if (first) {
        return first;
      }
    }
    return this.resolveSelectedAdapterSlot(candidateId);
  }

  private async getAdapterSlots(packageIds: string[]): Promise<string[]> {
    const slots = new Set<string>();
    for (const id of packageIds) {
      try {
        if (this.resolveAdapterSlots) {
          for (const slot of await this.resolveAdapterSlots(id)) {
            if (slot) { slots.add(slot); }
          }
        } else {
          const single = await this.resolveSelectedAdapterSlot(id);
          if (single) { slots.add(single); }
        }
      } catch {
        // Non-fatal: slot lookup failures should not hide installed adapters.
      }
    }
    return Array.from(slots);
  }

  async getEntry(ctx: ScopeContext, packageId: string): Promise<MarketplaceLockEntry | null> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    const lock = await readLockOrThrow(scopeRoot, ctx.scope);
    return lock?.plugins[packageId] ?? lock?.adapters?.[packageId] ?? null;
  }

  // -------------------------------------------------------------------------
  // Sync (scan workspace → populate lock from config-driven globs)
  // -------------------------------------------------------------------------

  /**
   * Scan workspace for plugins and adapters using glob patterns.
   * Immutable marketplace/platform entries are preserved; matching local plugin
   * entries are refreshed when metadata, integrity, provides, or path change.
   * Patterns come from kb.config.json marketplace.sync.include.
   *
   * Sync is scope-bound: globs resolve against the scope root and results go
   * into that scope's lock. Adapter discovery in `project` scope is refused
   * with a clear error to preserve the adapters-are-platform-only invariant.
   */
  async sync(
    ctx: ScopeContext,
    opts: {
      include: string[];
      exclude?: string[];
      autoEnable?: boolean;
    },
  ): Promise<SyncResult> {
    let effectiveCtx = ctx;
    if (ctx.scope === 'project') {
      const projectRoot = ctx.projectRoot ?? this.roots.projectRoot;
      if (projectRoot && path.isAbsolute(projectRoot)) {
        const lockScope = await resolveMarketplaceLockScope(
          { ...this.roots, projectRoot },
          projectRoot,
        );
        if (lockScope === 'platform') {
          // In development mode one physical lock can own both logical roots.
          // Runtime adapter discovery treats that shared file as platform-owned.
          effectiveCtx = { ...ctx, scope: 'platform' };
        }
      }
    }
    const scopeRoot = resolveScopeRoot(this.roots, effectiveCtx);
    return this.withScopeMutation(scopeRoot, effectiveCtx.scope, () => this.syncInScope(effectiveCtx, scopeRoot, opts));
  }

  private async syncInScope(
    ctx: ScopeContext,
    scopeRoot: string,
    opts: {
      include: string[];
      exclude?: string[];
      autoEnable?: boolean;
    },
  ): Promise<SyncResult> {
    const autoEnable = opts.autoEnable ?? false;
    const readScope = ctx.scope === 'project' ? 'platform' : ctx.scope;
    const lockPath = await resolveMarketplaceLockPath(scopeRoot, ctx.scope);
    const lock = await readLockOrThrow(scopeRoot, ctx.scope, readScope, lockPath) ?? createEmptyLock();
    if (ctx.scope === 'project') {
      delete lock.adapters;
    }
    const existingIds = new Set([
      ...Object.keys(lock.plugins),
      ...Object.keys(lock.adapters ?? {}),
    ]);

    const added: SyncResult['added'] = [];
    const skipped: SyncResult['skipped'] = [];

    const includePatterns = opts.include.map(p => path.join(p, 'package.json'));
    const excludePatterns = opts.exclude ?? [];

    const packageJsonPaths = await glob(includePatterns, {
      cwd: scopeRoot,
      ignore: excludePatterns,
      absolute: false,
    });

    for (const relPkgJson of packageJsonPaths) {
      const pkgDir = path.resolve(scopeRoot, path.dirname(relPkgJson));
      await this._syncPackage(ctx.scope, scopeRoot, lockPath, pkgDir, relPkgJson, existingIds, autoEnable, lock, added, skipped);
    }

    await writeMarketplaceLockAtPath(lockPath, lock, ctx.scope);

    return { added, skipped, total: Object.keys(lock.plugins).length + Object.keys(lock.adapters ?? {}).length };
  }

  private async _syncPackage(
    scope: MarketplaceScope,
    scopeRoot: string,
    lockPath: string,
    pkgDir: string,
    _relPkgJson: string,
    existingIds: Set<string>,
    autoEnable: boolean,
    lock: MarketplaceLock,
    added: SyncResult['added'],
    skipped: SyncResult['skipped'],
  ): Promise<void> {
    let pkgName: string;
    let pkgVersion: string;
    try {
      const pkgJson = JSON.parse(await fs.readFile(path.join(pkgDir, 'package.json'), 'utf-8'));
      pkgName = pkgJson.name;
      pkgVersion = pkgJson.version ?? '0.0.0';
      if (!pkgName) { return; }
    } catch {
      return;
    }

    const absPkgDir = path.resolve(pkgDir);
    for (const [adapterId, existingAdapter] of Object.entries(lock.adapters ?? {})) {
      const existingRel = existingAdapter.source === 'local' ? existingAdapter.link : existingAdapter.resolvedPath;
      if (!existingRel || path.resolve(scopeRoot, existingRel) !== absPkgDir) {
        continue;
      }
      if (!existingAdapter.package && VALID_NPM_PACKAGE_NAME.test(pkgName)) {
        existingAdapter.package = pkgName;
        added.push({ id: adapterId, primaryKind: 'adapter', version: existingAdapter.version ?? pkgVersion });
      } else {
        skipped.push({ id: adapterId, reason: 'already in lock' });
      }
      return;
    }

    if (existingIds.has(pkgName)) {
      const existingPlugin = lock.plugins[pkgName];
      if (pkgName in (lock.adapters ?? {}) || existingPlugin?.source !== 'local') {
        skipped.push({ id: pkgName, reason: 'already in lock' });
        return;
      }
    }

    let primaryKind: EntityKind | null;
    try {
      primaryKind = scope === 'project'
        ? await this.strategies.get('plugin')?.detectKind(pkgDir) ?? null
        : await this.detectKind(pkgDir);
    } catch (error) {
      if (error instanceof AdapterManifestLoadError) {
        skipped.push({ id: pkgName, reason: 'adapter manifest could not be loaded' });
        return;
      }
      throw error;
    }
    // Not a KB Labs entity — skip silently during scan (unlike install/link,
    // scanning node_modules legitimately encounters many non-entity packages).
    if (primaryKind === null) { return; }

    // Adapters can only live in platform scope.
    if (scope === 'project' && primaryKind === 'adapter') {
      skipped.push({ id: pkgName, reason: 'adapter not allowed in project scope' });
      return;
    }

    const strategy = this.strategies.get(primaryKind);
    const provides = strategy ? await strategy.extractProvides(pkgDir) : [primaryKind];
    const integrity = await computeIntegrity(pkgDir);

    // Use manifest ID as lock key if the strategy can resolve it.
    // This keeps discovery working even when package.json name differs from manifest.id
    // (e.g. after folder renames like cli/ → entry/).
    const resolvedId = (strategy?.resolveId ? await strategy.resolveId(pkgDir) : null) ?? pkgName;
    const resolvedPath = relativeToRoot(scopeRoot, pkgDir);

    if (existingIds.has(resolvedId)) {
      const existingPlugin = lock.plugins[resolvedId];
      if (primaryKind === 'adapter' || !existingPlugin || existingPlugin.source !== 'local') {
        skipped.push({ id: resolvedId, reason: 'already in lock' });
        return;
      }
      const refreshed = createMarketplaceEntry({
        version: pkgVersion,
        integrity,
        resolvedPath,
        source: 'local',
        primaryKind,
        provides,
        enabled: existingPlugin.enabled,
        trust: existingPlugin.trust,
      });
      const linkChanged = existingPlugin.link !== refreshed.link;
      let loadedManifest: ManifestV3 | undefined;
      let cacheChanged = false;
      if (primaryKind === 'plugin') {
        const loaded = await loadManifestFile(pkgDir, new DiagnosticCollector());
        loadedManifest = loaded.kind === 'manifest' ? loaded.loaded.manifest : undefined;
        const cached = (await readManifestCache(scopeRoot, scope, lockPath))?.entries[resolvedId];
        cacheChanged = loadedManifest !== undefined && (
          !cached
          || cached.integrity !== integrity
          || JSON.stringify(cached.manifest) !== JSON.stringify(loadedManifest)
        );
      }
      if (!linkChanged && !cacheChanged) {
        skipped.push({ id: resolvedId, reason: 'already in lock' });
        return;
      }
      if (linkChanged) {
        lock.plugins[resolvedId] = refreshed;
      }
      if (cacheChanged && loadedManifest) {
        await this.cacheManifest(scopeRoot, resolvedId, pkgDir, primaryKind, integrity, loadedManifest, scope, lockPath);
      }
      added.push({ id: resolvedId, primaryKind, version: pkgVersion });
      return;
    }

    if (primaryKind === 'adapter') {
      const adapters = (lock.adapters ??= {});
      adapters[resolvedId] = {
        source: 'platform',
        ...(VALID_NPM_PACKAGE_NAME.test(pkgName) ? { package: pkgName } : {}),
        version: pkgVersion,
        integrity,
        resolvedPath: createInstallOwnedRelativePath(resolvedPath, scopeRoot),
        enabled: autoEnable ?? true,
      };
    } else {
      const entry = createMarketplaceEntry({
        version: pkgVersion,
        integrity,
        resolvedPath,
        source: 'local',
        primaryKind,
        provides,
      });
      if (!autoEnable) { entry.enabled = false; }
      lock.plugins[resolvedId] = entry;
      if (primaryKind === 'plugin') {
        await this.cacheManifest(scopeRoot, resolvedId, pkgDir, primaryKind, integrity, undefined, scope, lockPath);
      }
    }
    existingIds.add(resolvedId);
    added.push({ id: resolvedId, primaryKind, version: pkgVersion });
  }

  // -------------------------------------------------------------------------
  // Doctor
  // -------------------------------------------------------------------------

  async doctor(ctx: ScopeContext): Promise<DoctorReport> {
    const scopeRoot = resolveScopeRoot(this.roots, ctx);
    const lock = await readLockOrThrow(scopeRoot, ctx.scope);
    const issues: DoctorIssue[] = [];

    if (!lock) {
      return { ok: true, total: 0, issues: [{ severity: 'info', packageId: '', message: 'No marketplace.lock found' }], provenance: [] };
    }

    const entries = [...Object.entries(lock.plugins), ...Object.entries(lock.adapters ?? {})];
    const provenance = entries.flatMap(([packageId, entry]) => entry.source === 'marketplace' ? [{
      packageId, source: entry.marketplaceSource, integrity: entry.integrity, signatureStatus: entry.signatureStatus,
    }] : []);

    for (const [id, entry] of entries) {
      let pkgRoot: string | undefined;
      try {
        pkgRoot = await this.resolveEntryPath(scopeRoot, entry);
      } catch (error) {
        if (!(error instanceof IntegrityMismatchError)) { throw error; }
        // Discovery below reports this same typed mismatch with its catalogue hint.
        continue;
      }

      if (!pkgRoot) {
        issues.push({
          severity: 'error',
          packageId: id,
          diagnosticCode: 'PACKAGE_NOT_FOUND',
          message: `Pinned package ${id}@${('version' in entry ? entry.version : undefined) ?? 'unknown version'} was not found at its configured location`,
          remediation: `Run "kb marketplace install ${id}" to restore`,
        });
        continue;
      }

      try {
        await fs.access(pkgRoot);
      } catch {
        issues.push({
          severity: 'error',
          packageId: id,
          diagnosticCode: 'PACKAGE_NOT_FOUND',
          message: `Package directory not found: ${pkgRoot}`,
          remediation: `Run "kb marketplace install ${id}" to restore`,
        });
        continue;
      }

      if (!('signature' in entry) || !entry.signature) {
        issues.push({
          severity: 'info',
          packageId: id,
          message: 'Package is not signed',
          remediation: 'Publish through the official marketplace to get a platform signature',
        });
      }
    }

    const discovery = await new DiscoveryManager({
      root: scopeRoot,
      scope: ctx.scope,
      workspace: false,
      extensionStore: this.extensionStore,
    }).discover();
    for (const failure of discovery.failures) {
      const event = discovery.diagnostics.find(item => item.context?.pluginId === failure.id && item.severity === 'error');
      issues.push({
        severity: 'error',
        packageId: failure.id,
        diagnosticCode: failure.diagnosticCode ?? event?.code ?? 'PLUGIN_DISCOVERY_FAILED',
        message: failure.message,
        path: event?.context?.filePath,
        remediation: failure.remediation ?? event?.remediation ?? `Run "kb marketplace doctor --scope ${ctx.scope}" after correcting this plugin.`,
      });
    }
    const failedPluginIds = new Set(discovery.failures.map(failure => failure.id));
    for (const event of discovery.diagnostics) {
      const pluginId = event.context?.pluginId;
      if (event.severity !== 'error' || !pluginId || failedPluginIds.has(pluginId)) { continue; }
      issues.push({
        severity: 'error',
        packageId: pluginId,
        diagnosticCode: event.code,
        message: event.message,
        remediation: event.remediation ?? `Run "kb marketplace doctor --scope ${ctx.scope}" after correcting this plugin.`,
      });
    }

    return {
      ok: issues.filter(i => i.severity === 'error').length === 0,
      total: entries.length,
      issues,
      provenance,
    };
  }

  async resolveEntryPath(scopeRoot: string, entry: MarketplaceLockEntry): Promise<string | undefined> {
    if ('link' in entry && entry.link) {return path.resolve(scopeRoot, entry.link);}
    if ('resolvedPath' in entry && entry.resolvedPath) {return path.resolve(scopeRoot, entry.resolvedPath);}
    if (entry.source === 'marketplace' && 'package' in entry && typeof entry.package === 'string' && this.extensionStore && entry.version) {
      return (await this.extensionStore.lookup({ name: entry.package, version: entry.version, expectedIntegrity: entry.integrity }))?.packageRoot;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Private
  // -------------------------------------------------------------------------

  /**
   * Detect the primary entity kind of a package via registered strategies.
   * Returns null when no strategy recognizes the package — i.e. it is not a
   * valid KB Labs entity (no plugin/adapter/... manifest). Callers MUST treat
   * null as a hard failure rather than defaulting to 'plugin' (B-021): a plain
   * npm package with no kb manifest must never be recorded as a plugin.
   */
  private async detectKind(packageRoot: string): Promise<EntityKind | null> {
    for (const strategy of this.strategies.values()) {
      const kind = await strategy.detectKind(packageRoot);
      if (kind) { return kind; }
    }
    return null;
  }

  private async detectKindForExistingEntry(
    packageRoot: string,
    fallbackKind?: EntityKind,
  ): Promise<EntityKind | null> {
    if (fallbackKind === 'adapter') {
      return 'adapter';
    }
    try {
      return (await this.detectKind(packageRoot)) ?? fallbackKind ?? null;
    } catch (error) {
      if (error instanceof AdapterManifestLoadError) {
        // An adapter reader failure alone does not prove a plugin lock entry is an adapter.
        return fallbackKind ?? null;
      }
      throw error;
    }
  }

  /**
   * Hard guard: adapters may only be installed/linked in platform scope.
   * Lives in one place so adapter-scope policy is not duplicated across
   * `link`, `install`, and `sync`.
   */
  private assertScopeAllowsKind(scope: MarketplaceScope, kind: EntityKind): void {
    if (scope === 'project' && kind === 'adapter') {
      throw new AdapterScopeError(
        'Adapters can only be installed in platform scope. ' +
        'Use --scope platform or install globally via the platform marketplace.',
      );
    }
  }

  private async cacheManifest(
    scopeRoot: string,
    packageId: string,
    packageRoot: string,
    primaryKind: EntityKind,
    integrity: string,
    sourceManifest?: ManifestV3,
    scope: MarketplaceScope = 'platform',
    lockPath?: string,
  ): Promise<void> {
    try {
      if (primaryKind === 'plugin') {
        if (sourceManifest) {
          await setCacheEntry(scopeRoot, packageId, {
            manifestType: 'plugin',
            manifest: sourceManifest,
            cachedAt: new Date().toISOString(),
            integrity,
          }, scope, lockPath);
          return;
        }
        const diag = new DiagnosticCollector();
        const result = await loadManifestFile(packageRoot, diag);
        if (result.kind === 'manifest') {
          await setCacheEntry(scopeRoot, packageId, {
            manifestType: 'plugin',
            manifest: result.loaded.manifest,
            cachedAt: new Date().toISOString(),
            integrity,
          }, scope, lockPath);
        }
      } else if (primaryKind === 'adapter') {
        const manifest = await loadAdapterManifestStatic(packageRoot, packageId);
        if (manifest) {
          await setCacheEntry(scopeRoot, packageId, {
            manifestType: 'adapter',
            manifest,
            cachedAt: new Date().toISOString(),
            integrity,
          }, scope, lockPath);
        }
      }
    } catch (err) {
      console.warn(`[marketplace] Failed to cache manifest for "${packageId}": ${(err as Error).message}`);
    }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_NPM_PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

export async function collectAdapterLookupIds(
  entryId: string,
  entry: { package?: unknown } | null | undefined,
  packageRoot: string | undefined,
): Promise<{ ids: string[]; packageIdentityResolved: boolean }> {
  const lookupIds = new Set<string>([entryId]);
  let packageIdentityResolved = false;
  if (entry && typeof entry.package === 'string' && VALID_NPM_PACKAGE_NAME.test(entry.package.trim())) {
    lookupIds.add(entry.package.trim());
    packageIdentityResolved = true;
  }
  if (packageRoot) {
    try {
      const pkgRaw = await fs.readFile(path.join(packageRoot, 'package.json'), 'utf-8');
      const pkg = JSON.parse(pkgRaw) as unknown;
      if (isPlainRecord(pkg) && typeof pkg.name === 'string' && VALID_NPM_PACKAGE_NAME.test(pkg.name.trim())) {
        lookupIds.add(pkg.name.trim());
        packageIdentityResolved = true;
      }
    } catch {
      // Fall back to persisted entry.package above; callers requiring verified
      // npm package identity check `packageIdentityResolved`.
    }
  }
  return { ids: Array.from(lookupIds), packageIdentityResolved };
}

class StaticLiteralParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StaticLiteralParseError';
  }
}

const MAX_STATIC_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_STATIC_LITERAL_DEPTH = 32;
const STATIC_NUMBER_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

function isAdapterManifest(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) { return false; }
  if (typeof value.id !== 'string' || value.id.length === 0) { return false; }
  for (const key of Object.keys(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) { return false; }
  }
  return true;
}

const DYNAMIC_CONTINUATION_CHARS = '+-*/%&|^?.([,';
const COMPOUND_ASSIGN_OPS = [
  '>>>=', '<<=', '>>=', '**=', '&&=', '||=', '??=',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=',
] as const;

class StaticObjectLiteralParser {
  private index = 0;
  private depth = 0;
  private readonly constBindings = new Map<string, string | number | boolean | null>();
  private readonly taintedBindings = new Set<string>();
  private readonly declaredManifestStarts = new Map<string, number>();
  private readonly duplicateDeclarations = new Set<string>();
  private directManifestStart: number | null = null;
  private exportedManifestLocalName: string | null = null;
  private manifestExportError: string | null = null;
  private scanned = false;

  constructor(private readonly source: string) {}

  findExportedManifestStart(): number | null {
    this.ensureScanned();
    if (this.manifestExportError) {
      return null;
    }
    if (this.directManifestStart !== null) {
      if (this.duplicateDeclarations.has('manifest')) {
        return null;
      }
      return this.directManifestStart;
    }
    if (this.exportedManifestLocalName !== null) {
      if (this.duplicateDeclarations.has(this.exportedManifestLocalName)) {
        return null;
      }
      return this.declaredManifestStarts.get(this.exportedManifestLocalName) ?? null;
    }
    return null;
  }

  getManifestExportError(): string | null {
    this.ensureScanned();
    return this.manifestExportError;
  }

  parseObjectAt(startIndex: number): Record<string, unknown> {
    this.ensureScanned();
    this.index = startIndex;
    this.skipTrivia();
    if (this.source[this.index] !== '{') {
      throw new StaticLiteralParseError('manifest initializer is not a static object literal');
    }
    const value = this.parseObject();
    const hadNewline = this.skipTriviaWithNewline();
    if (this.index < this.source.length) {
      const next = this.source[this.index]!;
      if (next !== ';' && !hadNewline) {
        throw new StaticLiteralParseError(`unexpected token "${next}" after manifest object literal`);
      }
      if (next !== ';' && DYNAMIC_CONTINUATION_CHARS.includes(next)) {
        throw new StaticLiteralParseError(`dynamic expression "${next}" after manifest object literal`);
      }
    }
    return value;
  }

  private ensureScanned(): void {
    if (this.scanned) { return; }
    this.scanned = true;
    const savedIndex = this.index;
    this.index = 0;
    this.scanTopLevel();
    this.index = savedIndex;
  }

  private scanTopLevel(): void {
    const len = this.source.length;
    let braceDepth = 0;
    let parenDepth = 0;
    let bracketDepth = 0;
    let prevNonTrivia = '';
    let prevWasUpdateOp = false;

    while (this.index < len) {
      const ch = this.source[this.index]!;
      if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v' || ch === '\n' || ch === '\r') {
        this.index += 1;
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '/') {
        this.skipLineComment();
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '*') {
        this.skipBlockComment();
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        this.skipQuotedToken(ch);
        prevNonTrivia = ch;
        prevWasUpdateOp = false;
        continue;
      }
      if ((ch === '+' && this.source[this.index + 1] === '+') || (ch === '-' && this.source[this.index + 1] === '-')) {
        this.index += 2;
        prevNonTrivia = ch;
        prevWasUpdateOp = true;
        continue;
      }

      const atTopLevel = braceDepth === 0 && parenDepth === 0 && bracketDepth === 0;
      if (atTopLevel && this.matchKeywordAt('export')) {
        this.handleTopLevelExport();
        prevNonTrivia = ';';
        prevWasUpdateOp = false;
        continue;
      }
      if (
        atTopLevel &&
        (this.matchKeywordAt('const') || this.matchKeywordAt('let') || this.matchKeywordAt('var'))
      ) {
        const kw = this.readIdentifier();
        if (kw) {
          this.handleTopLevelDeclarationList(false);
          prevNonTrivia = ';';
          prevWasUpdateOp = false;
          continue;
        }
      }

      if (this.isIdentStart(ch)) {
        const ident = this.readIdentifier()!;
        const saved = this.index;
        this.skipTrivia();
        const isPropertyAccess = prevNonTrivia === '.';
        if (!isPropertyAccess && (prevWasUpdateOp || this.isAssignmentOrUpdateAt(this.index))) {
          this.taintBinding(ident);
        }
        this.index = saved;
        prevNonTrivia = ident[ident.length - 1] ?? '';
        prevWasUpdateOp = false;
        continue;
      }

      if (ch === '{') { braceDepth += 1; }
      else if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); }
      else if (ch === '(') { parenDepth += 1; }
      else if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); }
      else if (ch === '[') { bracketDepth += 1; }
      else if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); }

      prevNonTrivia = ch;
      prevWasUpdateOp = false;
      this.index += 1;
    }
  }

  private handleTopLevelExport(): void {
    this.index += 'export'.length;
    this.skipTrivia();
    if (this.matchKeywordAt('const') || this.matchKeywordAt('let') || this.matchKeywordAt('var')) {
      this.readIdentifier();
      this.handleTopLevelDeclarationList(true);
      return;
    }
    if (this.source[this.index] === '{') {
      this.handleExportClause();
      return;
    }
    if (this.matchKeywordAt('type')) {
      const saved = this.index;
      this.index += 'type'.length;
      this.skipTrivia();
      if (this.source[this.index] === '{') {
        this.skipBalancedBraces();
        return;
      }
      this.index = saved;
    }
  }

  private handleTopLevelDeclarationList(isExported: boolean): void {
    while (this.index < this.source.length) {
      this.skipTrivia();
      const ch = this.source[this.index];
      if (ch === undefined || !this.isIdentStart(ch)) {
        return;
      }
      const name = this.readIdentifier()!;
      this.skipTrivia();
      if (this.source[this.index] !== '=') {
        this.taintBinding(name);
        if (this.source[this.index] === ',') {
          this.index += 1;
          continue;
        }
        return;
      }
      this.index += 1;
      this.skipTrivia();
      const valueStart = this.index;

      if (this.declaredManifestStarts.has(name)) {
        this.duplicateDeclarations.add(name);
        this.taintBinding(name);
      } else {
        this.declaredManifestStarts.set(name, valueStart);
      }

      if (isExported && name === 'manifest') {
        if (this.directManifestStart !== null || this.exportedManifestLocalName !== null) {
          this.manifestExportError = 'duplicate manifest export';
        } else {
          this.directManifestStart = valueStart;
        }
      }

      if (this.source[valueStart] === '{') {
        this.skipBalancedBraces();
        this.skipTrivia();
        if (this.source[this.index] === ',') {
          this.index += 1;
          continue;
        }
        return;
      }

      const primitive = this.tryReadPrimitiveBinding();
      if (primitive.ok) {
        if (!this.taintedBindings.has(name) && !this.duplicateDeclarations.has(name)) {
          this.constBindings.set(name, primitive.value);
        }
        if (this.source[this.index] === ',') {
          this.index += 1;
          continue;
        }
        return;
      }

      this.taintBinding(name);
      return;
    }
  }

  private handleExportClause(): void {
    this.expectChar('{');
    const specifiers: Array<{ local: string; exported: string }> = [];
    while (this.index < this.source.length) {
      this.skipTrivia();
      if (this.source[this.index] === '}') {
        this.index += 1;
        break;
      }
      let isTypeSpecifier = false;
      if (this.matchKeywordAt('type')) {
        const saved = this.index;
        this.index += 'type'.length;
        this.skipTrivia();
        const next = this.source[this.index];
        if (next !== undefined && this.isIdentStart(next) && !this.matchKeywordAt('as')) {
          isTypeSpecifier = true;
        } else {
          this.index = saved;
        }
      }
      const local = this.readIdentifier();
      if (!local) {
        this.skipUntilChar('}');
        if (this.source[this.index] === '}') { this.index += 1; }
        return;
      }
      this.skipTrivia();
      let exported = local;
      if (this.matchKeywordAt('as')) {
        this.index += 'as'.length;
        this.skipTrivia();
        const alias = this.readIdentifier();
        if (!alias) {
          this.skipUntilChar('}');
          if (this.source[this.index] === '}') { this.index += 1; }
          return;
        }
        exported = alias;
        this.skipTrivia();
      }
      if (!isTypeSpecifier) {
        specifiers.push({ local, exported });
      }
      if (this.source[this.index] === ',') {
        this.index += 1;
        continue;
      }
      if (this.source[this.index] === '}') {
        this.index += 1;
        break;
      }
      this.skipUntilChar('}');
      if (this.source[this.index] === '}') { this.index += 1; }
      return;
    }

    // Never follow module re-exports (`export { manifest } from './other.js'`).
    const saved = this.index;
    this.skipTrivia();
    if (this.matchKeywordAt('from')) {
      this.index = saved;
      return;
    }
    this.index = saved;

    for (const spec of specifiers) {
      if (spec.exported === 'manifest') {
        if (this.directManifestStart !== null || this.exportedManifestLocalName !== null) {
          this.manifestExportError = 'duplicate manifest export';
          return;
        }
        this.exportedManifestLocalName = spec.local;
      }
    }
  }

  private tryReadPrimitiveBinding(): { ok: true; value: string | number | boolean | null } | { ok: false } {
    const saved = this.index;
    try {
      const ch = this.source[this.index];
      let value: string | number | boolean | null;
      if (ch === '"' || ch === "'") {
        value = this.parseString(ch);
      } else if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) {
        value = this.parseNumber();
      } else if (this.matchKeywordAt('true')) {
        this.index += 4;
        value = true;
      } else if (this.matchKeywordAt('false')) {
        this.index += 5;
        value = false;
      } else if (this.matchKeywordAt('null')) {
        this.index += 4;
        value = null;
      } else {
        this.index = saved;
        return { ok: false };
      }

      const afterValue = this.index;
      const hadNewline = this.skipTriviaWithNewline();
      if (this.index < this.source.length) {
        const next = this.source[this.index]!;
        if (next === ';' || next === ',') {
          return { ok: true, value };
        }
        if (hadNewline && !DYNAMIC_CONTINUATION_CHARS.includes(next)) {
          this.index = afterValue;
          return { ok: true, value };
        }
        this.index = saved;
        return { ok: false };
      }
      return { ok: true, value };
    } catch {
      this.index = saved;
      return { ok: false };
    }
  }

  private taintBinding(name: string): void {
    this.taintedBindings.add(name);
    this.constBindings.delete(name);
  }

  private isAssignmentOrUpdateAt(pos: number): boolean {
    const ch = this.source[pos];
    if (ch === undefined) { return false; }
    if (ch === '=') {
      const next = this.source[pos + 1];
      return next !== '=' && next !== '>';
    }
    if ((ch === '+' && this.source[pos + 1] === '+') || (ch === '-' && this.source[pos + 1] === '-')) {
      return true;
    }
    for (const op of COMPOUND_ASSIGN_OPS) {
      if (this.source.startsWith(op, pos)) {
        return true;
      }
    }
    return false;
  }

  private skipBalancedBraces(): void {
    if (this.source[this.index] !== '{') { return; }
    let braceDepth = 1;
    this.index += 1;
    while (this.index < this.source.length && braceDepth > 0) {
      const ch = this.source[this.index]!;
      if (ch === '/' && this.source[this.index + 1] === '/') {
        this.skipLineComment();
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '*') {
        this.skipBlockComment();
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        this.skipQuotedToken(ch);
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
      this.index += 1;
    }
  }

  private skipUntilChar(target: string): void {
    while (this.index < this.source.length && this.source[this.index] !== target) {
      const ch = this.source[this.index]!;
      if (ch === '/' && this.source[this.index + 1] === '/') {
        this.skipLineComment();
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '*') {
        this.skipBlockComment();
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        this.skipQuotedToken(ch);
        continue;
      }
      this.index += 1;
    }
  }

  private readIdentifier(): string | null {
    const ch = this.source[this.index];
    if (ch === undefined || !this.isIdentStart(ch)) {
      return null;
    }
    const start = this.index;
    this.index += 1;
    while (this.index < this.source.length && this.isIdentPart(this.source[this.index]!)) {
      this.index += 1;
    }
    return this.source.slice(start, this.index);
  }

  private resolveConstant(name: string): { found: true; value: string | number | boolean | null } | { found: false } {
    if (this.taintedBindings.has(name) || !this.constBindings.has(name)) {
      return { found: false };
    }
    return { found: true, value: this.constBindings.get(name)! };
  }

  private isIdentStart(ch: string): boolean {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
  }

  private isIdentPart(ch: string): boolean {
    return this.isIdentStart(ch) || (ch >= '0' && ch <= '9');
  }

  private matchKeywordAt(keyword: string): boolean {
    if (!this.source.startsWith(keyword, this.index)) { return false; }
    const before = this.index > 0 ? this.source[this.index - 1]! : '';
    const after = this.source[this.index + keyword.length] ?? '';
    return !this.isIdentPart(before) && !this.isIdentPart(after);
  }

  private skipTrivia(): void {
    this.skipTriviaWithNewline();
  }

  private skipTriviaWithNewline(): boolean {
    let sawNewline = false;
    while (this.index < this.source.length) {
      const ch = this.source[this.index]!;
      if (ch === '\n' || ch === '\r') {
        sawNewline = true;
        this.index += 1;
        continue;
      }
      if (ch === ' ' || ch === '\t' || ch === '\f' || ch === '\v') {
        this.index += 1;
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '/') {
        this.skipLineComment();
        sawNewline = true;
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '*') {
        if (this.skipBlockComment()) { sawNewline = true; }
        continue;
      }
      break;
    }
    return sawNewline;
  }

  private skipLineComment(): void {
    this.index += 2;
    while (this.index < this.source.length && this.source[this.index] !== '\n') {
      this.index += 1;
    }
  }

  private skipBlockComment(): boolean {
    let sawNewline = false;
    this.index += 2;
    while (this.index < this.source.length) {
      const ch = this.source[this.index]!;
      if (ch === '\n' || ch === '\r') { sawNewline = true; }
      if (ch === '*' && this.source[this.index + 1] === '/') {
        this.index += 2;
        return sawNewline;
      }
      this.index += 1;
    }
    return sawNewline;
  }

  private skipQuotedToken(quote: string): void {
    this.index += 1;
    while (this.index < this.source.length) {
      const ch = this.source[this.index]!;
      if (ch === '\\') {
        this.index += 2;
        continue;
      }
      if (quote === '`' && ch === '$' && this.source[this.index + 1] === '{') {
        this.index += 2;
        this.skipTemplateExpression();
        continue;
      }
      if (ch === quote) {
        this.index += 1;
        return;
      }
      this.index += 1;
    }
  }

  private skipTemplateExpression(): void {
    let braceDepth = 1;
    while (this.index < this.source.length && braceDepth > 0) {
      const ch = this.source[this.index]!;
      if (ch === '/' && this.source[this.index + 1] === '/') {
        this.skipLineComment();
        continue;
      }
      if (ch === '/' && this.source[this.index + 1] === '*') {
        this.skipBlockComment();
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        this.skipQuotedToken(ch);
        continue;
      }
      if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
      }
      this.index += 1;
    }
  }

  private parseValue(): unknown {
    this.skipTrivia();
    const ch = this.source[this.index];
    if (ch === undefined) {
      throw new StaticLiteralParseError('unexpected end of input in manifest literal');
    }
    if (ch === '{') { return this.parseObject(); }
    if (ch === '[') { return this.parseArray(); }
    if (ch === '"' || ch === "'") { return this.parseString(ch); }
    if (ch === '-' || (ch >= '0' && ch <= '9')) { return this.parseNumber(); }
    if (this.matchKeywordAt('true')) {
      this.index += 4;
      return true;
    }
    if (this.matchKeywordAt('false')) {
      this.index += 5;
      return false;
    }
    if (this.matchKeywordAt('null')) {
      this.index += 4;
      return null;
    }
    if (this.isIdentStart(ch)) {
      const saved = this.index;
      const ident = this.readIdentifier()!;
      const resolved = this.resolveConstant(ident);
      if (resolved.found) {
        return resolved.value;
      }
      this.index = saved;
    }
    throw new StaticLiteralParseError(`unsupported dynamic expression near "${this.source.slice(this.index, this.index + 20)}"`);
  }

  private parseObject(): Record<string, unknown> {
    if (this.depth >= MAX_STATIC_LITERAL_DEPTH) {
      throw new StaticLiteralParseError(`manifest object nesting exceeds max depth ${MAX_STATIC_LITERAL_DEPTH}`);
    }
    this.depth += 1;
    try {
      this.expectChar('{');
      const obj: Record<string, unknown> = {};
      this.skipTrivia();
      while (this.index < this.source.length && this.source[this.index] !== '}') {
        const key = this.parseObjectKey();
        if (UNSAFE_OBJECT_KEYS.has(key)) {
          throw new StaticLiteralParseError(`forbidden property key "${key}"`);
        }
        this.skipTrivia();
        if (this.source[this.index] !== ':') {
          throw new StaticLiteralParseError(`expected ":" after key "${key}"`);
        }
        this.index += 1;
        obj[key] = this.parseValue();
        this.skipTrivia();
        if (this.source[this.index] === ',') {
          this.index += 1;
          this.skipTrivia();
          continue;
        }
        if (this.source[this.index] !== '}') {
          throw new StaticLiteralParseError('expected "," or "}" in object literal');
        }
      }
      this.expectChar('}');
      return obj;
    } finally {
      this.depth -= 1;
    }
  }

  private parseObjectKey(): string {
    this.skipTrivia();
    const ch = this.source[this.index];
    if (ch === '"' || ch === "'") {
      return this.parseString(ch);
    }
    if (ch === '[') {
      const saved = this.index;
      this.index += 1;
      this.skipTrivia();
      const ident = this.readIdentifier();
      if (ident) {
        this.skipTrivia();
        if (this.source[this.index] === ']') {
          const resolved = this.resolveConstant(ident);
          if (resolved.found && typeof resolved.value === 'string') {
            this.index += 1;
            return resolved.value;
          }
        }
      }
      this.index = saved;
      throw new StaticLiteralParseError('computed property keys are not allowed in static manifest');
    }
    if (ch === '.' && this.source.startsWith('...', this.index)) {
      throw new StaticLiteralParseError('spread syntax is not allowed in static manifest');
    }
    if (ch !== undefined && this.isIdentStart(ch)) {
      return this.readIdentifier()!;
    }
    throw new StaticLiteralParseError(`invalid object key near "${this.source.slice(this.index, this.index + 20)}"`);
  }

  private parseArray(): unknown[] {
    if (this.depth >= MAX_STATIC_LITERAL_DEPTH) {
      throw new StaticLiteralParseError(`manifest array nesting exceeds max depth ${MAX_STATIC_LITERAL_DEPTH}`);
    }
    this.depth += 1;
    try {
      this.expectChar('[');
      const items: unknown[] = [];
      this.skipTrivia();
      while (this.index < this.source.length && this.source[this.index] !== ']') {
        if (this.source.startsWith('...', this.index)) {
          throw new StaticLiteralParseError('spread syntax is not allowed in static manifest');
        }
        items.push(this.parseValue());
        this.skipTrivia();
        if (this.source[this.index] === ',') {
          this.index += 1;
          this.skipTrivia();
          continue;
        }
        if (this.source[this.index] !== ']') {
          throw new StaticLiteralParseError('expected "," or "]" in array literal');
        }
      }
      this.expectChar(']');
      return items;
    } finally {
      this.depth -= 1;
    }
  }

  private parseString(quote: string): string {
    this.expectChar(quote);
    let out = '';
    while (this.index < this.source.length) {
      const ch = this.source[this.index]!;
      if (ch === quote) {
        this.index += 1;
        return out;
      }
      if (ch === '\\') {
        this.index += 1;
        const esc = this.source[this.index];
        if (esc === undefined) {
          throw new StaticLiteralParseError('unterminated escape sequence in string');
        }
        this.index += 1;
        switch (esc) {
          case 'n': out += '\n'; break;
          case 'r': out += '\r'; break;
          case 't': out += '\t'; break;
          case 'b': out += '\b'; break;
          case 'f': out += '\f'; break;
          case 'v': out += '\v'; break;
          case '0': out += '\0'; break;
          case '\\': out += '\\'; break;
          case "'": out += "'"; break;
          case '"': out += '"'; break;
          case '/': out += '/'; break;
          case 'x': {
            const hex = this.source.slice(this.index, this.index + 2);
            if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
              throw new StaticLiteralParseError('invalid \\x escape sequence');
            }
            out += String.fromCharCode(parseInt(hex, 16));
            this.index += 2;
            break;
          }
          case 'u': {
            if (this.source[this.index] === '{') {
              const close = this.source.indexOf('}', this.index + 1);
              if (close < 0) { throw new StaticLiteralParseError('unterminated \\u{} escape'); }
              const hex = this.source.slice(this.index + 1, close);
              if (!/^[0-9a-fA-F]+$/.test(hex)) {
                throw new StaticLiteralParseError('invalid \\u{} escape');
              }
              const codePoint = parseInt(hex, 16);
              if (codePoint > 0x10ffff) {
                throw new StaticLiteralParseError('unicode escape out of range');
              }
              out += String.fromCodePoint(codePoint);
              this.index = close + 1;
            } else {
              const hex = this.source.slice(this.index, this.index + 4);
              if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                throw new StaticLiteralParseError('invalid \\u escape sequence');
              }
              out += String.fromCharCode(parseInt(hex, 16));
              this.index += 4;
            }
            break;
          }
          case '\n': break;
          case '\r':
            if (this.source[this.index] === '\n') { this.index += 1; }
            break;
          default:
            out += esc;
            break;
        }
        continue;
      }
      if (ch === '\n' || ch === '\r') {
        throw new StaticLiteralParseError('unterminated string literal');
      }
      out += ch;
      this.index += 1;
    }
    throw new StaticLiteralParseError('unterminated string literal');
  }

  private parseNumber(): number {
    STATIC_NUMBER_RE.lastIndex = this.index;
    const match = STATIC_NUMBER_RE.exec(this.source);
    if (!match) {
      throw new StaticLiteralParseError(`invalid number literal near "${this.source.slice(this.index, this.index + 12)}"`);
    }
    const raw = match[0];
    this.index += raw.length;
    const after = this.source[this.index];
    if (after !== undefined && this.isIdentPart(after)) {
      throw new StaticLiteralParseError(`invalid number suffix "${raw}${after}"`);
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new StaticLiteralParseError(`non-finite number literal "${raw}"`);
    }
    return value;
  }

  private expectChar(expected: string): void {
    if (this.source[this.index] !== expected) {
      throw new StaticLiteralParseError(`expected "${expected}"`);
    }
    this.index += 1;
  }
}

async function readFileBoundedIfPresent(filePath: string): Promise<string | undefined> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile() || stat.size > MAX_STATIC_MANIFEST_BYTES) {
      return undefined;
    }
    return await fs.readFile(filePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw err;
  }
}

function safeJsonParse(raw: string): unknown | undefined {
  try {
    return JSON.parse(raw, (key, value) => {
      if (UNSAFE_OBJECT_KEYS.has(key)) {
        throw new StaticLiteralParseError(`forbidden property key "${key}"`);
      }
      return value;
    }) as unknown;
  } catch {
    return undefined;
  }
}

async function readJsonFileIfPresent(filePath: string): Promise<unknown | undefined> {
  const raw = await readFileBoundedIfPresent(filePath);
  if (raw === undefined) {
    return undefined;
  }
  return safeJsonParse(raw);
}

/**
 * Read and strictly validate a contained JSON object inside `resolvedRoot`
 * (rejecting symlinks escaping `resolvedRoot`, dangling symlinks, files larger
 * than `MAX_STATIC_MANIFEST_BYTES`, and forbidden keys such as `__proto__`,
 * `constructor`, or `prototype`).
 */
export async function readContainedJsonStrict(
  resolvedRoot: string,
  relativePath: string,
): Promise<{ status: 'present'; data: Record<string, unknown> } | { status: 'absent' } | { status: 'invalid' }> {
  const target = path.resolve(resolvedRoot, relativePath);
  const rel = path.relative(resolvedRoot, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { status: 'invalid' };
  }
  try {
    await fs.lstat(target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { status: 'absent' } : { status: 'invalid' };
  }
  let realFile: string | undefined;
  try {
    realFile = await resolveContainedFile(resolvedRoot, resolvedRoot, relativePath);
  } catch {
    return { status: 'invalid' };
  }
  if (!realFile) {
    return { status: 'invalid' };
  }
  try {
    const stat = await fs.stat(realFile);
    if (!stat.isFile() || stat.size > MAX_STATIC_MANIFEST_BYTES) {
      return { status: 'invalid' };
    }
    const raw = await fs.readFile(realFile, 'utf-8');
    const parsed = safeJsonParse(raw);
    return isPlainRecord(parsed) ? { status: 'present', data: parsed } : { status: 'invalid' };
  } catch {
    return { status: 'invalid' };
  }
}

async function resolveContainedFile(
  packageRoot: string,
  resolvedRoot: string,
  relativePath: string,
): Promise<string | undefined> {
  const absRoot = path.resolve(packageRoot);
  const resolvedCandidate = path.resolve(packageRoot, relativePath);
  const rel = path.relative(absRoot, resolvedCandidate);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return undefined;
  }
  let realCandidate: string;
  try {
    realCandidate = await fs.realpath(resolvedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw err;
  }
  const realRel = path.relative(resolvedRoot, realCandidate);
  if (realRel === '..' || realRel.startsWith(`..${path.sep}`) || path.isAbsolute(realRel)) {
    return undefined;
  }
  return realCandidate;
}

export type ContainedPluginManifestResult =
  | { kind: 'manifest'; manifest: ManifestV3 }
  | { kind: 'not-plugin' }
  | { kind: 'failed' };

/**
 * Resolve a static V3 plugin manifest using canonical `@kb-labs/core-discovery`
 * rules (`package.json` `kb.manifest` -> `<dir>/manifest.json` or `.json`, else
 * root `kb.plugin.json`) while enforcing `fs.realpath` containment BEFORE
 * reading any file or invoking `loadManifestFile`.
 */
export async function loadContainedPluginManifest(
  packageRoot: string,
): Promise<ContainedPluginManifestResult> {
  let resolvedRoot: string;
  try {
    resolvedRoot = await fs.realpath(packageRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'not-plugin' } : { kind: 'failed' };
  }

  let declaredField: string | undefined;
  const pkgResult = await readContainedJsonStrict(resolvedRoot, 'package.json');
  if (pkgResult.status === 'invalid') {
    return { kind: 'failed' };
  }
  if (pkgResult.status === 'present') {
    declaredField = declaredManifestPath(pkgResult.data);
  }

  if (declaredField !== undefined) {
    const absDeclared = path.resolve(resolvedRoot, declaredField);
    const relDeclared = path.relative(resolvedRoot, absDeclared);
    if (relDeclared === '..' || relDeclared.startsWith(`..${path.sep}`) || path.isAbsolute(relDeclared)) {
      return { kind: 'failed' };
    }
    const ext = path.extname(absDeclared);
    let expectedStaticPath: string;
    if (ext === '.json') {
      expectedStaticPath = absDeclared;
    } else if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      expectedStaticPath = path.join(path.dirname(absDeclared), 'manifest.json');
    } else {
      return { kind: 'failed' };
    }
    let containedManifest: string | undefined;
    try {
      containedManifest = await resolveContainedFile(
        resolvedRoot,
        resolvedRoot,
        path.relative(resolvedRoot, expectedStaticPath),
      );
    } catch {
      return { kind: 'failed' };
    }
    if (!containedManifest) {
      return { kind: 'failed' };
    }
  } else {
    const rawRootPlugin = path.join(resolvedRoot, 'kb.plugin.json');
    try {
      await fs.lstat(rawRootPlugin);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'not-plugin' } : { kind: 'failed' };
    }
    let containedRootPlugin: string | undefined;
    try {
      containedRootPlugin = await resolveContainedFile(resolvedRoot, resolvedRoot, 'kb.plugin.json');
    } catch {
      return { kind: 'failed' };
    }
    if (!containedRootPlugin) {
      return { kind: 'failed' };
    }
  }

  const diag = new DiagnosticCollector();
  const result = await loadManifestFile(resolvedRoot, diag);
  if (result.kind === 'not-plugin') {
    return { kind: 'not-plugin' };
  }
  if (result.kind === 'failed') {
    return { kind: 'failed' };
  }
  return { kind: 'manifest', manifest: result.loaded.manifest };
}

/**
 * Extract an adapter manifest purely statically without executing package code.
 * Checks `kb.adapter.json`, `manifest.json`, `package.json` (`kbLabs.adapterManifest`
 * or `kb.adapterManifest`), `package.json` `kb.adapter.manifest` (contained inside
 * `packageRoot`), and finally an exported `manifest` object literal in `dist/index.js`
 * (`export const manifest = { ... };` or `var manifest = { ... }; export { manifest };`).
 */
export async function loadAdapterManifestStatic(
  packageRoot: string,
  packageId = packageRoot,
): Promise<Record<string, unknown> | null> {
  try {
    const resolvedRoot = await fs.realpath(packageRoot).catch(() => path.resolve(packageRoot));

    // 1. Explicit kb.adapter.json is authoritative — if present (even as a dangling symlink or invalid JSON), never fall back.
    let hasExplicitAdapterJson = false;
    try {
      await fs.lstat(path.join(resolvedRoot, 'kb.adapter.json'));
      hasExplicitAdapterJson = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    if (hasExplicitAdapterJson) {
      const explicitAdapterJsonPath = await resolveContainedFile(packageRoot, resolvedRoot, 'kb.adapter.json');
      if (!explicitAdapterJsonPath) {
        return null;
      }
      const parsed = await readJsonFileIfPresent(explicitAdapterJsonPath);
      return isAdapterManifest(parsed) ? parsed : null;
    }

    // 2. Explicit package.json declarations take precedence over legacy manifest.json / dist/index.js.
    let declaredManifestPath: string | undefined;
    let hasPackageJson = false;
    try {
      await fs.lstat(path.join(resolvedRoot, 'package.json'));
      hasPackageJson = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    if (hasPackageJson) {
      const packageJsonPath = await resolveContainedFile(packageRoot, resolvedRoot, 'package.json');
      if (!packageJsonPath) {
        throw new AdapterManifestLoadError(packageRoot, `package.json in "${packageId}" could not be resolved safely.`);
      }
      const pkg = await readJsonFileIfPresent(packageJsonPath);
      if (!isPlainRecord(pkg)) {
        throw new AdapterManifestLoadError(packageRoot, `package.json in "${packageId}" could not be parsed statically.`);
      }
      const kbLabs = isPlainRecord(pkg.kbLabs) ? pkg.kbLabs : undefined;
      if (kbLabs && kbLabs.adapterManifest !== undefined) {
        return isAdapterManifest(kbLabs.adapterManifest) ? kbLabs.adapterManifest : null;
      }
      const kb = isPlainRecord(pkg.kb) ? pkg.kb : undefined;
      if (kb && kb.adapterManifest !== undefined) {
        return isAdapterManifest(kb.adapterManifest) ? kb.adapterManifest : null;
      }
      const adapterField = kb && isPlainRecord(kb.adapter) ? kb.adapter : undefined;
      if (adapterField && typeof adapterField.manifest === 'string' && adapterField.manifest.length > 0) {
        declaredManifestPath = adapterField.manifest;
      }
    }

    // 3. When kb.adapter.manifest is explicitly declared, inspect ONLY that file (never fall back).
    const candidatePaths: string[] = [];
    if (declaredManifestPath) {
      const realManifest = await resolveContainedFile(packageRoot, resolvedRoot, declaredManifestPath);
      if (realManifest) {
        candidatePaths.push(realManifest);
      }
    } else {
      // 4. Legacy implicit fallbacks only when no explicit adapter declaration exists.
      const legacyManifestPath = await resolveContainedFile(packageRoot, resolvedRoot, 'manifest.json');
      if (legacyManifestPath) {
        const parsed = await readJsonFileIfPresent(legacyManifestPath);
        if (
          isAdapterManifest(parsed)
          && (typeof parsed.schema !== 'string' || parsed.schema.startsWith('kb.adapter/'))
        ) {
          return parsed;
        }
      }
      const realIndex = await resolveContainedFile(packageRoot, resolvedRoot, path.join('dist', 'index.js'));
      if (realIndex) {
        candidatePaths.push(realIndex);
      }
    }

    for (const filePath of candidatePaths) {
      const source = await readFileBoundedIfPresent(filePath);
      if (source === undefined) {
        continue;
      }

      if (filePath.endsWith('.json')) {
        const parsed = safeJsonParse(source);
        if (isAdapterManifest(parsed)) {
          return parsed;
        }
        continue;
      }

      const parser = new StaticObjectLiteralParser(source);
      const exportError = parser.getManifestExportError();
      if (exportError) {
        console.warn(
          `[marketplace] Skipping static manifest cache for adapter "${packageId}": ${exportError}`,
        );
        return null;
      }
      const start = parser.findExportedManifestStart();
      if (start === null) {
        continue;
      }

      try {
        const parsed = parser.parseObjectAt(start);
        if (isAdapterManifest(parsed)) {
          return parsed;
        }
        return null;
      } catch (err) {
        console.warn(
          `[marketplace] Skipping static manifest cache for adapter "${packageId}": ${(err as Error).message}`,
        );
        return null;
      }
    }

    return null;
  } catch (err) {
    if (err instanceof AdapterManifestLoadError) {
      throw err;
    }
    throw new AdapterManifestLoadError(
      packageRoot,
      `Failed to read adapter manifest in "${packageId}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readAuthorString(value: unknown): string | undefined {
  const direct = readNonEmptyString(value);
  if (direct) { return direct; }
  if (isPlainRecord(value)) {
    return readNonEmptyString(value.name);
  }
  return undefined;
}

function extractConfigHints(configSchema: unknown): MarketplaceAdapterConfigHint[] {
  if (!isPlainRecord(configSchema)) { return []; }
  const hints: MarketplaceAdapterConfigHint[] = [];
  for (const [key, rawField] of Object.entries(configSchema)) {
    if (!isPlainRecord(rawField)) { continue; }
    const env = readNonEmptyString(rawField.env);
    const description = readNonEmptyString(rawField.description);
    // Intentionally omit `default` and any raw config value so secret material never leaks.
    hints.push({
      key,
      ...(env ? { env } : {}),
      ...(typeof rawField.required === 'boolean' ? { required: rawField.required } : {}),
      ...(typeof rawField.secret === 'boolean' ? { secret: rawField.secret } : {}),
      ...(description ? { description } : {}),
    });
  }
  return hints;
}

async function extractAdapterMetadata(
  packageRoot: string | undefined,
  packageId: string,
  activeSlots: string[],
): Promise<{
  displayName?: string;
  description?: string;
  author?: string;
  license?: string;
  adapterMeta: MarketplaceAdapterMeta;
}> {
  let manifest: Record<string, unknown> | null = null;
  let pkgJson: Record<string, unknown> | undefined;
  if (packageRoot) {
    manifest = await loadAdapterManifestStatic(packageRoot, packageId).catch(() => null);
    const resolvedRoot = await fs.realpath(packageRoot).catch(() => path.resolve(packageRoot));
    const pkgPath = await resolveContainedFile(packageRoot, resolvedRoot, 'package.json').catch(() => undefined);
    if (pkgPath) {
      const parsedPkg = await readJsonFileIfPresent(pkgPath).catch(() => undefined);
      if (isPlainRecord(parsedPkg)) {
        pkgJson = parsedPkg;
      }
    }
  }
  const displayName = readNonEmptyString(manifest?.name);
  const description = readNonEmptyString(manifest?.description) ?? readNonEmptyString(pkgJson?.description);
  const author = readAuthorString(manifest?.author) ?? readAuthorString(pkgJson?.author);
  const license = readNonEmptyString(manifest?.license) ?? readNonEmptyString(pkgJson?.license);
  const rawImplements = manifest?.implements;
  const implementsList = typeof rawImplements === 'string' && rawImplements.trim().length > 0
    ? [rawImplements.trim()]
    : Array.isArray(rawImplements)
      ? rawImplements.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : undefined;
  const type = readNonEmptyString(manifest?.type);
  const capabilities = isPlainRecord(manifest?.capabilities) ? manifest.capabilities : undefined;
  const configHints = extractConfigHints(manifest?.configSchema);
  const adapterMeta: MarketplaceAdapterMeta = {
    ...(implementsList?.length ? { implements: implementsList } : {}),
    ...(type ? { type } : {}),
    ...(capabilities ? { capabilities } : {}),
    activeSlots,
    ...(configHints.length > 0 ? { configHints } : {}),
  };
  return {
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(license ? { license } : {}),
    adapterMeta,
  };
}

function computeEntryPinRevision(id: string, entry: MarketplaceLockEntry | null | undefined): string {
  if (!entry) { return ABSENT_PIN_REVISION; }
  return computeMarketplacePinRevision({
    source: entry.source,
    id,
    version: entry.version ?? '',
    integrity: 'integrity' in entry ? entry.integrity : undefined,
    link: entry.source === 'local' ? entry.link : undefined,
    marketplaceSource: entry.source === 'marketplace' ? entry.marketplaceSource : undefined,
    marketplaceSourceUrl: entry.source === 'marketplace' && 'marketplaceSourceUrl' in entry
      ? entry.marketplaceSourceUrl
      : undefined,
    marketplaceSourceKeyFingerprint: entry.source === 'marketplace' && 'marketplaceSourceKeyFingerprint' in entry
      ? entry.marketplaceSourceKeyFingerprint
      : undefined,
  });
}

type ExistingPluginMatch =
  | { kind: 'absent' }
  | { kind: 'found'; id: string; entry: MarketplaceLockEntry }
  | { kind: 'adapter'; id: string }
  | { kind: 'ambiguous'; ids: string[] };

function findExistingPluginLockEntry(
  lock: MarketplaceLock | null,
  canonicalIdentity: string,
): ExistingPluginMatch {
  if (!lock) { return { kind: 'absent' }; }
  const pluginMatches = Object.entries(lock.plugins).filter(([id, entry]) =>
    id === canonicalIdentity || ('package' in entry && entry.package === canonicalIdentity),
  );
  if (pluginMatches.length > 1) {
    return { kind: 'ambiguous', ids: pluginMatches.map(([id]) => id).sort() };
  }
  const adapterMatch = Object.entries(lock.adapters ?? {}).find(([id, entry]) =>
    id === canonicalIdentity || ('package' in entry && entry.package === canonicalIdentity),
  );
  if (pluginMatches.length === 1 && adapterMatch) {
    return { kind: 'ambiguous', ids: [pluginMatches[0]![0], adapterMatch[0]].sort() };
  }
  if (pluginMatches.length === 1) {
    return { kind: 'found', id: pluginMatches[0]![0], entry: pluginMatches[0]![1] };
  }
  if (adapterMatch) {
    return { kind: 'adapter', id: adapterMatch[0] };
  }
  return { kind: 'absent' };
}

function resolveOwnedRegistryVersionDir(
  scopeRoot: string,
  entry: MarketplaceLockEntry,
): { packageDir: string; versionDir: string } | null {
  if (!('resolvedPath' in entry) || typeof entry.resolvedPath !== 'string') {
    return null;
  }
  const normalized = entry.resolvedPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const prefix = '.kb/registry-packages/';
  if (!normalized.startsWith(prefix)) {
    return null;
  }
  const parts = normalized.slice(prefix.length).split('/');
  if (parts.length < 2 || !parts[0] || !parts[1] || parts[0] === '..' || parts[1] === '..') {
    return null;
  }
  const registryRoot = path.resolve(scopeRoot, '.kb', 'registry-packages');
  const packageDir = path.resolve(registryRoot, parts[0]);
  const versionDir = path.resolve(packageDir, parts[1]);
  if (!versionDir.startsWith(`${packageDir}${path.sep}`)) {
    return null;
  }
  return { packageDir, versionDir };
}

async function writeMarketplaceLockDurable(
  lockPath: string,
  lock: MarketplaceLock,
  scope: MarketplaceScope,
): Promise<void> {
  const serialized = {
    schema: 'kb.marketplace/3' as const,
    plugins: Object.fromEntries(
      Object.entries(lock.plugins)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([id, entry]) => [
          id,
          entry.source === 'local'
            ? {
                link: entry.link,
                ...(entry.package ? { package: entry.package } : {}),
                ...(entry.artifactSha256
                  ? {
                      artifactSha256: entry.artifactSha256,
                      ...(entry.version ? { version: entry.version } : {}),
                      ...(entry.integrity ? { integrity: entry.integrity } : {}),
                    }
                  : {}),
                enabled: entry.enabled ?? true,
                source: entry.source,
              }
            : entry.source === 'platform'
              ? {
                  version: entry.version,
                  integrity: entry.integrity,
                  package: entry.package,
                  resolvedPath: entry.resolvedPath,
                  enabled: entry.enabled ?? true,
                  source: entry.source,
                }
              : {
                  version: entry.version,
                  integrity: entry.integrity,
                  ...(entry.treeIntegrity ? { treeIntegrity: entry.treeIntegrity } : {}),
                  package: entry.package,
                  ...(entry.artifactSha256 ? { artifactSha256: entry.artifactSha256 } : {}),
                  ...(entry.resolvedPath && !entry.resolvedPath.startsWith('store:')
                    ? { resolvedPath: entry.resolvedPath }
                    : {}),
                  enabled: entry.enabled ?? true,
                  source: entry.source,
                  ...(entry.primaryKind ? { primaryKind: entry.primaryKind } : {}),
                  ...(entry.provides ? { provides: entry.provides } : {}),
                  marketplaceSource: entry.marketplaceSource,
                  ...(entry.marketplaceSourceUrl ? { marketplaceSourceUrl: entry.marketplaceSourceUrl } : {}),
                  ...(entry.marketplaceSourceChannel ? { marketplaceSourceChannel: entry.marketplaceSourceChannel } : {}),
                  ...(entry.marketplaceSourceKeyFingerprint
                    ? { marketplaceSourceKeyFingerprint: entry.marketplaceSourceKeyFingerprint }
                    : {}),
                  ...(entry.marketplaceSignatureSubject
                    ? { marketplaceSignatureSubject: entry.marketplaceSignatureSubject }
                    : {}),
                  signatureStatus: entry.signatureStatus,
                  ...(entry.signature ? { signature: entry.signature } : {}),
                  ...(entry.trust ? { trust: entry.trust } : {}),
                },
        ]),
    ),
    ...(lock.adapters && Object.keys(lock.adapters).length > 0
      ? {
          adapters: Object.fromEntries(
            Object.entries(lock.adapters)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([id, entry]) => [
                id,
                entry.source === 'local'
                  ? {
                      link: entry.link,
                      ...(entry.package ? { package: entry.package } : {}),
                      ...(entry.artifactSha256
                        ? {
                            artifactSha256: entry.artifactSha256,
                            ...(entry.version ? { version: entry.version } : {}),
                            ...(entry.integrity ? { integrity: entry.integrity } : {}),
                          }
                        : {}),
                      enabled: entry.enabled ?? true,
                      source: entry.source,
                    }
                  : {
                      version: entry.version,
                      integrity: entry.integrity,
                      ...(entry.source === 'marketplace' && entry.treeIntegrity
                        ? { treeIntegrity: entry.treeIntegrity }
                        : {}),
                      ...(entry.package ? { package: entry.package } : {}),
                      ...(entry.source === 'marketplace' && entry.artifactSha256
                        ? { artifactSha256: entry.artifactSha256 }
                        : {}),
                      resolvedPath: entry.resolvedPath,
                      enabled: entry.enabled ?? true,
                      source: entry.source,
                      ...(entry.source === 'marketplace'
                        ? {
                            marketplaceSource: entry.marketplaceSource,
                            ...(entry.marketplaceSourceUrl ? { marketplaceSourceUrl: entry.marketplaceSourceUrl } : {}),
                            ...(entry.marketplaceSourceChannel
                              ? { marketplaceSourceChannel: entry.marketplaceSourceChannel }
                              : {}),
                            ...(entry.marketplaceSourceKeyFingerprint
                              ? { marketplaceSourceKeyFingerprint: entry.marketplaceSourceKeyFingerprint }
                              : {}),
                            ...(entry.marketplaceSignatureSubject
                              ? { marketplaceSignatureSubject: entry.marketplaceSignatureSubject }
                              : {}),
                            signatureStatus: entry.signatureStatus,
                            ...(entry.managedBy ? { managedBy: entry.managedBy } : {}),
                            ...('signature' in entry && entry.signature ? { signature: entry.signature } : {}),
                            ...('trust' in entry && entry.trust ? { trust: entry.trust } : {}),
                            ...('primaryKind' in entry && entry.primaryKind
                              ? { primaryKind: entry.primaryKind }
                              : {}),
                            ...('provides' in entry && entry.provides ? { provides: entry.provides } : {}),
                          }
                        : {}),
                    },
              ]),
          ),
        }
      : {}),
  };

  const validation = validateMarketplaceLock(serialized, scope);
  if (!validation.valid) {
    const message = validation.entry
      ? `Marketplace lock entry "${validation.entry}" is invalid: ${validation.reason}`
      : `Marketplace lock is invalid: ${validation.reason}`;
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_MARKETPLACE_LOCK_INVALID', {
      details: { path: lockPath, reason: message, scope },
    }));
  }

  const dir = path.dirname(lockPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${lockPath}.tmp.${crypto.randomUUID()}`;
  const content = `${JSON.stringify(serialized, null, 2)}\n`;
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, 'w', 0o644);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
  await fs.rename(tmpPath, lockPath);
  // Best-effort directory fsync for crash durability on POSIX filesystems.
  const dirHandle = await fs.open(dir, 'r').catch(() => undefined);
  if (dirHandle) {
    await dirHandle.sync().catch(() => undefined);
    await dirHandle.close().catch(() => undefined);
  }
}

function findInstalledPin(
  lock: MarketplaceLock | null,
  packageId: string,
  canonicalIdentity?: string,
): { version: string; integrity: string } | undefined {
  if (!lock) { return undefined; }
  const identities = new Set([packageId, canonicalIdentity].filter((value): value is string => !!value));
  const plugin = Object.entries(lock.plugins).find(([id, entry]) =>
    identities.has(id) || (entry.source !== 'local' && identities.has(entry.package)),
  )?.[1];
  if (plugin && plugin.source !== 'local') {
    return { version: plugin.version, integrity: plugin.integrity };
  }
  const adapter = Object.entries(lock.adapters ?? {}).find(([id, entry]) => identities.has(id) ||
    (entry.source === 'marketplace' && 'package' in entry && typeof entry.package === 'string' && identities.has(entry.package)))?.[1];
  return adapter && adapter.source !== 'local' ? { version: adapter.version, integrity: adapter.integrity } : undefined;
}

function getExactSpecVersion(spec: string): string | undefined {
  const separator = spec.startsWith('@') ? spec.lastIndexOf('@') : spec.indexOf('@');
  const scopeSeparator = spec.startsWith('@') ? spec.indexOf('/') : -1;
  if (separator <= 0 || (spec.startsWith('@') && separator <= scopeSeparator)) { return undefined; }
  const version = spec.slice(separator + 1);
  return semver.valid(version) === version ? version : undefined;
}

function stripSpecVersion(spec: string): string {
  const separator = spec.startsWith('@') ? spec.lastIndexOf('@') : spec.indexOf('@');
  const scopeSeparator = spec.startsWith('@') ? spec.indexOf('/') : -1;
  return separator > 0 && (!spec.startsWith('@') || separator > scopeSeparator)
    ? spec.slice(0, separator)
    : spec;
}

const ENCODED_PATH_TRAP_RE = /%(?:2f|5c|2e)/i;

function hasUnsafeUrlPath(raw: string, parsedPathname: string): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd >= 0) {
    const afterScheme = raw.slice(schemeEnd + 3);
    const queryIdx = afterScheme.search(/[?#]/);
    const authorityAndPath = queryIdx >= 0 ? afterScheme.slice(0, queryIdx) : afterScheme;
    if (authorityAndPath.includes('\0') || authorityAndPath.includes('\\')) {
      return true;
    }
    const pathStart = authorityAndPath.indexOf('/');
    if (pathStart >= 0) {
      const rawPath = authorityAndPath.slice(pathStart);
      if (ENCODED_PATH_TRAP_RE.test(rawPath)) {
        return true;
      }
      if (rawPath.split('/').some(segment => segment === '.' || segment === '..')) {
        return true;
      }
    }
  }
  return parsedPathname.includes('\0') || parsedPathname.includes('\\') || ENCODED_PATH_TRAP_RE.test(parsedPathname);
}

function normalizeSourceUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return '';
    }
    if (hasUnsafeUrlPath(value, url.pathname)) {
      return '';
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const normalizedPath = path.posix.normalize(url.pathname).replace(/\/+$/, '');
    url.pathname = normalizedPath === '' ? '/' : normalizedPath;
    return url.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

type SourceMatchResult =
  | { status: 'matched'; source: MarketplaceSource }
  | { status: 'missing' }
  | { status: 'key-mismatch' }
  | { status: 'ambiguous' };

function matchConfiguredSource(
  sources: readonly MarketplaceSource[],
  expected: { kind: MarketplaceSourceKind; url: string; keyFingerprint?: string },
  options?: { requireVerifyArtifact?: boolean },
): SourceMatchResult {
  const expectedNormalizedUrl = normalizeBootstrapSourceUrl(expected.url);
  if (!expectedNormalizedUrl) {
    return { status: 'missing' };
  }
  const urlMatches = sources.filter(candidate => {
    if (candidate.kind !== expected.kind) { return false; }
    if (options?.requireVerifyArtifact && !candidate.verifyArtifact) { return false; }
    if (expected.kind === 'registry') {
      const rawA = candidate.sourceUrl;
      const rawB = candidate.registrySourceUrl;
      if (rawA && rawB) {
        const normA = normalizeBootstrapSourceUrl(rawA);
        const normB = normalizeBootstrapSourceUrl(rawB);
        if (!normA || !normB || normA !== normB) { return false; }
        return normA === expectedNormalizedUrl;
      }
      const candidateUrl = rawA ?? rawB ?? '';
      return Boolean(candidateUrl) && normalizeBootstrapSourceUrl(candidateUrl) === expectedNormalizedUrl;
    }
    return Boolean(candidate.sourceUrl) && normalizeBootstrapSourceUrl(candidate.sourceUrl!) === expectedNormalizedUrl;
  });
  if (urlMatches.length === 0) {
    return { status: 'missing' };
  }
  if (expected.kind === 'registry' && expected.keyFingerprint) {
    const keyMatches = urlMatches.filter(candidate =>
      keyFingerprintMatches(candidate.verificationKey, expected.keyFingerprint));
    if (keyMatches.length === 0) {
      return { status: 'key-mismatch' };
    }
    if (keyMatches.length > 1) {
      return { status: 'ambiguous' };
    }
    return { status: 'matched', source: keyMatches[0]! };
  }
  if (urlMatches.length > 1) {
    return { status: 'ambiguous' };
  }
  return { status: 'matched', source: urlMatches[0]! };
}

function isOfflineArchiveCacheMiss(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const code = 'code' in error ? (error as { code?: unknown }).code : undefined;
  if (code === 'ENOENT') {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /missing from the (?:offline|local) cache|offline cache miss|no such file or directory/i.test(message);
}

function isPathWithinRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function copyLocalLinkTreeSafe(srcDir: string, dstDir: string, rootReal: string): Promise<void> {
  await fs.mkdir(dstDir, { recursive: true });
  const entries = await fs.readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isSymbolicLink()) {
      const target = await fs.readlink(srcPath);
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(srcDir, target);
      if (!isPathWithinRoot(rootReal, resolvedTarget)) {
        throw bootstrapInputError(`Preserved local Marketplace link contains a symlink escaping its package root: ${entry.name}`);
      }
      await fs.symlink(target, dstPath);
    } else if (entry.isDirectory()) {
      await copyLocalLinkTreeSafe(srcPath, dstPath, rootReal);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, dstPath);
    }
  }
}

async function materializePreservedLocalLink(scopeRoot: string, rawLink: string): Promise<{ exists: boolean; link: string }> {
  if (path.isAbsolute(rawLink)) {
    const resolved = await fs.realpath(rawLink).catch(() => undefined);
    if (!resolved) {
      return { exists: false, link: rawLink };
    }
    const stat = await fs.lstat(resolved).catch(() => undefined);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) {
      return { exists: false, link: rawLink };
    }
    return { exists: true, link: resolved };
  }
  const directCandidate = path.resolve(scopeRoot, rawLink);
  if (await fs.stat(directCandidate).then(stat => stat.isDirectory(), () => false)) {
    return { exists: true, link: rawLink };
  }
  // When bootstrapping a staged version root (<installRoot>/versions/<name>),
  // resolve relative local links against the active root (<installRoot>/current).
  // Copy targets inside the outgoing version root into the stage root so the
  // entry survives activation and removal of the outgoing version; rebase
  // targets outside the outgoing version root to their resolved absolute path.
  const resolvedScope = await fs.realpath(scopeRoot).catch(() => path.resolve(scopeRoot));
  if (path.basename(path.dirname(resolvedScope)) === 'versions') {
    const installRoot = path.dirname(path.dirname(resolvedScope));
    let activeRoot: string;
    try {
      activeRoot = await fs.realpath(path.join(installRoot, 'current'));
    } catch {
      return { exists: false, link: rawLink };
    }
    const activeCandidate = path.resolve(activeRoot, rawLink);
    const activeStat = await fs.stat(activeCandidate).then(stat => stat, () => null);
    if (!activeStat?.isDirectory()) {
      return { exists: false, link: rawLink };
    }
    const activeCandidateReal = await fs.realpath(activeCandidate);
    if (isPathWithinRoot(activeRoot, activeCandidateReal)) {
      const stageCandidate = path.resolve(resolvedScope, rawLink);
      if (!isPathWithinRoot(resolvedScope, stageCandidate)) {
        return { exists: false, link: rawLink };
      }
      await copyLocalLinkTreeSafe(activeCandidateReal, stageCandidate, activeCandidateReal);
      return { exists: true, link: rawLink };
    }
    return { exists: true, link: activeCandidateReal };
  }
  return { exists: false, link: rawLink };
}

export type BootstrapDiagnosticReason =
  | 'REGISTRY_SOURCE_MISSING'
  | 'REGISTRY_KEY_MISMATCH'
  | 'REGISTRY_SOURCE_AMBIGUOUS'
  | 'REGISTRY_PROVENANCE_UNSUPPORTED'
  | 'REGISTRY_ARCHIVE_UNAVAILABLE';

export interface BootstrapDiagnosticDetails {
  reason: BootstrapDiagnosticReason;
  packageId?: string;
  version?: string;
  expectedSource?: { kind: MarketplaceSourceKind; url: string };
  configuredSources?: Array<{ kind: MarketplaceSourceKind; url: string }>;
}

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const URL_IN_TEXT_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>)\]}]+/g;
const NPMRC_SECRET_RE = /((?:^|[\s,;])(?:\/\/[^\s:]+:)?(?:_authToken|_auth|_password|password|username|email)\s*[:=]\s*)([^\s,;]+)/gi;
const GENERIC_CREDENTIAL_RE = /((?:^|[\s;,&?])(?:[A-Za-z0-9._-]*?(?:authToken|token|secret|password|apikey|api_key|bearer|_auth|_authToken|share_token|access_token))\s*[:=]\s*)([^\s;,&]+)/gi;
const AUTH_HEADER_RE = /\b(authorization\s*[:=]\s*(?:bearer|basic)\s+)([^\s,;]+)/gi;
const BEARER_OR_BASIC_RE = /\b(bearer|basic)(\s+)([A-Za-z0-9._~+/=-]{6,})/gi;
const KNOWN_TOKEN_RE = /\b(?:kbrt|npm|ghp|gho|ghu|ghs|ghr|glpat)-[A-Za-z0-9._-]+|\b(?:kbrt|npm)_[A-Za-z0-9._-]+/gi;
const QUERY_SECRET_PARAM_RE = /([?&](?:token|auth|secret|key|password|access_token|share_token|sig|signature)=)([^&#\s]+)/gi;

function redactUrlPathOutsideAllowlist(sanitizedUrl: string): string {
  try {
    const parsed = new URL(sanitizedUrl);
    if (parsed.pathname && parsed.pathname !== '/') {
      return `${parsed.origin}/<redacted>`;
    }
    return sanitizedUrl;
  } catch {
    return '<invalid-url>';
  }
}

export function createBootstrapProgressEmitter(
  initialTotal: number,
  options?: {
    opId?: string;
    heartbeatMs?: number;
    write?: (line: string) => void;
  },
): {
  emit: (stage: 'prepare' | 'materialize' | 'resolve' | 'verify' | 'commit' | 'rollback' | 'complete' | 'heartbeat', sourceKind: 'registry' | 'npm' | 'mixed' | 'local' | 'cache', completed: number, status: 'started' | 'running' | 'ok' | 'failed' | 'heartbeat') => void;
  setTotal: (total: number) => void;
  stop: () => void;
} {
  const startedAt = Date.now();
  const rawOpId = options?.opId ?? crypto.randomUUID();
  const opId = redactDiagnosticText(rawOpId).replace(/[\r\n\t]/g, ' ').slice(0, 128) || 'bootstrap';
  let total = Math.max(0, initialTotal);
  let lastStage: 'prepare' | 'materialize' | 'resolve' | 'verify' | 'commit' | 'rollback' | 'complete' | 'heartbeat' = 'prepare';
  let lastSourceKind: 'registry' | 'npm' | 'mixed' | 'local' | 'cache' = 'mixed';
  let lastCompleted = 0;
  let stopped = false;
  const writeLine = options?.write ?? ((line: string) => {
    try { process.stderr.write(line); } catch { /* Best-effort progress stream must never crash bootstrap. */ }
  });
  const emit = (
    stage: 'prepare' | 'materialize' | 'resolve' | 'verify' | 'commit' | 'rollback' | 'complete' | 'heartbeat',
    sourceKind: 'registry' | 'npm' | 'mixed' | 'local' | 'cache',
    completed: number,
    status: 'started' | 'running' | 'ok' | 'failed' | 'heartbeat',
  ): void => {
    if (stopped) { return; }
    lastStage = stage;
    lastSourceKind = sourceKind;
    lastCompleted = Math.max(0, completed);
    const payload = {
      schema: 'kb.marketplace.bootstrap-progress/v1',
      opId,
      stage,
      sourceKind,
      completed: lastCompleted,
      total,
      elapsedMs: Math.max(0, Date.now() - startedAt),
      status,
    };
    const serialized = `${JSON.stringify(payload)}\n`;
    if (serialized.length <= 2048) {
      writeLine(serialized);
    }
  };
  const heartbeatMs = options?.heartbeatMs ?? 5_000;
  const timer = heartbeatMs > 0 ? setInterval(() => {
    emit(lastStage, lastSourceKind, lastCompleted, 'heartbeat');
  }, heartbeatMs) : undefined;
  timer?.unref?.();
  return {
    emit,
    setTotal: (nextTotal: number) => { total = Math.max(0, nextTotal); },
    stop: () => {
      if (stopped) { return; }
      stopped = true;
      if (timer) { clearInterval(timer); }
    },
  };
}

export function redactDiagnosticText(value: string, allowedSourceUrls?: ReadonlySet<string>): string {
  const withoutControls = value.replace(ANSI_ESCAPE_RE, ' ').replace(CONTROL_CHAR_RE, ' ');
  const withoutUrls = withoutControls.replace(URL_IN_TEXT_RE, (rawMatch) => {
    let trailing = '';
    let candidate = rawMatch;
    while (/[.,;:]$/.test(candidate)) {
      trailing = candidate.slice(-1) + trailing;
      candidate = candidate.slice(0, -1);
    }
    const sanitized = redactSourceUrlForDiagnostic(candidate);
    if (sanitized.startsWith('<') || !sanitized) {
      return `${sanitized}${trailing}`;
    }
    const finalUrl = allowedSourceUrls?.has(sanitized)
      ? sanitized
      : redactUrlPathOutsideAllowlist(sanitized);
    return `${finalUrl}${trailing}`;
  });
  return withoutUrls
    .replace(NPMRC_SECRET_RE, '$1[REDACTED]')
    .replace(GENERIC_CREDENTIAL_RE, '$1[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(BEARER_OR_BASIC_RE, '$1$2[REDACTED]')
    .replace(QUERY_SECRET_PARAM_RE, '$1[REDACTED]')
    .replace(KNOWN_TOKEN_RE, '[REDACTED]');
}

export function redactSourceUrlForDiagnostic(value: string): string {
  const cleaned = value.replace(ANSI_ESCAPE_RE, ' ').replace(CONTROL_CHAR_RE, ' ').trim();
  if (!cleaned) { return ''; }
  try {
    const url = new URL(cleaned);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return '<redacted-url>';
    }
    if (hasUnsafeUrlPath(cleaned, url.pathname)) {
      return '<invalid-url>';
    }
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const normalizedPath = path.posix.normalize(url.pathname).replace(/\/+$/, '');
    url.pathname = normalizedPath === '' ? '/' : normalizedPath;
    const sanitized = url.toString().replace(/\/$/, '');
    return sanitized
      .replace(NPMRC_SECRET_RE, '$1[REDACTED]')
      .replace(GENERIC_CREDENTIAL_RE, '$1[REDACTED]')
      .replace(KNOWN_TOKEN_RE, '[REDACTED]');
  } catch {
    return '<invalid-url>';
  }
}

function normalizeBootstrapSourceUrl(value: string): string {
  return normalizeSourceUrl(value);
}

function bootstrapInputError(
  message: string,
  diagnosticDetails?: BootstrapDiagnosticDetails,
): ErrorEnvelopeError {
  if (!diagnosticDetails) {
    return new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
      details: { field: 'marketplaceBootstrap' },
      message: redactDiagnosticText(message),
    }));
  }
  const expectedSource = diagnosticDetails.expectedSource !== undefined
    ? {
        kind: diagnosticDetails.expectedSource.kind,
        url: redactSourceUrlForDiagnostic(diagnosticDetails.expectedSource.url),
      }
    : undefined;
  const configuredSources = diagnosticDetails.configuredSources !== undefined
    ? diagnosticDetails.configuredSources.map(source => ({
        kind: source.kind,
        url: redactSourceUrlForDiagnostic(source.url),
      }))
    : undefined;
  const allowedUrls = new Set<string>();
  if (expectedSource?.url && !expectedSource.url.startsWith('<')) {
    allowedUrls.add(expectedSource.url);
  }
  for (const source of configuredSources ?? []) {
    if (source.url && !source.url.startsWith('<')) {
      allowedUrls.add(source.url);
    }
  }
  const details = {
    field: 'marketplaceBootstrap',
    reason: diagnosticDetails.reason,
    ...(diagnosticDetails.packageId !== undefined ? { packageId: redactDiagnosticText(diagnosticDetails.packageId, allowedUrls) } : {}),
    ...(diagnosticDetails.version !== undefined ? { version: redactDiagnosticText(diagnosticDetails.version, allowedUrls) } : {}),
    ...(expectedSource !== undefined ? { expectedSource } : {}),
    ...(configuredSources !== undefined ? { configuredSources } : {}),
  };
  return new ErrorEnvelopeError(createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
    details,
    message: redactDiagnosticText(message, allowedUrls),
  }));
}

function validateBootstrapRequest(value: MarketplaceBootstrapRequest): void {
  if (!value || value.schema !== 'kb.marketplace.bootstrap/v1' || !Array.isArray(value.adapters) ||
    !Array.isArray(value.sealedArtifacts) || !Array.isArray(value.platformRuntimeArtifacts) || typeof value.platformRuntimeCacheRoot !== 'string' || !path.isAbsolute(value.platformRuntimeCacheRoot) || !value.pnpm || !path.isAbsolute(value.pnpm.node) || !path.isAbsolute(value.pnpm.script) ||
    !path.isAbsolute(value.pnpm.corepackHome) || !path.isAbsolute(value.pnpm.cacheDir) || !path.isAbsolute(value.pnpm.storeDir) || typeof value.pnpm.offline !== 'boolean' ||
    !value.mutationLock || typeof value.mutationLock.path !== 'string' || !path.isAbsolute(value.mutationLock.path) ||
    typeof value.mutationLock.token !== 'string' || value.mutationLock.token.length < 16 || value.mutationLock.token.length > 200 ||
    (value.preservedEntries !== undefined && !Array.isArray(value.preservedEntries))) {
    throw bootstrapInputError('Marketplace bootstrap request is malformed.');
  }
  if ((value.adapters.length === 0 && value.preservedEntries?.length === 0) || value.sealedArtifacts.length === 0) {
    throw bootstrapInputError('Marketplace bootstrap requires exact adapter and sealed platform artifact pins.');
  }
  const ids = new Map<string, MarketplaceBootstrapAdapterPin>();
  const packages = new Map<string, MarketplaceBootstrapAdapterPin>();
  for (const pin of value.adapters) {
    if (!pin || typeof pin.id !== 'string' || !pin.id || typeof pin.package !== 'string' || !pin.package ||
      !semver.valid(pin.version) || !/^[a-f0-9]{64}$/.test(pin.sha256) ||
      !isValidMarketplaceIntegrity(pin.integrity) || !pin.source ||
      !['npm', 'registry'].includes(pin.source.kind) || !normalizeBootstrapSourceUrl(pin.source.url)) {
      throw bootstrapInputError('Marketplace adapter pin is malformed.');
    }
    const lowerPkg = pin.package.toLowerCase();
    const prior = ids.get(pin.id) ?? packages.get(lowerPkg);
    if (prior) {
      const crossSource = prior.source.kind !== pin.source.kind;
      throw bootstrapInputError(
        crossSource
          ? `Marketplace adapter pins contain conflicting ${prior.source.kind} vs ${pin.source.kind} identities for ${pin.package}.`
          : 'Marketplace adapter pins contain duplicate identities.',
      );
    }
    ids.set(pin.id, pin);
    packages.set(lowerPkg, pin);
    const dependencyKeys = new Set<string>();
    const dependencyIdentities = new Map<string, MarketplaceBootstrapRuntimeDependency>();
    for (const dependency of pin.runtimeDependencies ?? []) {
      if (!dependency || typeof dependency.from !== 'string' || !dependency.from || typeof dependency.package !== 'string' || !dependency.package ||
        typeof dependency.range !== 'string' || !semver.validRange(dependency.range) || !semver.valid(dependency.version) ||
        !semver.satisfies(dependency.version, dependency.range, { includePrerelease: true }) ||
        !/^[a-f0-9]{64}$/.test(dependency.sha256) || !isValidMarketplaceIntegrity(dependency.integrity) ||
        !['dependency', 'optional', 'peer'].includes(dependency.dependencyType) || !['platform', 'marketplace'].includes(dependency.owner)) {
        throw bootstrapInputError(`Runtime dependency pin for ${pin.id} is malformed.`);
      }
      if (dependency.owner === 'platform' && dependency.source !== undefined) {
        throw bootstrapInputError(`Platform runtime dependency ${dependency.package} must not declare a Marketplace source.`);
      }
      if (dependency.owner === 'marketplace' && (!dependency.source || dependency.source.kind !== pin.source.kind ||
        normalizeBootstrapSourceUrl(dependency.source.url) !== normalizeBootstrapSourceUrl(pin.source.url))) {
        throw bootstrapInputError(`Marketplace runtime dependency ${dependency.package} does not match the adapter source.`);
      }
      const previousIdentity = dependencyIdentities.get(dependency.package);
      if (previousIdentity && (previousIdentity.version !== dependency.version || previousIdentity.sha256 !== dependency.sha256 ||
        previousIdentity.integrity !== dependency.integrity || previousIdentity.owner !== dependency.owner ||
        JSON.stringify(previousIdentity.source) !== JSON.stringify(dependency.source))) {
        throw bootstrapInputError(`Runtime dependency package ${dependency.package} has conflicting exact identities.`);
      }
      dependencyIdentities.set(dependency.package, dependency);
      const key = `${dependency.from}\0${dependency.package}\0${dependency.range}\0${dependency.dependencyType}`;
      if (dependencyKeys.has(key)) { throw bootstrapInputError(`Runtime dependency pins for ${pin.id} contain duplicates.`); }
      dependencyKeys.add(key);
    }
  }
  const sealed = new Set<string>();
  const platformRuntime = new Map<string, { version: string; sha256: string; integrity: string }>();
  for (const artifact of value.sealedArtifacts) {
    if (!artifact || typeof artifact.package !== 'string' || !artifact.package || !semver.valid(artifact.version) || !/^[a-f0-9]{64}$/.test(artifact.sha256) || sealed.has(artifact.package)) {
      throw bootstrapInputError('Sealed platform artifact pins are malformed.');
    }
    sealed.add(artifact.package);
  }
  for (const artifact of value.platformRuntimeArtifacts) {
    if (!artifact || typeof artifact.package !== 'string' || !artifact.package || !semver.valid(artifact.version) ||
      !/^[a-f0-9]{64}$/.test(artifact.sha256) || !isValidMarketplaceIntegrity(artifact.integrity) ||
      sealed.has(artifact.package) || platformRuntime.has(artifact.package)) {
      throw bootstrapInputError('Platform runtime artifact pins are malformed or overlap platform roots.');
    }
    platformRuntime.set(artifact.package, artifact);
  }
  for (const pin of value.adapters) {
    for (const dependency of pin.runtimeDependencies ?? []) {
      if (dependency.owner !== 'platform') { continue; }
      const root = value.sealedArtifacts.find(item => item.package === dependency.package);
      const runtime = platformRuntime.get(dependency.package);
      const match = root
        ? root.version === dependency.version && root.sha256 === dependency.sha256
        : runtime?.version === dependency.version && runtime.sha256 === dependency.sha256 && runtime.integrity === dependency.integrity;
      if (!match) { throw bootstrapInputError(`Platform runtime dependency ${dependency.package}@${dependency.version} is not sealed in this plan.`); }
    }
  }

  const preservedIds = new Set<string>();
  for (const preserved of value.preservedEntries ?? []) {
    const record = preservedEntryToRecord(preserved);
    if (preservedIds.has(record.id)) { throw bootstrapInputError('Preserved Marketplace entries contain duplicate identities.'); }
    preservedIds.add(record.id);
  }
}

function collectBootstrapRuntimeDependencies(
  pins: MarketplaceBootstrapAdapterPin[],
  sealedArtifacts: MarketplaceBootstrapRequest['sealedArtifacts'],
  platformRuntimeArtifacts: MarketplaceBootstrapRequest['platformRuntimeArtifacts'],
): MarketplaceBootstrapRuntimeDependency[] {
  const identities = new Map<string, MarketplaceBootstrapRuntimeDependency>();
  const edges = new Map<string, MarketplaceBootstrapRuntimeDependency>();
  const sealed = new Map(sealedArtifacts.map(item => [item.package, item]));
  const platformRuntime = new Map(platformRuntimeArtifacts.map(item => [item.package, item]));
  const usedPlatformRuntime = new Set<string>();
  for (const pin of pins) {
    for (const dependency of pin.runtimeDependencies ?? []) {
      const current = identities.get(dependency.package);
      if (current && (current.version !== dependency.version || current.sha256 !== dependency.sha256 ||
        current.integrity !== dependency.integrity || current.owner !== dependency.owner ||
        normalizeBootstrapSourceUrl(current.source?.url ?? '') !== normalizeBootstrapSourceUrl(dependency.source?.url ?? ''))) {
        throw bootstrapInputError(`Runtime dependency ${dependency.package} has conflicting exact identities.`);
      }
      identities.set(dependency.package, dependency);
      const edge = `${dependency.from}\0${dependency.package}\0${dependency.range}\0${dependency.dependencyType}`;
      if (edges.has(edge)) { continue; }
      edges.set(edge, dependency);
      if (dependency.owner === 'platform') {
        const artifact = sealed.get(dependency.package) ?? platformRuntime.get(dependency.package);
        if (!artifact || artifact.version !== dependency.version || artifact.sha256 !== dependency.sha256 ||
          ('integrity' in artifact && artifact.integrity !== dependency.integrity)) {
          throw bootstrapInputError(`Platform runtime dependency ${dependency.package}@${dependency.version} is not in the sealed candidate.`);
        }
        if (platformRuntime.has(dependency.package)) { usedPlatformRuntime.add(dependency.package); }
      }
    }
  }
  for (const packageName of platformRuntime.keys()) {
    if (!usedPlatformRuntime.has(packageName)) { throw bootstrapInputError(`Platform runtime artifact ${packageName} is not referenced by a selected Marketplace edge.`); }
  }
  return [...edges.values()];
}

interface BootstrapCandidate {
  id: string;
  kind: 'plugin' | 'adapter';
  package: string;
  version: string;
  sha256: string;
  integrity: string;
  sourceKind: MarketplaceSourceKind;
  sourceUrl: string;
  runtimeDependencies?: MarketplaceBootstrapRuntimeDependency[];
  enabled: boolean;
  managedBy?: 'release-default';
  sourceChannel?: 'ordered' | 'catalog';
  sourceKeyFingerprint?: string;
  signatureStatus?: 'verified' | 'unsigned';
  expectedEntry?: MarketplaceEntry | MarketplaceAdapterEntry;
}

interface BootstrapPreservedRecord {
  id: string;
  kind: 'plugin' | 'adapter';
  entry: MarketplaceEntry | MarketplaceAdapterEntry;
  candidate?: BootstrapCandidate;
}

function isExactPreservedEntry(pin: BootstrapCandidate): boolean {
  const entry = pin.expectedEntry;
  const archiveSha256 = entry && 'artifactSha256' in entry ? entry.artifactSha256 : undefined;
  return entry?.source === 'marketplace' && 'package' in entry && entry.package === pin.package &&
    entry.version === pin.version && entry.integrity === pin.integrity && archiveSha256 === pin.sha256 &&
    entry.marketplaceSource === pin.sourceKind &&
    normalizeBootstrapSourceUrl(entry.marketplaceSourceUrl ?? '') === normalizeBootstrapSourceUrl(pin.sourceUrl);
}

function buildPreservedResolvedPackage(pin: BootstrapCandidate, sourceKind: MarketplaceSourceKind): Awaited<ReturnType<PackageSource['resolve']>> {
  const entry = pin.expectedEntry;
  return {
    id: pin.package,
    ...(entry && sourceKind === 'registry' && 'marketplaceSignatureSubject' in entry && entry.marketplaceSignatureSubject
      ? { signatureSubject: entry.marketplaceSignatureSubject }
      : {}),
    ...(sourceKind === 'registry' ? { canonicalIdentity: pin.id } : {}),
    version: pin.version,
    integrity: pin.integrity,
    source: 'marketplace',
    primaryKind: pin.kind,
    ...(entry && 'signature' in entry && entry.signature ? { signature: entry.signature } : {}),
    ...(entry && 'marketplaceSignatureSubject' in entry && entry.marketplaceSignatureSubject ? { signatureSubject: entry.marketplaceSignatureSubject } : {}),
  };
}

function preservedPinMatches(pin: MarketplaceBootstrapAdapterPin, record: BootstrapPreservedRecord): boolean {
  const entry = record.entry;
  return record.kind === 'adapter' && entry.source === 'marketplace' && 'package' in entry &&
    entry.package === pin.package && entry.version === pin.version && entry.integrity === pin.integrity &&
    'artifactSha256' in entry && entry.artifactSha256 === pin.sha256 && entry.marketplaceSource === pin.source.kind &&
    normalizeBootstrapSourceUrl(entry.marketplaceSourceUrl ?? '') === normalizeBootstrapSourceUrl(pin.source.url);
}

function preservedEntryToRecord(preserved: MarketplaceBootstrapPreservedEntry): BootstrapPreservedRecord {
  const rawEntry = preserved?.entry;
  if (!preserved || !['plugin', 'adapter'].includes(preserved.kind) || typeof preserved.id !== 'string' || !preserved.id || !rawEntry || typeof rawEntry !== 'object') {
    throw bootstrapInputError(`Preserved Marketplace entry ${preserved?.id ?? '(unknown)'} is malformed.`);
  }
  const entry = (
    rawEntry.source === 'local'
    && 'integrity' in rawEntry
    && rawEntry.integrity === ''
  )
    ? Object.fromEntries(Object.entries(rawEntry).filter(([key]) => key !== 'integrity')) as typeof rawEntry
    : rawEntry;
  const snapshot = {
    schema: 'kb.marketplace/3',
    plugins: preserved.kind === 'plugin' ? { [preserved.id]: entry } : {},
    adapters: preserved.kind === 'adapter' ? { [preserved.id]: entry } : {},
  };
  const validation = validateMarketplaceLock(snapshot, 'platform');
  if (!validation.valid) { throw bootstrapInputError(`Preserved Marketplace entry ${preserved.id} is invalid: ${validation.reason}`); }
  if (entry.source === 'local') {
    if (
      'artifactSha256' in entry
      && entry.artifactSha256 !== undefined
      && (typeof entry.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.artifactSha256))
    ) {
      throw bootstrapInputError(`Local Marketplace entry ${preserved.id} has an invalid archive digest.`);
    }
    return { id: preserved.id, kind: preserved.kind, entry };
  }
  if (entry.source !== 'marketplace') {
    throw bootstrapInputError(`Preserved Marketplace entry ${preserved.id} must be a Marketplace or local row.`);
  }
  const packageName = 'package' in entry && typeof entry.package === 'string' ? entry.package : undefined;
  const artifactSha256 = 'artifactSha256' in entry && typeof entry.artifactSha256 === 'string' ? entry.artifactSha256 : undefined;
  if (!packageName || !semver.valid(entry.version) || !isValidMarketplaceIntegrity(entry.integrity) ||
    !artifactSha256 ||
    typeof entry.enabled !== 'boolean' || !['npm', 'registry'].includes(entry.marketplaceSource) ||
    typeof entry.marketplaceSourceUrl !== 'string' || !normalizeBootstrapSourceUrl(entry.marketplaceSourceUrl) ||
    !['verified', 'unsigned'].includes(entry.signatureStatus)) {
    throw bootstrapInputError(`Preserved Marketplace entry ${preserved.id} is incomplete.`);
  }
  if (preserved.kind === 'plugin' && (!('primaryKind' in entry) || entry.primaryKind !== 'plugin')) {
    throw bootstrapInputError(`Preserved plugin ${preserved.id} has no verified plugin kind in its Marketplace lock entry.`);
  }
  if (preserved.kind === 'adapter' && 'primaryKind' in entry && entry.primaryKind !== 'adapter') {
    throw bootstrapInputError(`Preserved adapter ${preserved.id} has a different recorded primary kind.`);
  }
  if (entry.marketplaceSource === 'registry' &&
    (entry.marketplaceSourceChannel === undefined || entry.marketplaceSourceKeyFingerprint === undefined || entry.signatureStatus !== 'verified')) {
    throw bootstrapInputError(
      `Preserved Registry entry ${preserved.id} is missing trusted source provenance.`,
      {
        reason: 'REGISTRY_PROVENANCE_UNSUPPORTED',
        packageId: preserved.id,
        version: entry.version,
        expectedSource: { kind: entry.marketplaceSource, url: entry.marketplaceSourceUrl },
      },
    );
  }
  if (entry.marketplaceSource === 'npm' && entry.signatureStatus !== 'unsigned') {
    throw bootstrapInputError(`Preserved npm entry ${preserved.id} has an unexpected signature status.`);
  }
  return {
    id: preserved.id,
    kind: preserved.kind,
    entry,
    candidate: {
      id: preserved.id,
      kind: preserved.kind,
      package: packageName,
      version: entry.version,
      sha256: artifactSha256,
      integrity: entry.integrity,
      sourceKind: entry.marketplaceSource,
      sourceUrl: entry.marketplaceSourceUrl,
      enabled: entry.enabled,
      managedBy: preserved.kind === 'adapter' && 'managedBy' in entry && entry.managedBy === 'release-default' ? 'release-default' : undefined,
      sourceChannel: entry.marketplaceSourceChannel,
      sourceKeyFingerprint: entry.marketplaceSourceKeyFingerprint,
      signatureStatus: entry.signatureStatus,
      expectedEntry: entry,
    },
  };
}

function isValidMarketplaceIntegrity(value: unknown): value is string {
  if (typeof value !== 'string') { return false; }
  const match = /^sha(256|512)-([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match?.[1] || !match[2]) { return false; }
  const algorithm = match[1];
  const encoded = match[2];
  const decoded = Buffer.from(encoded, 'base64');
  return decoded.toString('base64') === encoded && decoded.length === (algorithm === '256' ? 32 : 64);
}

const SHA256_FINGERPRINT_RE = /^sha256-([a-f0-9]{64})$/;
const ED25519_SPKI_DER_BYTES = 44;
const ED25519_SPKI_PEM_BYTES = 113;

/**
 * Strictly validate and canonicalize a single Ed25519 SPKI public key PEM block.
 * Rejects non-strings, empty strings, blank lines, stray whitespace/CR,
 * non-canonical Base64, DER lengths other than 44 bytes, multi-block PEMs,
 * private keys, certificates, and non-Ed25519 keys before returning canonical
 * 113-byte LF+newline SPKI PEM.
 */
export function canonicalizeEd25519PublicKeyPem(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Ed25519 public key PEM must be a string.');
  }
  if (value.length === 0) {
    throw new Error('Ed25519 public key PEM is empty.');
  }
  if (/\r(?!\n)/.test(value)) {
    throw new Error('Malformed Ed25519 public key PEM line endings.');
  }
  const normalized = value.replace(/\r\n/g, '\n');
  const withoutSingleTrailingLf = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (!withoutSingleTrailingLf) {
    throw new Error('Ed25519 public key PEM is empty.');
  }
  if (/PRIVATE KEY/.test(withoutSingleTrailingLf)) {
    throw new Error('Private keys are not accepted where an Ed25519 public key is required.');
  }
  if (/CERTIFICATE/.test(withoutSingleTrailingLf)) {
    throw new Error('Certificates are not accepted where an Ed25519 public key is required.');
  }
  const lines = withoutSingleTrailingLf.split('\n');
  if (lines.length < 3 || lines[0] !== '-----BEGIN PUBLIC KEY-----' || lines[lines.length - 1] !== '-----END PUBLIC KEY-----') {
    throw new Error('Ed25519 public key must contain exactly one SPKI PUBLIC KEY PEM block.');
  }
  const bodyLines = lines.slice(1, -1);
  if (bodyLines.some(line => line.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(line))) {
    throw new Error('Malformed SPKI public key PEM body.');
  }
  const b64 = bodyLines.join('');
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error('Invalid Base64 encoding in Ed25519 SPKI public key PEM.');
  }
  const der = Buffer.from(b64, 'base64');
  if (der.toString('base64') !== b64 || der.length !== ED25519_SPKI_DER_BYTES) {
    throw new Error('Invalid Ed25519 SPKI DER payload.');
  }
  let keyObject: crypto.KeyObject;
  try {
    keyObject = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch (error) {
    throw new Error(`Invalid Ed25519 SPKI public key PEM: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (keyObject.type !== 'public' || keyObject.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Expected an Ed25519 public key, got ${keyObject.asymmetricKeyType ?? keyObject.type}.`);
  }
  const canonical = keyObject.export({ type: 'spki', format: 'pem' }).toString();
  if (Buffer.byteLength(canonical, 'utf8') !== ED25519_SPKI_PEM_BYTES || !canonical.endsWith('\n') || canonical.includes('\r')) {
    throw new Error('Failed to export canonical Ed25519 SPKI public key PEM.');
  }
  return canonical;
}

function sha256Fingerprint(value: string): string {
  return `sha256-${crypto.createHash('sha256').update(value).digest('hex')}`;
}

export function keyFingerprint(value?: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const canonical = canonicalizeEd25519PublicKeyPem(value);
  return sha256Fingerprint(canonical);
}

/**
 * Verify that a configured Ed25519 SPKI public key matches a lock fingerprint.
 * Strictly validates the Ed25519 public key first with no fallback to raw hashing.
 * Accepts the canonical LF+\n SPKI PEM hash and, for read-only legacy lock
 * compatibility, the 4 historical line-ending variants of that exact canonical key.
 */
export function keyFingerprintMatches(
  pemValue: string | undefined,
  expectedLockFingerprint: string | undefined,
): boolean {
  if (typeof pemValue !== 'string' || typeof expectedLockFingerprint !== 'string') {
    return false;
  }
  const expectedMatch = SHA256_FINGERPRINT_RE.exec(expectedLockFingerprint);
  if (!expectedMatch?.[1]) {
    return false;
  }
  let canonical: string;
  try {
    canonical = canonicalizeEd25519PublicKeyPem(pemValue);
  } catch {
    return false;
  }
  const expectedDigest = Buffer.from(expectedMatch[1], 'hex');
  const lfNoTrailing = canonical.slice(0, -1);
  const crlf = canonical.replace(/\n/g, '\r\n');
  const crlfNoTrailing = lfNoTrailing.replace(/\n/g, '\r\n');
  const candidates = [canonical, lfNoTrailing, crlf, crlfNoTrailing];
  return candidates.some(encoding => {
    const candidateDigest = crypto.createHash('sha256').update(encoding).digest();
    return candidateDigest.length === expectedDigest.length
      && crypto.timingSafeEqual(candidateDigest, expectedDigest);
  });
}

const MUTATION_LOCK_SCHEMA = 'kb.marketplace.mutation-lock/v1';

async function resolveMarketplaceMutationLockPath(scopeRoot: string, scope: MarketplaceScope): Promise<string> {
  if (scope === 'project') { return path.resolve(scopeRoot, '.kb', 'marketplace.project.lock.guard'); }
  let candidate = path.resolve(scopeRoot);
  while (true) {
    try {
      await fs.access(path.join(candidate, 'versions'));
      const currentExists = await fs.access(path.join(candidate, 'current')).then(() => true, () => false);
      const ownedInitialInstall = await fs.access(path.join(candidate, 'ownership.json')).then(() => true, () => false);
      if (!currentExists && !ownedInitialInstall) { throw Object.assign(new Error('not an install root'), { code: 'ENOENT' }); }
      return path.resolve(candidate, 'state', 'marketplace.lock.guard');
    } catch (error) {
      if (!isMissingPath(error)) { throw error; }
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) { break; }
    candidate = parent;
  }
  return path.resolve(scopeRoot, '.kb', 'v2', 'marketplace.lock.guard');
}

async function withMarketplaceMutationFileLock<T>(
  lockPath: string,
  externalToken: string | undefined,
  action: () => Promise<T>,
  options?: { allowStaleReclaim?: boolean },
): Promise<T> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  if (externalToken) {
    const owner = await readMarketplaceMutationOwner(lockPath);
    if (owner?.schema !== MUTATION_LOCK_SCHEMA || owner.token !== externalToken || !Number.isInteger(owner.pid) || !owner.pid || !isProcessAlive(owner.pid)) {
      throw bootstrapInputError('Marketplace update mutation lease is missing or owned by another operation.');
    }
    return action();
  }

  const token = crypto.randomUUID();
  const deadline = Date.now() + 30_000;
  let acquired = false;
  while (!acquired) {
    try {
      await publishAtomicLeaseFile(lockPath, JSON.stringify({ schema: MUTATION_LOCK_SCHEMA, token, pid: process.pid }));
      acquired = true;
    } catch (error) {
      if (!isAlreadyExists(error)) { throw error; }
      if (options?.allowStaleReclaim) {
        const reclaimed = await tryReclaimStaleMutationLock(lockPath);
        if (reclaimed) { continue; }
      }
      if (Date.now() >= deadline) { throw marketplaceMutationBusyError(await readMarketplaceMutationOwner(lockPath), lockPath); }
      await new Promise(resolve => { setTimeout(resolve, 50); });
    }
  }
  try { return await action(); }
  finally {
    const owner = await readMarketplaceMutationOwner(lockPath);
    if (owner?.token === token && owner.pid === process.pid) { await fs.unlink(lockPath).catch(() => undefined); }
  }
}

const STALE_UNINITIALIZED_LEASE_MS = 10_000;

async function publishAtomicLeaseFile(targetPath: string, payload: string): Promise<void> {
  // Write & fsync a unique temp file before hardlinking it into place so targetPath is never empty or partial.
  const initPath = `${targetPath}.init.${crypto.randomUUID()}`;
  const handle = await fs.open(initPath, 'wx', 0o600);
  try {
    await handle.writeFile(payload);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.link(initPath, targetPath);
  } finally {
    await fs.unlink(initPath).catch(() => undefined);
  }
}

async function isUnreadableLeaseStale(leasePath: string): Promise<boolean> {
  const st = await fs.stat(leasePath).catch(() => undefined);
  if (!st) { return false; }
  return (Date.now() - st.mtimeMs) >= STALE_UNINITIALIZED_LEASE_MS;
}

async function readLeaseOwnerOrCorrupt(leasePath: string): Promise<
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | { kind: 'corrupt' }
  | { kind: 'valid'; owner: { schema?: unknown; token?: unknown; pid?: number } }
> {
  let raw: string;
  try {
    raw = await fs.readFile(leasePath, 'utf8');
  } catch (error) {
    if (isMissingPath(error)) { return { kind: 'missing' }; }
    // Fail closed on EACCES/EIO/etc.: an unreadable guard could belong to a live process.
    return { kind: 'unreadable' };
  }
  try {
    const parsed = JSON.parse(raw) as { schema?: unknown; token?: unknown; pid?: number };
    if (
      parsed?.schema !== MUTATION_LOCK_SCHEMA
      || typeof parsed.token !== 'string'
      || !Number.isInteger(parsed.pid)
      || !parsed.pid
    ) {
      return { kind: 'corrupt' };
    }
    return { kind: 'valid', owner: parsed };
  } catch {
    return { kind: 'corrupt' };
  }
}

async function tryReclaimStaleMutationLock(lockPath: string): Promise<boolean> {
  const state = await readLeaseOwnerOrCorrupt(lockPath);
  if (state.kind === 'missing') { return true; }
  if (state.kind === 'unreadable') { return false; }
  if (state.kind === 'corrupt') {
    if (!(await isUnreadableLeaseStale(lockPath))) { return false; }
  } else if (isProcessAlive(state.owner.pid!)) {
    return false;
  }

  // Derive a unique reclaim namespace for THIS specific dead lock instance so a future live lock
  // (which gets a fresh UUIDv4 token) can never collide with or be unlinked by an older reclaimer.
  let deadKey: string;
  if (state.kind === 'valid') {
    deadKey = crypto.createHash('sha256').update(`${state.owner.token}:${state.owner.pid}`).digest('hex').slice(0, 16);
  } else {
    const st = await fs.stat(lockPath).catch(() => undefined);
    if (!st) { return true; }
    deadKey = crypto.createHash('sha256').update(`corrupt:${st.ino}:${Math.floor(st.mtimeMs)}`).digest('hex').slice(0, 16);
  }

  // Never unlink another contender's reclaim lease. Instead, advance to the next generation ONLY when
  // the current generation's owner process is confirmed dead (or stale corrupt). At most one live
  // process can hold the highest generation at any instant.
  const MAX_RECLAIM_GENERATIONS = 8;
  let claimedReclaimPath: string | undefined;
  const reclaimToken = crypto.randomUUID();
  for (let gen = 0; gen < MAX_RECLAIM_GENERATIONS; gen++) {
    const candidatePath = `${lockPath}.reclaim.${deadKey}.g${gen}`;
    try {
      await publishAtomicLeaseFile(
        candidatePath,
        JSON.stringify({ schema: MUTATION_LOCK_SCHEMA, token: reclaimToken, pid: process.pid }),
      );
      claimedReclaimPath = candidatePath;
      break;
    } catch (error) {
      if (!isAlreadyExists(error)) { return false; }
      const existing = await readLeaseOwnerOrCorrupt(candidatePath);
      if (existing.kind === 'missing') {
        // Released between link attempt and read; retry outer loop.
        return false;
      }
      if (existing.kind === 'unreadable') {
        return false;
      }
      if (existing.kind === 'valid' && isProcessAlive(existing.owner.pid!)) {
        // A live reclaimer owns this generation — never interfere.
        return false;
      }
      if (existing.kind === 'corrupt' && !(await isUnreadableLeaseStale(candidatePath))) {
        return false;
      }
      // This generation belongs to a dead process (or stale corrupt entry); advance to next generation.
    }
  }
  if (!claimedReclaimPath) { return false; }

  try {
    // Re-check primary lock ownership while holding exclusive live reclaim generation.
    const confirmed = await readLeaseOwnerOrCorrupt(lockPath);
    if (confirmed.kind === 'missing') { return true; }
    if (confirmed.kind === 'unreadable') { return false; }
    if (confirmed.kind === 'corrupt') {
      if (await isUnreadableLeaseStale(lockPath)) {
        await fs.unlink(lockPath).catch(() => undefined);
        return true;
      }
      return false;
    }
    if (
      state.kind === 'valid'
      && confirmed.owner.token === state.owner.token
      && confirmed.owner.pid === state.owner.pid
      && !isProcessAlive(confirmed.owner.pid!)
    ) {
      await fs.unlink(lockPath).catch(() => undefined);
      return true;
    }
    return false;
  } finally {
    // Clean up only the generation file we created (verifying our own token).
    const rec = await readLeaseOwnerOrCorrupt(claimedReclaimPath);
    if (rec.kind === 'valid' && rec.owner.token === reclaimToken && rec.owner.pid === process.pid) {
      await fs.unlink(claimedReclaimPath).catch(() => undefined);
    }
    // Best-effort sweep of prior dead generations for this deadKey ONLY after positively establishing
    // that the original primary guard is missing or replaced by a different (token, pid).
    // Never sweep on unreadable or corrupt observations.
    const current = await readLeaseOwnerOrCorrupt(lockPath);
    const definitelyGoneOrReplaced = current.kind === 'missing'
      || (
        state.kind === 'valid'
        && current.kind === 'valid'
        && (current.owner.token !== state.owner.token || current.owner.pid !== state.owner.pid)
      );
    if (definitelyGoneOrReplaced) {
      const dir = path.dirname(lockPath);
      const prefix = `${path.basename(lockPath)}.reclaim.${deadKey}.g`;
      const entries = await fs.readdir(dir).catch(() => [] as string[]);
      for (const name of entries) {
        if (!name.startsWith(prefix)) { continue; }
        const full = path.join(dir, name);
        const owner = await readLeaseOwnerOrCorrupt(full);
        if (owner.kind === 'valid' && !isProcessAlive(owner.owner.pid!)) {
          await fs.unlink(full).catch(() => undefined);
        } else if (owner.kind === 'corrupt' && (await isUnreadableLeaseStale(full))) {
          await fs.unlink(full).catch(() => undefined);
        }
      }
    }
  }
}

function marketplaceMutationBusyError(owner: { schema?: unknown; token?: unknown; pid?: number } | undefined, lockPath: string): ErrorEnvelopeError {
  const stale = owner?.schema === MUTATION_LOCK_SCHEMA && Number.isInteger(owner.pid) && !!owner.pid && !isProcessAlive(owner.pid);
  const recoveryPath = path.basename(path.dirname(lockPath)) === 'state'
    ? '<install-root>/state/marketplace.lock.guard'
    : '<install-root>/.kb/v2/marketplace.lock.guard';
  return new ErrorEnvelopeError(createUntrustedErrorEnvelope('KB_MARKETPLACE_MUTATION_BUSY', {
    message: stale
      ? 'A stale Marketplace package mutation lease is blocking this operation.'
      : 'Another Marketplace package mutation is still in progress.',
    hint: `Wait for any active kb-create update or kb marketplace install, uninstall, link, or update process to finish. If none are running and the lease is stale, remove ${recoveryPath}, then retry.`,
  }));
}

async function readMarketplaceMutationOwner(lockPath: string): Promise<{ schema?: unknown; token?: unknown; pid?: number } | undefined> {
  try { return JSON.parse(await fs.readFile(lockPath, 'utf8')) as { schema?: unknown; token?: unknown; pid?: number }; }
  catch (error) { if (isMissingPath(error)) { return undefined; } throw error; }
}

function isAlreadyExists(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST';
}

function isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
}

function isMissingPath(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class AdapterScopeError extends Error {
  readonly code = 'MARKETPLACE_ADAPTER_PROJECT_SCOPE';
  constructor(message: string) {
    super(message);
    this.name = 'AdapterScopeError';
  }
}

type MarketplaceInstallFailureDetails = DetailsFor<'KB_MARKETPLACE_INSTALL_FAILED'>;
type PackageManagerFailureDetails = Pick<
  MarketplaceInstallFailureDetails,
  'packageManagerDiagnostic' | 'packageManagerStage' | 'packageManagerErrno' | 'packageManagerSyscall' | 'packageManagerPathCategory'
>;

export class MarketplaceInstallRollbackError extends Error {
  readonly code = 'KB_MARKETPLACE_INSTALL_FAILED';
  readonly hint: string;
  readonly details: MarketplaceInstallFailureDetails;

  constructor(readonly packageId: string, readonly scope: MarketplaceScope, readonly source: string, scopeRoot: string, cause: unknown, rollbackCause: unknown) {
    super(`Marketplace could not restore the platform after installing ${packageId}.`, {
      cause: new AggregateError([cause, rollbackCause], 'Marketplace install rollback failed'),
    });
    this.name = 'MarketplaceInstallRollbackError';
    this.hint = `Run "pnpm install --offline" in the platform installation root to restore the package graph, then retry "kb marketplace install ${packageId} --scope ${scope}".`;
    this.details = {
      package: packageId,
      scope,
      source,
      ...packageManagerFailureEnvelopeDetails(cause),
    };
  }
}

export class MarketplaceBootstrapInstallError extends Error {
  readonly code = 'KB_MARKETPLACE_INSTALL_FAILED';
  readonly hint = 'Inspect the correlated Marketplace log, correct the package-manager cause, then retry installation.';
  readonly details: MarketplaceInstallFailureDetails;

  constructor(cause: unknown, restoreFailed = false) {
    super('Marketplace package-manager operation failed.', { cause: safePackageManagerCause(cause, restoreFailed) });
    this.name = 'MarketplaceBootstrapInstallError';
    this.details = {
      package: 'release-pinned adapters', scope: 'platform', source: 'configured Marketplace sources',
      ...packageManagerFailureEnvelopeDetails(cause),
    };
  }
}

function safePackageManagerCause(error: unknown, restoreFailed: boolean): string | undefined {
  const failure = findPackageManagerFailure(error);
  if (!failure) { return undefined; }
  const primary = failure.primaryFailureCode ?? failure.code;
  const recovery = restoreFailed ? 'PACKAGE_MANAGER_STATE_RESTORE_FAILED' : failure.recoveryFailureCode;
  if (typeof primary !== 'string' || !['NOT_FOUND', 'INSTALL_FAILED', 'RELEASE_TOO_FRESH', 'INTEGRITY_MISMATCH'].includes(primary)) { return undefined; }
  if (typeof recovery === 'string' && ['PNPM_OFFLINE_RECONCILE_FAILED', 'PACKAGE_MANAGER_STATE_RESTORE_FAILED'].includes(recovery)) {
    return `Marketplace install failed (${primary}); package-manager recovery failed (${recovery}).`;
  }
  return `Package manager operation failed (${primary}).`;
}

const SAFE_BOOTSTRAP_PACKAGE_MANAGER_STAGES = new Set([
  'pnpm-add', 'post-add-manifest', 'post-add-lockfile', 'post-add-integrity-check', 'post-add-content-hash',
]);
const SAFE_BOOTSTRAP_PACKAGE_MANAGER_ERRNOS = new Set([
  'EACCES', 'EIO', 'EISDIR', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
]);
const SAFE_BOOTSTRAP_PACKAGE_MANAGER_SYSCALLS = new Set([
  'access', 'chmod', 'chown', 'close', 'copyfile', 'fchmod', 'fchown', 'fdatasync', 'fstat', 'fsync',
  'ftruncate', 'futimes', 'lchown', 'link', 'lstat', 'mkdir', 'mkdtemp', 'open', 'opendir', 'read',
  'readdir', 'readlink', 'realpath', 'rename', 'rmdir', 'scandir', 'spawn', 'stat', 'symlink', 'truncate', 'unlink',
  'utimes', 'write',
]);
const SAFE_BOOTSTRAP_PACKAGE_MANAGER_PATH_CATEGORIES = new Set([
  'package-manager-executable', 'cache', 'store', 'project', 'native-addon', 'workspace', 'unknown',
]);
const SAFE_BOOTSTRAP_PACKAGE_MANAGER_DIAGNOSTICS = new Set([
  'ERR_PNPM_ADDING_TO_ROOT', 'ERR_PNPM_FETCH_404', 'ERR_PNPM_LOCKFILE_CONFIG_MISMATCH', 'ERR_PNPM_META_FETCH_FAIL',
  'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION', 'ERR_PNPM_NO_MATURE_MATCHING_VERSION', 'ERR_PNPM_NO_OFFLINE_META',
  'ERR_PNPM_TARBALL_INTEGRITY', 'ERR_PNPM_TARBALL_INTEGRITY_FAILED',
  'PNPM_OBSERVED_ECONNRESET', 'PNPM_OBSERVED_ECONNREFUSED', 'PNPM_OBSERVED_EHOSTUNREACH',
  'PNPM_OBSERVED_ENETUNREACH', 'PNPM_OBSERVED_ENOTFOUND', 'PNPM_OBSERVED_EAI_AGAIN',
  'PNPM_OBSERVED_ERRNO_EACCES', 'PNPM_OBSERVED_ERRNO_EIO', 'PNPM_OBSERVED_ERRNO_EISDIR',
  'PNPM_OBSERVED_ERRNO_EMFILE', 'PNPM_OBSERVED_ERRNO_ENFILE', 'PNPM_OBSERVED_ERRNO_ENOENT',
  'PNPM_OBSERVED_ERRNO_ENOSPC', 'PNPM_OBSERVED_ERRNO_ENOTDIR', 'PNPM_OBSERVED_ERRNO_EPERM',
  'PNPM_OBSERVED_ERRNO_EROFS', 'PNPM_OPERATION_TIMEOUT', 'PNPM_OBSERVED_TLS_CERTIFICATE_ERROR',
  'PNPM_ENOENT_STDERR_NDJSON_ERROR', 'PNPM_ENOENT_STDOUT_NDJSON_ERROR',
  'PNPM_ENOENT_STDERR_NDJSON_STACK', 'PNPM_ENOENT_STDOUT_NDJSON_STACK',
  'PNPM_ENOENT_STDERR_PLAINTEXT', 'PNPM_ENOENT_STDOUT_PLAINTEXT',
  'PNPM_ENOENT_STDERR_CWD',
  ...['STDERR', 'STDOUT'].flatMap(stream => ['ERROR_PREFIX', 'CODE_PREFIX', 'STACK_LINE', 'EMBEDDED'].flatMap(prefix => ['SHORT', 'MEDIUM', 'LONG'].map(length => `PNPM_ENOENT_${stream}_PLAIN_${prefix}_${length}`))),
  ...['STDERR', 'STDOUT'].flatMap(stream => ['OPEN', 'STAT', 'LSTAT', 'SCANDIR', 'ACCESS', 'SPAWN', 'READLINK', 'REALPATH', 'MKDIR', 'RENAME'].map(shape => `PNPM_ENOENT_${stream}_PLAIN_${shape}`)),
  'PNPM_OBSERVED_HTTP_401', 'PNPM_OBSERVED_HTTP_403', 'PNPM_OBSERVED_HTTP_408', 'PNPM_OBSERVED_HTTP_429',
  'PNPM_OBSERVED_HTTP_500', 'PNPM_OBSERVED_HTTP_502', 'PNPM_OBSERVED_HTTP_503', 'PNPM_OBSERVED_HTTP_504',
]);

function packageManagerFailureEnvelopeDetails(error: unknown): PackageManagerFailureDetails {
  const failure = findPackageManagerFailure(error);
  if (!failure) { return {}; }
  const details: PackageManagerFailureDetails = {};
  const stage = failure.packageManagerStage;
  const errno = failure.packageManagerErrno;
  const syscall = failure.packageManagerSyscall;
  const pathCategory = failure.packageManagerPathCategory;
  const packageDetails = failure.details !== null && typeof failure.details === 'object'
    ? failure.details as Record<string, unknown>
    : undefined;
  const diagnostic = packageDetails?.packageManagerDiagnostic;
  if (typeof stage === 'string' && SAFE_BOOTSTRAP_PACKAGE_MANAGER_STAGES.has(stage)) {
    details.packageManagerStage = stage;
  }
  if (typeof errno === 'string' && SAFE_BOOTSTRAP_PACKAGE_MANAGER_ERRNOS.has(errno)) {
    details.packageManagerErrno = errno;
    details.packageManagerDiagnostic = `PNPM_OBSERVED_ERRNO_${errno}`;
  }
  if (typeof diagnostic === 'string' && diagnostic.length <= 1024) {
    const signals = diagnostic.split('\n');
    if (signals.length <= 9 && signals.every(signal => SAFE_BOOTSTRAP_PACKAGE_MANAGER_DIAGNOSTICS.has(signal))) {
      details.packageManagerDiagnostic = diagnostic;
    }
  }
  if (typeof syscall === 'string' && SAFE_BOOTSTRAP_PACKAGE_MANAGER_SYSCALLS.has(syscall)) {
    details.packageManagerSyscall = syscall;
  }
  if (typeof pathCategory === 'string' && SAFE_BOOTSTRAP_PACKAGE_MANAGER_PATH_CATEGORIES.has(pathCategory)) {
    details.packageManagerPathCategory = pathCategory;
  }
  return details;
}

function findPackageManagerFailure(error: unknown): Record<string, unknown> | undefined {
  const visited = new Set<unknown>();
  const visit = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== 'object' || visited.has(value)) { return undefined; }
    visited.add(value);
    const record = value as Record<string, unknown>;
    if (typeof record.packageManagerStage === 'string') { return record; }
    if (value instanceof AggregateError) {
      for (const nested of value.errors) {
        const found = visit(nested);
        if (found) { return found; }
      }
    }
    if ('cause' in record) { return visit(record.cause); }
    return undefined;
  };
  return visit(error);
}

/**
 * Thrown when a package was resolved/installed but is not a recognizable KB Labs
 * entity (no plugin/adapter/workflow manifest). Maps to HTTP 422. Prevents
 * recording bogus lock entries for unrelated npm packages (B-021).
 */
export class InvalidEntityError extends Error {
  readonly code = 'MARKETPLACE_NOT_AN_ENTITY';
  constructor(message: string) {
    super(message);
    this.name = 'InvalidEntityError';
  }
}

/** Package metadata must classify an entity before marketplace install mutates a scope. */
export class PackageClassificationError extends Error {
  readonly code = 'MARKETPLACE_PACKAGE_KIND_UNKNOWN';
  readonly hint: string;
  constructor(packageId: string, version: string) {
    super(`Package "${packageId}@${version}" has no declared KB Labs entity kind. Registry metadata must declare kb.manifest (plugin) or kb.adapter (adapter). Nothing was installed.`);
    this.name = 'PackageClassificationError';
    this.hint = `Publish ${packageId}@${version} with kb.manifest or kb.adapter metadata, then run "kb marketplace install ${packageId}@${version}".`;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface MarketplaceStateFile {
  path: string;
  contents?: Buffer;
  mode?: number;
}

async function snapshotMarketplaceState(root: string, scope: MarketplaceScope, resolvedLockPath?: string, additionalPaths: string[] = []): Promise<MarketplaceStateFile[]> {
  const lockPath = resolvedLockPath ?? await resolveMarketplaceLockPath(root, scope);
  const manifestCachePath = lockPath.replace(/\.lock$/, '.manifests.json');
  return Promise.all([...new Set([lockPath, manifestCachePath, ...additionalPaths])].map(async filePath => {
    try {
      const [contents, stat] = await Promise.all([fs.readFile(filePath), fs.stat(filePath)]);
      return { path: filePath, contents, mode: stat.mode & 0o777 };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return { path: filePath };
      }
      throw error;
    }
  }));
}

async function restoreMarketplaceState(snapshot: MarketplaceStateFile[]): Promise<void> {
  for (const file of snapshot) {
    if (file.contents === undefined) {
      await fs.rm(file.path, { force: true });
      continue;
    }
    await fs.mkdir(path.dirname(file.path), { recursive: true });
    await fs.writeFile(file.path, file.contents, { mode: file.mode });
    if (file.mode !== undefined) {await fs.chmod(file.path, file.mode);}
  }
}

function relativeToRoot(root: string, absPath: string): string {
  const rel = path.relative(root, absPath);
  return rel.startsWith('.') ? rel : `./${rel}`;
}

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function computeIntegrity(packageRoot: string): Promise<string> {
  try {
    return await computePackageIntegrity(packageRoot);
  } catch {
    return '';
  }
}

/**
 * Merge per-scope entries with project-wins precedence.
 *
 * For a given package id present in both platform and project, the project
 * entry is kept and a diagnostic is emitted so the caller can surface the
 * override.
 */
export function mergeScopedEntries(
  perScope: Array<{ scope: MarketplaceScope; entries: MarketplaceEntryWithId[] }>,
): { entries: ScopedMarketplaceEntry[]; diagnostics: MarketplaceDiagnostic[] } {
  const out = new Map<string, ScopedMarketplaceEntry>();
  const diagnostics: MarketplaceDiagnostic[] = [];

  // Process project first so project entries land first and platform
  // duplicates are skipped with a diagnostic.
  const ordered = [...perScope].sort((a, b) => {
    if (a.scope === b.scope) { return 0; }
    return a.scope === 'project' ? -1 : 1;
  });

  for (const { scope, entries } of ordered) {
    for (const e of entries) {
      const existing = out.get(e.id);
      if (existing) {
        // project-wins: ignore subsequent duplicates, emit a diagnostic.
        diagnostics.push({
          code: 'MARKETPLACE_SCOPE_COLLISION',
          message: `Package "${e.id}" exists in both platform and project scopes — project wins.`,
          packageId: e.id,
          scope,
        });
        continue;
      }
      out.set(e.id, { ...e, scope });
    }
  }

  return { entries: Array.from(out.values()), diagnostics };
}
