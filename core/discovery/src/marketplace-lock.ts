/**
 * @module @kb-labs/core-discovery/marketplace-lock
 * Read / write / validate .kb/marketplace.lock
 */

import { fs } from './recording-filesystem.js';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
const DISCOVERY_MARKETPLACE_LOCK = path.join('.kb', 'marketplace.lock');
const DUAL_ROLE_PROJECT_MARKETPLACE_LOCK = path.join('.kb', 'marketplace.project.lock');
const PLATFORM_WORKSPACE_MARKER = '.kb-platform-launch.json';
import type {
  EntityKind, EntitySignature, MarketplaceLock, MarketplaceEntry,
  MarketplaceAdapterEntry, UserOwnedLinkPath, InstallOwnedRelativePath,
} from '@kb-labs/plugin-contracts';
import { DiagnosticCollector } from './diagnostics.js';

const SCHEMA_VERSION = 'kb.marketplace/3' as const;

export type MarketplaceLockScope = 'project' | 'platform';

export class MarketplaceLockValidationError extends Error {
  readonly code = 'LOCK_SCHEMA_INVALID' as const;
  readonly remediation: string;

  constructor(message: string, readonly pluginId?: string, remediation = 'Run "kb marketplace sync" to regenerate .kb/marketplace.lock in schema v3.') {
    super(message);
    this.name = 'MarketplaceLockValidationError';
    this.remediation = remediation;
  }
}

export type MarketplaceLockValidationReasonCode = 'invalid-lock' | 'marketplace-provenance-required' | 'marketplace-artifact-digest-required';

export type MarketplaceLockValidationResult =
  | { valid: true; lock: MarketplaceLock }
  | { valid: false; entry?: string; reasonCode: MarketplaceLockValidationReasonCode; reason: string };

/** Resolve the lock file owned by a scope within a workspace. */
export async function resolveMarketplaceLockPath(root: string, scope: MarketplaceLockScope): Promise<string> {
  if (scope === 'project') {
    try {
      const marker = await fs.readFile(path.join(root, PLATFORM_WORKSPACE_MARKER));
      let parsed: unknown;
      try {
        parsed = JSON.parse(marker.toString('utf-8'));
      } catch {
        throw new Error(`Invalid ${PLATFORM_WORKSPACE_MARKER}: expected a JSON launcher declaration.`);
      }
      if (!parsed || typeof parsed !== 'object' || !('launchers' in parsed)
        || !Array.isArray(parsed.launchers) || parsed.launchers.length === 0
        || parsed.launchers.some(launcher => typeof launcher !== 'string' || launcher.trim() === '')) {
        throw new Error(`Invalid ${PLATFORM_WORKSPACE_MARKER}: expected a non-empty launchers array.`);
      }
      return path.join(root, DUAL_ROLE_PROJECT_MARKETPLACE_LOCK);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
    }
  }
  return path.join(root, DISCOVERY_MARKETPLACE_LOCK);
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/**
 * Load the marketplace lock file from the given workspace root.
 * Returns null if the file does not exist or is invalid.
 */
export async function readMarketplaceLock(
  root: string,
  diag: DiagnosticCollector,
  scope: MarketplaceLockScope = 'platform',
): Promise<MarketplaceLock | null> {
  const lockPath = await resolveMarketplaceLockPath(root, scope);
  return readMarketplaceLockAtPath(lockPath, diag, scope);
}

/** Read and validate a previously resolved marketplace lock target. */
export async function readMarketplaceLockAtPath(
  lockPath: string,
  diag: DiagnosticCollector,
  scope: MarketplaceLockScope,
): Promise<MarketplaceLock | null> {

  let bytes: Buffer;
  try {
    bytes = await fs.readFile(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      diag.info('LOCK_NOT_FOUND', `No marketplace lock file found at ${lockPath}`, {
        filePath: lockPath,
        remediation: 'Run "kb marketplace install <package>" to create one',
      });
      return null;
    }
    diag.error('LOCK_PARSE_ERROR', `Failed to read ${lockPath}: ${(err as Error).message}`, {
      filePath: lockPath,
    });
    return null;
  }
  const raw = bytes.toString('utf-8');

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    diag.error('LOCK_PARSE_ERROR', `Invalid JSON in ${lockPath}: ${(err as Error).message}`, {
      filePath: lockPath,
      remediation: 'Fix or regenerate the lock file',
    });
    return null;
  }

  const validation = validateMarketplaceLock(parsed, scope);
  if (!validation.valid) {
    const isV2 = typeof parsed === 'object' && parsed !== null && 'schema' in parsed && parsed.schema === 'kb.marketplace/2';
    const needsProvenance = validation.reasonCode === 'marketplace-provenance-required';
    const needsArtifactDigest = validation.reasonCode === 'marketplace-artifact-digest-required';
    const code = needsProvenance ? 'MARKETPLACE_PROVENANCE_REQUIRED'
      : needsArtifactDigest ? 'MARKETPLACE_ARCHIVE_DIGEST_REQUIRED' : 'LOCK_SCHEMA_INVALID';
    diag.error(code, isV2
      ? 'Lock file uses kb.marketplace/2 and cannot be read by this version.'
      : needsProvenance
        ? `Marketplace lock entry "${validation.entry ?? 'unknown'}" does not record source provenance.`
        : needsArtifactDigest
          ? `Marketplace lock entry "${validation.entry ?? 'unknown'}" has no verified archive SHA-256; the legacy lock cannot be read or changed safely.`
      : validation.entry
        ? `Invalid marketplace lock entry "${validation.entry}": ${validation.reason}`
        : validation.reason, {
      ...(validation.entry ? { pluginId: validation.entry } : {}),
      filePath: lockPath,
      ...(needsArtifactDigest
        ? { remediation: `Keep a backup of ${path.basename(lockPath)}. Install its Marketplace entries into a fresh platform or project root from their configured sources, then verify the installed entries before switching roots. Do not regenerate this legacy lock in place: its archive digests must be verified against both source archives and installed package trees.` }
        : needsProvenance && validation.entry
        ? { remediation: `Run "kb marketplace install ${validation.entry} --scope ${scope}" to record Marketplace provenance.` }
        : { remediation: lockPath.endsWith(DUAL_ROLE_PROJECT_MARKETPLACE_LOCK)
          ? `Run "kb marketplace sync --scope project" to regenerate ${path.basename(lockPath)} in schema v3.`
          : 'Run "kb marketplace sync" to regenerate .kb/marketplace.lock in schema v3.' }),
    });
    return null;
  }

  return validation.lock;
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

/**
 * Write the marketplace lock file atomically (tmp → rename).
 */
export async function writeMarketplaceLock(
  root: string,
  lock: MarketplaceLock,
  scope: MarketplaceLockScope = 'platform',
): Promise<void> {
  const lockPath = await resolveMarketplaceLockPath(root, scope);
  await writeMarketplaceLockAtPath(lockPath, lock, scope);
}

/** Write a previously resolved marketplace lock target atomically. */
export async function writeMarketplaceLockAtPath(
  lockPath: string,
  lock: MarketplaceLock,
  scope: MarketplaceLockScope,
): Promise<void> {
  const serialized = {
    schema: SCHEMA_VERSION,
    plugins: Object.fromEntries(Object.entries(lock.plugins).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, entry]) => [id,
      entry.source === 'local'
        ? {
            link: entry.link,
            ...(entry.package ? { package: entry.package } : {}),
            ...(entry.artifactSha256 ? {
              artifactSha256: entry.artifactSha256,
              ...(entry.version ? { version: entry.version } : {}),
              ...(entry.integrity ? { integrity: entry.integrity } : {}),
            } : {}),
            enabled: entry.enabled ?? true,
            source: entry.source,
          }
        : entry.source === 'platform'
          ? { version: entry.version, integrity: entry.integrity, package: entry.package, resolvedPath: entry.resolvedPath, enabled: entry.enabled ?? true, source: entry.source }
          : {
            version: entry.version,
            integrity: entry.integrity,
            ...(entry.treeIntegrity ? { treeIntegrity: entry.treeIntegrity } : {}),
            package: entry.package,
            ...(entry.artifactSha256 ? { artifactSha256: entry.artifactSha256 } : {}),
            ...(entry.resolvedPath && !entry.resolvedPath.startsWith('store:') ? { resolvedPath: entry.resolvedPath } : {}),
            enabled: entry.enabled ?? true,
            source: entry.source,
            ...(entry.primaryKind ? { primaryKind: entry.primaryKind } : {}),
            ...(entry.provides ? { provides: entry.provides } : {}),
            marketplaceSource: entry.marketplaceSource,
            ...(entry.marketplaceSourceUrl ? { marketplaceSourceUrl: entry.marketplaceSourceUrl } : {}),
            ...(entry.marketplaceSourceChannel ? { marketplaceSourceChannel: entry.marketplaceSourceChannel } : {}),
            ...(entry.marketplaceSourceKeyFingerprint ? { marketplaceSourceKeyFingerprint: entry.marketplaceSourceKeyFingerprint } : {}),
            ...(entry.marketplaceSignatureSubject ? { marketplaceSignatureSubject: entry.marketplaceSignatureSubject } : {}),
            signatureStatus: entry.signatureStatus,
            ...(entry.signature ? { signature: entry.signature } : {}),
            ...(entry.trust ? { trust: entry.trust } : {}),
          },
    ])),
    ...(lock.adapters && Object.keys(lock.adapters).length > 0 ? {
      adapters: Object.fromEntries(Object.entries(lock.adapters).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([id, entry]) => [id, entry.source === 'local' ? {
        link: entry.link,
        ...(entry.package ? { package: entry.package } : {}),
        ...(entry.artifactSha256 ? {
          artifactSha256: entry.artifactSha256,
          ...(entry.version ? { version: entry.version } : {}),
          ...(entry.integrity ? { integrity: entry.integrity } : {}),
        } : {}),
        enabled: entry.enabled ?? true,
        source: entry.source,
      } : {
        version: entry.version,
        integrity: entry.integrity,
        ...(entry.source === 'marketplace' && entry.treeIntegrity ? { treeIntegrity: entry.treeIntegrity } : {}),
        ...(entry.package ? { package: entry.package } : {}),
        ...(entry.source === 'marketplace' && entry.artifactSha256 ? { artifactSha256: entry.artifactSha256 } : {}),
        resolvedPath: entry.resolvedPath,
        enabled: entry.enabled ?? true,
        source: entry.source,
        ...(entry.source === 'marketplace' ? {
          marketplaceSource: entry.marketplaceSource,
          ...(entry.marketplaceSourceUrl ? { marketplaceSourceUrl: entry.marketplaceSourceUrl } : {}),
          ...(entry.marketplaceSourceChannel ? { marketplaceSourceChannel: entry.marketplaceSourceChannel } : {}),
          ...(entry.marketplaceSourceKeyFingerprint ? { marketplaceSourceKeyFingerprint: entry.marketplaceSourceKeyFingerprint } : {}),
          ...(entry.marketplaceSignatureSubject ? { marketplaceSignatureSubject: entry.marketplaceSignatureSubject } : {}),
          signatureStatus: entry.signatureStatus,
          ...(entry.managedBy ? { managedBy: entry.managedBy } : {}),
          ...('signature' in entry && entry.signature ? { signature: entry.signature } : {}),
          ...('trust' in entry && entry.trust ? { trust: entry.trust } : {}),
          ...('primaryKind' in entry && entry.primaryKind ? { primaryKind: entry.primaryKind } : {}),
          ...('provides' in entry && entry.provides ? { provides: entry.provides } : {}),
        } : {}),
      }]))
    } : {})
  };

  const validation = validateMarketplaceLock(serialized, scope);
  if (!validation.valid) {
    const message = validation.entry
      ? `Marketplace lock entry "${validation.entry}" is invalid: ${validation.reason}`
      : `Marketplace lock is invalid: ${validation.reason}`;
    throw new MarketplaceLockValidationError(message, validation.entry);
  }

  const dir = path.dirname(lockPath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${lockPath}.tmp.${randomUUID()}`;
  const content = JSON.stringify(serialized, null, 2) + '\n';

  await fs.writeFile(tmpPath, content, 'utf-8');
  await fs.rename(tmpPath, lockPath);
}

// ---------------------------------------------------------------------------
// Mutate
// ---------------------------------------------------------------------------

/**
 * Add or update an entry in the marketplace lock.
 * Preserves the existing `enabled` flag when the entry already exists —
 * re-installing a disabled package must not silently re-enable it.
 */
export async function addToMarketplaceLock(
  root: string,
  packageId: string,
  entry: MarketplaceEntry,
  scope: MarketplaceLockScope = 'platform',
): Promise<MarketplaceLock> {
  const lockPath = await resolveMarketplaceLockPath(root, scope);
  return addToMarketplaceLockAtPath(lockPath, packageId, entry, scope);
}

/** Add or update an entry at a previously resolved lock path. */
export async function addToMarketplaceLockAtPath(
  lockPath: string,
  packageId: string,
  entry: MarketplaceEntry,
  scope: MarketplaceLockScope,
): Promise<MarketplaceLock> {
  const diag = new DiagnosticCollector();
  const loaded = await readMarketplaceLockAtPath(lockPath, diag, scope);
  if (!loaded) {
    try {
      await fs.access(lockPath);
      throw new MarketplaceLockValidationError(
        `Existing Marketplace lock ${lockPath} is invalid and was left untouched. Preserve it and migrate into a fresh root after verifying each package archive against its installed tree.`,
        undefined,
        `Keep ${path.basename(lockPath)} as a backup. Reinstall entries into a fresh root from configured sources and verify the resulting lock before switching roots.`,
      );
    } catch (error) {
      if (error instanceof MarketplaceLockValidationError) { throw error; }
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
    }
  }
  const existing = loaded ?? createEmptyLock();
  if (entry.primaryKind === 'adapter') {
    if (entry.source === 'local') {
      const existingEntry = existing.adapters?.[packageId];
      (existing.adapters ??= {})[packageId] = {
        source: 'local',
        link: entry.link,
        ...(entry.package ? { package: entry.package } : {}),
        ...(entry.artifactSha256 ? {
          artifactSha256: entry.artifactSha256,
          ...(entry.version ? { version: entry.version } : {}),
          ...(entry.integrity ? { integrity: entry.integrity } : {}),
        } : {}),
        enabled: existingEntry?.enabled ?? entry.enabled ?? true,
      };
    } else if (!entry.resolvedPath) {
      throw new MarketplaceLockValidationError(`Marketplace adapter "${packageId}" requires a resolved installation path.`, packageId);
    } else {
      const existingEntry = existing.adapters?.[packageId];
      const adapterEntry: MarketplaceAdapterEntry = entry.source === 'marketplace' ? {
        source: 'marketplace',
        version: entry.version,
        integrity: entry.integrity,
        ...(entry.treeIntegrity ? { treeIntegrity: entry.treeIntegrity } : {}),
        package: entry.package,
        artifactSha256: entry.artifactSha256,
        resolvedPath: entry.resolvedPath,
        enabled: existingEntry?.enabled ?? entry.enabled ?? true,
        marketplaceSource: entry.marketplaceSource,
        marketplaceSourceUrl: entry.marketplaceSourceUrl,
        marketplaceSourceChannel: entry.marketplaceSourceChannel,
        marketplaceSourceKeyFingerprint: entry.marketplaceSourceKeyFingerprint,
        marketplaceSignatureSubject: entry.marketplaceSignatureSubject,
        signatureStatus: entry.signatureStatus,
        managedBy: entry.managedBy,
        signature: entry.signature,
        trust: entry.trust,
        primaryKind: entry.primaryKind,
        provides: entry.provides,
      } : {
        source: 'platform',
        ...(entry.package ? { package: entry.package } : {}),
        version: entry.version,
        integrity: entry.integrity,
        resolvedPath: entry.resolvedPath,
        enabled: existingEntry?.enabled ?? entry.enabled ?? true,
      };
      (existing.adapters ??= {})[packageId] = adapterEntry;
    }
  } else {
    const existingEntry = existing.plugins[packageId];
    existing.plugins[packageId] = {
      ...entry,
      // Preserve the existing enabled state; re-install must not override
      // a user's explicit disable.
      enabled: existingEntry?.enabled ?? entry.enabled,
    };
  }
  await writeMarketplaceLockAtPath(lockPath, existing, scope);
  return existing;
}

/**
 * Remove an entry from the marketplace lock.
 * Returns true if the entry existed and was removed.
 */
export async function removeFromMarketplaceLock(
  root: string,
  packageId: string,
  scope: MarketplaceLockScope = 'platform',
): Promise<boolean> {
  const lockPath = await resolveMarketplaceLockPath(root, scope);
  return removeFromMarketplaceLockAtPath(lockPath, packageId, scope);
}

/** Remove an entry at a previously resolved lock path. */
export async function removeFromMarketplaceLockAtPath(
  lockPath: string,
  packageId: string,
  scope: MarketplaceLockScope,
): Promise<boolean> {
  const diag = new DiagnosticCollector();
  const existing = await readMarketplaceLockAtPath(lockPath, diag, scope);
  if (!existing || (!(packageId in existing.plugins) && !(packageId in (existing.adapters ?? {})))) {
    return false;
  }
  delete existing.plugins[packageId];
  if (existing.adapters) {delete existing.adapters[packageId];}
  await writeMarketplaceLockAtPath(lockPath, existing, scope);
  return true;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/** Create an empty marketplace lock */
export function createEmptyLock(): MarketplaceLock {
  return { schema: SCHEMA_VERSION, plugins: {} };
}

/** Create a marketplace entry */
export function createMarketplaceEntry(opts: {
  version: string;
  integrity: string;
  primaryKind: EntityKind;
  provides: EntityKind[];
  enabled?: boolean;
  managedBy?: 'release-default';
  signature?: EntitySignature;
  trust?: 'trusted' | 'untrusted';
} & (
  | { source: 'marketplace'; package: string; artifactSha256: string; treeIntegrity?: string; managedBy?: 'release-default'; resolvedPath?: string; marketplaceSource: 'registry' | 'npm'; marketplaceSourceUrl?: string; marketplaceSourceChannel?: 'ordered' | 'catalog'; marketplaceSourceKeyFingerprint?: string; marketplaceSignatureSubject?: string; signatureStatus: 'verified' | 'unsigned' }
  | { source: 'platform'; package: string; resolvedPath: string }
  | { source: 'local'; package?: string; resolvedPath: string; artifactSha256?: string }
)): MarketplaceEntry {
  if (opts.managedBy && opts.primaryKind !== 'adapter') {
    throw new MarketplaceLockValidationError('managedBy is only valid for release-default adapters.');
  }
  const metadata = {
    primaryKind: opts.primaryKind,
    provides: opts.provides,
    enabled: opts.enabled ?? true,
    signature: opts.signature,
    trust: opts.trust ?? 'untrusted',
  };
  if (opts.source === 'local') {
    return {
      ...metadata,
      source: 'local',
      ...(opts.package ? { package: opts.package } : {}),
      version: opts.version,
      integrity: opts.integrity,
      ...(opts.artifactSha256 ? { artifactSha256: opts.artifactSha256 } : {}),
      link: toUserOwnedLinkPath(opts.resolvedPath),
    };
  }
  if (opts.source === 'marketplace') {
    return { ...metadata, source: 'marketplace', version: opts.version, integrity: opts.integrity, ...(opts.treeIntegrity ? { treeIntegrity: opts.treeIntegrity } : {}), package: opts.package, artifactSha256: opts.artifactSha256, managedBy: opts.managedBy, resolvedPath: opts.resolvedPath === undefined ? undefined : toInstallOwnedRelativePath(opts.resolvedPath), marketplaceSource: opts.marketplaceSource, marketplaceSourceUrl: opts.marketplaceSourceUrl, marketplaceSourceChannel: opts.marketplaceSourceChannel, marketplaceSourceKeyFingerprint: opts.marketplaceSourceKeyFingerprint, marketplaceSignatureSubject: opts.marketplaceSignatureSubject, signatureStatus: opts.signatureStatus };
  }
  return { ...metadata, source: 'platform', version: opts.version, integrity: opts.integrity, package: opts.package, resolvedPath: toInstallOwnedRelativePath(opts.resolvedPath) };
}

// ---------------------------------------------------------------------------
// Enable / Disable
// ---------------------------------------------------------------------------

/**
 * Set `enabled` on an entry in the marketplace lock.
 * Returns false if the package is not found in the lock.
 */
async function setPluginEnabled(
  root: string,
  packageId: string,
  enabled: boolean,
  scope: MarketplaceLockScope,
): Promise<boolean> {
  const lockPath = await resolveMarketplaceLockPath(root, scope);
  return setPluginEnabledAtPath(lockPath, packageId, enabled, scope);
}

/** Set enabled at a previously resolved lock path. */
export async function setPluginEnabledAtPath(
  lockPath: string,
  packageId: string,
  enabled: boolean,
  scope: MarketplaceLockScope,
): Promise<boolean> {
  const diag = new DiagnosticCollector();
  const existing = await readMarketplaceLockAtPath(lockPath, diag, scope);
  if (!existing || (!(packageId in existing.plugins) && !(packageId in (existing.adapters ?? {})))) {
    return false;
  }
  const entry = existing.plugins[packageId] ?? existing.adapters?.[packageId];
  if (entry) {entry.enabled = enabled;}
  await writeMarketplaceLockAtPath(lockPath, existing, scope);
  return true;
}

/**
 * Mark a plugin as enabled in the marketplace lock.
 * Returns false if the package is not installed.
 */
export async function enablePlugin(root: string, packageId: string, scope: MarketplaceLockScope = 'platform'): Promise<boolean> {
  return setPluginEnabled(root, packageId, true, scope);
}

/**
 * Mark a plugin as disabled in the marketplace lock.
 * Returns false if the package is not installed.
 */
export async function disablePlugin(root: string, packageId: string, scope: MarketplaceLockScope = 'platform'): Promise<boolean> {
  return setPluginEnabled(root, packageId, false, scope);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate the lock against its resolved owner scope. Call
 * `resolveMarketplaceLockScope` when selecting scope from runtime roots; a
 * development lock shared by platform and project roles is platform-owned.
 */
export function validateMarketplaceLock(value: unknown, scope: MarketplaceLockScope): MarketplaceLockValidationResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {return invalidLock('lock must be an object');}
  const obj = value as Record<string, unknown>;
  const unknownKey = Object.keys(obj).find((key) => !['schema', 'plugins', 'adapters'].includes(key));
  if (unknownKey) {return invalidLock(`unknown lock field "${unknownKey}"`);}
  if (obj.schema !== SCHEMA_VERSION) {return invalidLock(`lock schema must be ${SCHEMA_VERSION}`);}
  if (scope === 'project' && Object.hasOwn(obj, 'adapters')) {return invalidLock('project lock must not contain adapters');}
  if (typeof obj.plugins !== 'object' || obj.plugins === null || Array.isArray(obj.plugins)) {return invalidLock('plugins must be an object');}
  if (obj.adapters !== undefined && (typeof obj.adapters !== 'object' || obj.adapters === null || Array.isArray(obj.adapters))) {return invalidLock('adapters must be an object');}
  for (const [id, raw] of Object.entries(obj.plugins)) {
    const failure = pluginEntryError(id, raw, scope);
    if (failure) {return { ...failure, entry: id };}
  }
  for (const [id, raw] of Object.entries((obj.adapters ?? {}) as Record<string, unknown>)) {
    const failure = adapterEntryError(id, raw);
    if (failure) {return { ...failure, entry: id };}
  }
  return { valid: true, lock: value as MarketplaceLock };
}

type LockValidationFailure = { valid: false; reasonCode: MarketplaceLockValidationReasonCode; reason: string };

function invalidLock(reason: string): LockValidationFailure {
  return { valid: false, reasonCode: 'invalid-lock', reason };
}

function missingProvenance(reason: string): LockValidationFailure {
  return { valid: false, reasonCode: 'marketplace-provenance-required', reason };
}

function missingArtifactDigest(): LockValidationFailure {
  return { valid: false, reasonCode: 'marketplace-artifact-digest-required', reason: 'artifactSha256 is required and cannot be inferred safely from the unpacked package' };
}

function pluginEntryError(id: string, raw: unknown, scope: MarketplaceLockScope): LockValidationFailure | undefined {
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(id)) {return invalidLock('entry ID must be a package name');}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {return invalidLock('entry must be an object');}
  const entry = raw as Record<string, unknown>;
  if (typeof entry.enabled !== 'boolean') {return invalidLock('enabled must be a boolean');}
  if (!['marketplace', 'local', 'platform'].includes(String(entry.source))) {return invalidLock('source must be marketplace, local, or platform');}
  if (entry.source === 'marketplace' && entry.marketplaceSource === undefined) {return missingProvenance('marketplaceSource is required');}
  if (entry.source === 'marketplace' && !['registry', 'npm'].includes(String(entry.marketplaceSource))) {return invalidLock('marketplaceSource must be registry or npm');}
  if (entry.source === 'marketplace' && entry.signatureStatus === undefined) {return missingProvenance('signatureStatus is required');}
  if (entry.source === 'marketplace' && !['verified', 'unsigned'].includes(String(entry.signatureStatus))) {return invalidLock('signatureStatus must be verified or unsigned');}
  if (entry.source === 'marketplace' && entry.marketplaceSourceUrl !== undefined && typeof entry.marketplaceSourceUrl !== 'string') {return invalidLock('marketplaceSourceUrl must be a string');}
  if (entry.source === 'marketplace' && entry.marketplaceSourceChannel !== undefined && !['ordered', 'catalog'].includes(String(entry.marketplaceSourceChannel))) {return invalidLock('marketplaceSourceChannel must be ordered or catalog');}
  if (entry.source === 'marketplace' && entry.marketplaceSourceKeyFingerprint !== undefined && typeof entry.marketplaceSourceKeyFingerprint !== 'string') {return invalidLock('marketplaceSourceKeyFingerprint must be a string');}
  if (entry.source === 'marketplace' && entry.marketplaceSignatureSubject !== undefined && (typeof entry.marketplaceSignatureSubject !== 'string' || entry.marketplaceSignatureSubject.trim() === '' || entry.marketplaceSignatureSubject.length > 2048)) {return invalidLock('marketplaceSignatureSubject must be a non-empty string of at most 2048 characters');}
  if (scope === 'project' && !['marketplace', 'local'].includes(String(entry.source))) {return invalidLock('source must be marketplace or local in project locks');}
  const allowed = entry.source === 'marketplace' ? ['version', 'integrity', 'treeIntegrity', 'package', 'artifactSha256', 'resolvedPath', 'enabled', 'source', 'marketplaceSource', 'marketplaceSourceUrl', 'marketplaceSourceChannel', 'marketplaceSourceKeyFingerprint', 'marketplaceSignatureSubject', 'signatureStatus', 'signature', 'trust', 'primaryKind', 'provides']
    : entry.source === 'local' ? ['link', 'package', 'version', 'integrity', 'artifactSha256', 'enabled', 'source']
      : ['version', 'integrity', 'package', 'resolvedPath', 'enabled', 'source'];
  const unknownKey = Object.keys(entry).find((key) => !allowed.includes(key));
  if (unknownKey) {return invalidLock(`field "${unknownKey}" is not allowed for ${entry.source} entries`);}
  if (entry.source === 'local') {
    if (!isUserOwnedLinkPath(entry.link)) {return invalidLock('link must be a non-empty path');}
    if (entry.package !== undefined && (typeof entry.package !== 'string' || !VALID_PACKAGE.test(entry.package))) {return invalidLock('package must be a valid npm package name');}
    if (entry.version !== undefined && typeof entry.version !== 'string') {return invalidLock('version must be a string');}
    if (entry.integrity !== undefined && !validIntegrity(entry.integrity)) {return invalidLock('integrity must be a valid sha256 or sha512 SRI value');}
    if (entry.artifactSha256 !== undefined && (typeof entry.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.artifactSha256))) {return invalidLock('artifactSha256 must be a lowercase SHA-256 hex digest');}
    return undefined;
  }
  if (typeof entry.version !== 'string') {return invalidLock('version must be a string');}
  if (!validIntegrity(entry.integrity)) {return invalidLock('integrity must be a valid sha256 or sha512 SRI value');}
  if (typeof entry.package !== 'string' || !VALID_PACKAGE.test(entry.package)) {return invalidLock('package must be a valid npm package name');}
  if (entry.source === 'marketplace' && entry.artifactSha256 === undefined) {return missingArtifactDigest();}
  if (entry.source === 'marketplace' && (typeof entry.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.artifactSha256))) {return invalidLock('artifactSha256 must be a lowercase SHA-256 hex digest');}
  if (entry.source === 'marketplace' && entry.treeIntegrity !== undefined && (typeof entry.treeIntegrity !== 'string' || !/^sha256-[A-Za-z0-9+/=]+$/.test(entry.treeIntegrity))) {return invalidLock('treeIntegrity must be a valid sha256 SRI value');}
  if (entry.source === 'platform' && typeof entry.resolvedPath !== 'string') {return invalidLock('resolvedPath must be a string');}
  if (entry.resolvedPath !== undefined && (typeof entry.resolvedPath !== 'string' || !isPortableRelativePath(entry.resolvedPath))) {return invalidLock('resolvedPath must be a relative path');}
  return undefined;
}

function adapterEntryError(id: string, raw: unknown): LockValidationFailure | undefined {
  if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(id)) {return invalidLock('entry ID must be a package name');}
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {return invalidLock('entry must be an object');}
  const entry = raw as Record<string, unknown>;
  if (entry.source === 'local') {
    const unknownKey = Object.keys(entry).find((key) => !['link', 'package', 'version', 'integrity', 'artifactSha256', 'enabled', 'source'].includes(key));
    if (unknownKey) {return invalidLock(`field "${unknownKey}" is not allowed for adapter entries`);}
    if (typeof entry.enabled !== 'boolean') {return invalidLock('enabled must be a boolean');}
    if (!isUserOwnedLinkPath(entry.link)) {return invalidLock('link must be a non-empty path');}
    if (entry.package !== undefined && (typeof entry.package !== 'string' || !VALID_PACKAGE.test(entry.package))) {return invalidLock('package must be a valid npm package name');}
    if (entry.version !== undefined && typeof entry.version !== 'string') {return invalidLock('version must be a string');}
    if (entry.integrity !== undefined && !validIntegrity(entry.integrity)) {return invalidLock('integrity must be a valid sha256 or sha512 SRI value');}
    if (entry.artifactSha256 !== undefined && (typeof entry.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.artifactSha256))) {return invalidLock('artifactSha256 must be a lowercase SHA-256 hex digest');}
    return undefined;
  }
  const allowed = entry.source === 'marketplace'
      ? ['version', 'integrity', 'treeIntegrity', 'package', 'artifactSha256', 'managedBy', 'signature', 'trust', 'primaryKind', 'provides', 'resolvedPath', 'enabled', 'source', 'marketplaceSource', 'marketplaceSourceUrl', 'marketplaceSourceChannel', 'marketplaceSourceKeyFingerprint', 'marketplaceSignatureSubject', 'signatureStatus']
    : ['version', 'integrity', 'package', 'resolvedPath', 'enabled', 'source'];
  const unknownKey = Object.keys(entry).find((key) => !allowed.includes(key));
  if (unknownKey) {return invalidLock(`field "${unknownKey}" is not allowed for adapter entries`);}
  if (!['platform', 'marketplace'].includes(String(entry.source))) {return invalidLock('source must be local, platform, or marketplace');}
  if (entry.source === 'marketplace' && entry.marketplaceSource === undefined) {return missingProvenance('marketplaceSource is required');}
  if (entry.source === 'marketplace' && !['registry', 'npm'].includes(String(entry.marketplaceSource))) {return invalidLock('marketplaceSource must be registry or npm');}
  if (entry.source === 'marketplace' && entry.signatureStatus === undefined) {return missingProvenance('signatureStatus is required');}
  if (entry.source === 'marketplace' && entry.artifactSha256 === undefined) {return missingArtifactDigest();}
  if (entry.source === 'marketplace' && (typeof entry.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.artifactSha256))) {return invalidLock('artifactSha256 must be a lowercase SHA-256 hex digest');}
  if (entry.source === 'marketplace' && entry.managedBy !== undefined && entry.managedBy !== 'release-default') {return invalidLock('managedBy must be release-default');}
  if (entry.source === 'marketplace' && !['verified', 'unsigned'].includes(String(entry.signatureStatus))) {return invalidLock('signatureStatus must be verified or unsigned');}
  if (entry.source === 'marketplace' && entry.marketplaceSourceUrl !== undefined && typeof entry.marketplaceSourceUrl !== 'string') {return invalidLock('marketplaceSourceUrl must be a string');}
  if (entry.source === 'marketplace' && entry.marketplaceSourceChannel !== undefined && !['ordered', 'catalog'].includes(String(entry.marketplaceSourceChannel))) {return invalidLock('marketplaceSourceChannel must be ordered or catalog');}
  if (entry.source === 'marketplace' && entry.marketplaceSourceKeyFingerprint !== undefined && typeof entry.marketplaceSourceKeyFingerprint !== 'string') {return invalidLock('marketplaceSourceKeyFingerprint must be a string');}
  if (entry.source === 'marketplace' && entry.marketplaceSignatureSubject !== undefined && (typeof entry.marketplaceSignatureSubject !== 'string' || entry.marketplaceSignatureSubject.trim() === '' || entry.marketplaceSignatureSubject.length > 2048)) {return invalidLock('marketplaceSignatureSubject must be a non-empty string of at most 2048 characters');}
  if (typeof entry.version !== 'string') {return invalidLock('version must be a string');}
  if (!validIntegrity(entry.integrity)) {return invalidLock('integrity must be a valid sha256 or sha512 SRI value');}
  if (entry.package !== undefined && (typeof entry.package !== 'string' || !VALID_PACKAGE.test(entry.package))) {return invalidLock('package must be a valid npm package name');}
  if (entry.source === 'marketplace' && (typeof entry.artifactSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.artifactSha256))) {return invalidLock('artifactSha256 must be a lowercase SHA-256 hex digest');}
  if (entry.source === 'marketplace' && entry.treeIntegrity !== undefined && (typeof entry.treeIntegrity !== 'string' || !/^sha256-[A-Za-z0-9+/=]+$/.test(entry.treeIntegrity))) {return invalidLock('treeIntegrity must be a valid sha256 SRI value');}
  if (typeof entry.resolvedPath !== 'string' || !isPortableRelativePath(entry.resolvedPath)) {return invalidLock('resolvedPath must be a relative path');}
  if (typeof entry.enabled !== 'boolean') {return invalidLock('enabled must be a boolean');}
  return undefined;
}

export function isUserOwnedLinkPath(value: unknown): value is UserOwnedLinkPath {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0');
}

export function isPortableRelativePath(value: string, scopeRoot?: string): value is InstallOwnedRelativePath {
  if (!value || path.isAbsolute(value) || path.win32.isAbsolute(value) || path.win32.parse(value).root !== '') {return false;}
  const normalized = path.posix.normalize(value.replaceAll('\\', '/'));
  if (normalized.startsWith('/') || normalized === '..' || normalized.startsWith('../')) {return false;}
  if (scopeRoot !== undefined) {
    const resolvedRoot = path.resolve(scopeRoot);
    const resolvedPath = path.resolve(resolvedRoot, ...normalized.split('/'));
    const relativePath = path.relative(resolvedRoot, resolvedPath);
    if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {return false;}
  }
  return true;
}

/** Parse an install-owned relative path and optionally assert its lock scope. */
export function createInstallOwnedRelativePath(value: string, scopeRoot?: string): InstallOwnedRelativePath {
  if (!isPortableRelativePath(value, scopeRoot)) {throw new MarketplaceLockValidationError('Installed lock paths must be relative and remain within their scope root.');}
  return value;
}

function toInstallOwnedRelativePath(value: string): InstallOwnedRelativePath {
  return createInstallOwnedRelativePath(value);
}

function toUserOwnedLinkPath(value: string): UserOwnedLinkPath {
  if (!isUserOwnedLinkPath(value)) {throw new MarketplaceLockValidationError('Local link entries require a non-empty path.');}
  return value;
}

function validIntegrity(value: unknown): value is string {
  return typeof value === 'string' && /^sha(256|512)-[A-Za-z0-9+/=]+$/.test(value);
}

const VALID_PACKAGE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
