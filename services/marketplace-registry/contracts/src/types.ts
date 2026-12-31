/**
 * @module @kb-labs/marketplace-registry-contracts
 * Shared types for the KB Labs Marketplace Registry.
 */

import type { MarketplaceIdentityResolution } from '@kb-labs/plugin-contracts';
import type { EntitySignature, EntityKind } from '@kb-labs/plugin-contracts';

// ---------------------------------------------------------------------------
// Package metadata (read from package.json at publish time)
// ---------------------------------------------------------------------------

export interface PackageAuthor {
  name: string;
  email?: string;
  url?: string;
}

export interface PackageRepository {
  type: string;
  url: string;
}

/** Fields read from package.json and stored in the registry. */
export interface PackageMeta {
  name: string;
  version: string;
  /** Canonical KB Labs plugin/adapter identity declared by its manifest. */
  identity: string;
  description?: string;
  author?: PackageAuthor | string;
  repository?: PackageRepository | string;
  keywords?: string[];
  license?: string;
  homepage?: string;
  /** README.md content captured at publish time (markdown). */
  readme?: string;
  /** Permissions declared in kb.manifest.permissions. */
  permissions?: string[];
  /** Environment variables declared in kb.manifest.envVars. */
  envVars?: string[];
  /** Allowed network hosts declared in kb.manifest.allowedHosts. */
  allowedHosts?: string[];
  /** CLI command IDs registered by the plugin. */
  commands?: string[];
  /** Declarative trigger templates offered by the package (must start disabled, no secrets). */
  triggerTemplates?: TriggerTemplate[];
}

// ---------------------------------------------------------------------------
// Trigger templates (ADR-0071 / S-448.4)
// ---------------------------------------------------------------------------

export type TriggerTemplateSourcePreset =
  | 'github'
  | 'argocd'
  | 'sentry'
  | 'ops'
  | 'marketplace'
  | 'schedule'
  | 'custom';

export interface TriggerTemplate {
  id: string;
  name: string;
  description?: string;
  sourcePreset: TriggerTemplateSourcePreset;
  event: string;
  filter?: Record<string, unknown>;
  workflowRef: string;
  inputMapping?: Record<string, string>;
  schedule?: string;
  requiredPermissions: string[];
}

export type TriggerTemplateValidationResult =
  | { ok: true }
  | { ok: false; error: string };

export interface TriggerTemplatePermissionDiff {
  addedPermissions: string[];
  removedPermissions: string[];
  requiresOperatorApproval: boolean;
  changedTemplateIds: string[];
}

const VALID_TRIGGER_SOURCE_PRESETS: ReadonlySet<TriggerTemplateSourcePreset> = new Set([
  'github',
  'argocd',
  'sentry',
  'ops',
  'marketplace',
  'schedule',
  'custom',
]);

const FORBIDDEN_SECRET_KEY_PATTERN = /(?:webhooksecret|secret|token|authorization)/i;
const FORBIDDEN_SECRET_VALUE_PATTERN = /(?:kbl_|ghp_|glpat-)|(?:^|\s)bearer\s+/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function sortLex(items: Iterable<string>): string[] {
  return [...new Set(items)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function scanForEmbeddedSecrets(
  value: unknown,
  path: string,
  seen: WeakSet<object>,
): TriggerTemplateValidationResult {
  if (typeof value === 'string') {
    if (FORBIDDEN_SECRET_VALUE_PATTERN.test(value)) {
      return { ok: false, error: `Embedded secret or token value is forbidden at ${path}` };
    }
    return { ok: true };
  }
  if (typeof value !== 'object' || value === null) {
    return { ok: true };
  }
  if (seen.has(value)) {
    return { ok: false, error: `Circular reference detected at ${path}` };
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const result = scanForEmbeddedSecrets(value[i], `${path}[${i}]`, seen);
      if (!result.ok) { return result; }
    }
    return { ok: true };
  }

  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_SECRET_KEY_PATTERN.test(key)) {
      return { ok: false, error: `Embedded secret or token field '${key}' is forbidden at ${path}.${key}` };
    }
    const result = scanForEmbeddedSecrets(nested, `${path}.${key}`, seen);
    if (!result.ok) { return result; }
  }
  return { ok: true };
}

/** Validate a single declarative TriggerTemplate before publish or install. */
export function validateTriggerTemplate(tpl: unknown): TriggerTemplateValidationResult {
  if (!isPlainRecord(tpl)) {
    return { ok: false, error: 'TriggerTemplate must be a plain object' };
  }
  if ('connectionId' in tpl && tpl.connectionId !== undefined) {
    return { ok: false, error: 'TriggerTemplate must not embed connectionId' };
  }
  if ('grantId' in tpl && tpl.grantId !== undefined) {
    return { ok: false, error: 'TriggerTemplate must not embed grantId' };
  }
  if (tpl.enabled === true) {
    return { ok: false, error: 'TriggerTemplate must not set enabled: true; installed templates must start disabled' };
  }
  if (tpl.enabled !== undefined && tpl.enabled !== false) {
    return { ok: false, error: 'TriggerTemplate field enabled must be false when present' };
  }

  const secretCheck = scanForEmbeddedSecrets(tpl, 'triggerTemplate', new WeakSet<object>());
  if (!secretCheck.ok) { return secretCheck; }

  if (!isNonEmptyString(tpl.id)) {
    return { ok: false, error: 'TriggerTemplate field id must be a non-empty string' };
  }
  if (!isNonEmptyString(tpl.name)) {
    return { ok: false, error: 'TriggerTemplate field name must be a non-empty string' };
  }
  if (
    typeof tpl.sourcePreset !== 'string' ||
    !VALID_TRIGGER_SOURCE_PRESETS.has(tpl.sourcePreset as TriggerTemplateSourcePreset)
  ) {
    return { ok: false, error: `TriggerTemplate field sourcePreset '${String(tpl.sourcePreset)}' is invalid` };
  }
  if (!isNonEmptyString(tpl.event)) {
    return { ok: false, error: 'TriggerTemplate field event must be a non-empty string' };
  }
  if (!isNonEmptyString(tpl.workflowRef)) {
    return { ok: false, error: 'TriggerTemplate field workflowRef must be a non-empty string' };
  }
  if (!Array.isArray(tpl.requiredPermissions) || !tpl.requiredPermissions.every(isNonEmptyString)) {
    return { ok: false, error: 'TriggerTemplate field requiredPermissions must be an array of non-empty strings' };
  }
  if (tpl.description !== undefined && typeof tpl.description !== 'string') {
    return { ok: false, error: 'TriggerTemplate field description must be a string' };
  }
  if (tpl.filter !== undefined && !isPlainRecord(tpl.filter)) {
    return { ok: false, error: 'TriggerTemplate field filter must be a plain object' };
  }
  if (tpl.inputMapping !== undefined) {
    if (!isPlainRecord(tpl.inputMapping)) {
      return { ok: false, error: 'TriggerTemplate field inputMapping must be a plain object' };
    }
    for (const [key, val] of Object.entries(tpl.inputMapping)) {
      if (typeof val !== 'string') {
        return { ok: false, error: `TriggerTemplate field inputMapping.${key} must be a string` };
      }
    }
  }
  if (tpl.schedule !== undefined && !isNonEmptyString(tpl.schedule)) {
    return { ok: false, error: 'TriggerTemplate field schedule must be a non-empty string' };
  }

  return { ok: true };
}

/** Validate an array of declarative TriggerTemplates, rejecting duplicate IDs. */
export function validateTriggerTemplates(list: unknown): TriggerTemplateValidationResult {
  if (!Array.isArray(list)) {
    return { ok: false, error: 'triggerTemplates must be an array' };
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const result = validateTriggerTemplate(item);
    if (!result.ok) {
      return { ok: false, error: `triggerTemplates[${i}]: ${result.error}` };
    }
    const id = (item as TriggerTemplate).id;
    if (seenIds.has(id)) {
      return { ok: false, error: `triggerTemplates[${i}]: duplicate template id '${id}'` };
    }
    seenIds.add(id);
  }
  return { ok: true };
}

/** Compute added/removed permissions across TriggerTemplate versions for the Permission Diff Gate. */
export function diffTriggerTemplatePermissions(
  prev: readonly TriggerTemplate[],
  next: readonly TriggerTemplate[],
): TriggerTemplatePermissionDiff {
  const prevById = new Map<string, Set<string>>();
  for (const tpl of prev) {
    prevById.set(tpl.id, new Set(tpl.requiredPermissions));
  }

  const nextIds = new Set<string>();
  const added = new Set<string>();
  const removed = new Set<string>();
  const changedIds = new Set<string>();

  for (const tpl of next) {
    nextIds.add(tpl.id);
    const before = prevById.get(tpl.id) ?? new Set<string>();
    const after = new Set(tpl.requiredPermissions);
    let changed = false;

    for (const perm of after) {
      if (!before.has(perm)) {
        added.add(perm);
        changed = true;
      }
    }
    for (const perm of before) {
      if (!after.has(perm)) {
        removed.add(perm);
        changed = true;
      }
    }
    if (changed) {
      changedIds.add(tpl.id);
    }
  }

  for (const tpl of prev) {
    if (!nextIds.has(tpl.id)) {
      if (tpl.requiredPermissions.length > 0) {
        for (const perm of tpl.requiredPermissions) {
          removed.add(perm);
        }
        changedIds.add(tpl.id);
      }
    }
  }

  const addedPermissions = sortLex(added);
  const removedPermissions = sortLex(removed);
  const changedTemplateIds = sortLex(changedIds);

  return {
    addedPermissions,
    removedPermissions,
    requiresOperatorApproval: addedPermissions.length > 0,
    changedTemplateIds,
  };
}

// ---------------------------------------------------------------------------
// Outbox records (ADR-0071 / S-441.1–.2)
// ---------------------------------------------------------------------------

export type MarketplaceOutboxEventType =
  | 'marketplace.package.published'
  | 'marketplace.channel.promoted';

export type MarketplaceOutboxStatus = 'pending' | 'dispatched' | 'failed';

export interface MarketplaceOutboxRecord {
  id: string;
  eventType: MarketplaceOutboxEventType;
  eventId: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: MarketplaceOutboxStatus;
  attempts: number;
  lastError?: string;
  createdAt: string;
  dispatchedAt?: string;
}

/** Registry-owned identity and namespace ownership result consumed by Marketplace. */
export type RegistryIdentityResolution = MarketplaceIdentityResolution;

// ---------------------------------------------------------------------------
// Registry entry (meta.json stored in platform.storage)
// ---------------------------------------------------------------------------

export type RegistryVisibility = 'public' | 'private';
export type RegistryTrust = 'trusted' | 'untrusted';
export type RegistryChannel = 'stable' | 'canary' | 'candidate';

export interface RegistryChannelPointer {
  channel: RegistryChannel;
  version: string;
  revision: number;
  updatedAt: string;
  updatedBy: string;
}

export interface PromoteChannelRequest {
  version: string;
  expectedRevision?: number;
  expectedIntegrity?: string;
}

export interface PromoteChannelResponse {
  handle: string;
  name: string;
  channel: RegistryChannel;
  version: string;
  revision: number;
  previousVersion?: string;
  updatedAt: string;
}

/** Server-derived publisher principal enforcing per-author handle ownership in Registry. */
export interface RegistryPublisherPrincipal {
  publisherId: string;
  handle: string;
  permissions: readonly string[];
}

/** Declarative archive-verifiable descriptor checked without executing publisher JS. */
export interface RegistryArchiveDescriptor {
  schemaVersion: 1;
  packageName: string;
  version: string;
  identity: string;
  primaryKind: EntityKind;
  permissions?: string[];
  commands?: string[];
}

export interface RegistryVersionEntry {
  version: string;
  publishedAt: string;
  /** SRI integrity hash of the tarball */
  integrity: string;
  /** Release channel assigned at publish time; absent only in legacy records (treated as 'stable'). */
  channel?: RegistryChannel;
  /** Visibility for this release; absent only in legacy records. */
  visibility?: RegistryVisibility;
  /** Metadata captured with this release; absent only in legacy records. */
  meta?: PackageMeta;
  /** Primary entity kind captured with this release; absent only in legacy records. */
  primaryKind?: EntityKind;
  /** Compressed tarball size in bytes, captured on publish. */
  sizeBytes?: number;
  /** Optional explicit release notes supplied at publish time. */
  releaseNotes?: string;
  /** Platform signature (present only for authorized official releases) */
  signature?: EntitySignature;
  /** Response-boundary derived signature status; never persisted in stored metadata. */
  signatureStatus?: 'verified' | 'unsigned' | 'invalid';
  yanked?: boolean;
  yankReason?: string;
  deprecated?: boolean;
  deprecateMessage?: string;
}

/** Response-boundary version history view keeping `stableVersion` distinct from highest SemVer. */
export interface RegistryVersionHistoryView {
  installedVersion?: string;
  stableVersion?: string;
  channels: Partial<Record<RegistryChannel, RegistryChannelPointer>>;
  versions: RegistryVersionEntry[];
  deprecated: boolean;
  deprecateMessage?: string;
}

export interface RegistryEntry {
  /** Package name (from package.json) */
  name: string;
  /** Author handle (e.g. "kirill") */
  authorHandle: string;
  /** Primary entity kind declared at publish time */
  primaryKind: EntityKind;
  /** Author namespaceId (from gateway auth) */
  authorNamespaceId: string;
  /** Visibility: public (listed in catalog) or private (allowlist only) */
  visibility: RegistryVisibility;
  /** Visibility attached to the legacy aggregate install counter when migrated. */
  legacyStatsVisibility?: RegistryVisibility;
  /** Trust level: trusted = signed by KB Labs Platform */
  trust: RegistryTrust;
  /** namespaceIds allowed to install (private packages) */
  allowlist: string[];
  /** All published versions */
  versions: RegistryVersionEntry[];
  /** Explicit channel pointers mapping each channel to an immutable published version. */
  channels?: Partial<Record<RegistryChannel, RegistryChannelPointer>>;
  /** Response-boundary stable channel version (strictly distinct from max SemVer). */
  stableVersion?: string;
  /** Whether the package is archived (deprecated) */
  deprecated: boolean;
  deprecateMessage?: string;
  /** Discoverable in catalog and search */
  featured: boolean;
  /** Badges (e.g. 'beta-contributor') */
  badges: string[];
  /** Tags for filtering */
  tags: string[];
  /** Metadata from latest version's package.json */
  meta: PackageMeta;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Publish request / response
// ---------------------------------------------------------------------------

export interface PublishRequest {
  /** package.json metadata */
  meta: PackageMeta;
  visibility: RegistryVisibility;
  /** Primary entity kind (plugin, adapter, studio-widget, …) */
  primaryKind: EntityKind;
  /** Target release channel (defaults to 'stable'). */
  channel?: RegistryChannel;
  /** Optional explicit release notes supplied via `--notes`. */
  releaseNotes?: string;
  /** Optional declarative archive descriptor cross-checked against `kb.registry.json` and `package.json`. */
  descriptor?: RegistryArchiveDescriptor;
}

export interface PublishResponse {
  handle: string;
  name: string;
  version: string;
  channel?: RegistryChannel;
  visibility: RegistryVisibility;
  trust: RegistryTrust;
  signature?: EntitySignature;
  installCommand: string;
  pageUrl?: string;
}

// ---------------------------------------------------------------------------
// Share token
// ---------------------------------------------------------------------------

export interface ShareToken {
  token: string;
  pkg: string;
  expiresAt: string;
}

// ---------------------------------------------------------------------------
// Package listing (public catalog)
// ---------------------------------------------------------------------------

export interface RegistryPackageSummary {
  handle: string;
  name: string;
  fullName: string;
  identity?: string;
  version: string;
  /** Stable channel pointer version, strictly distinct from highest SemVer. */
  stableVersion?: string;
  /** Accessible non-yanked channel pointers. */
  channels?: Partial<Record<RegistryChannel, RegistryChannelPointer>>;
  deprecated?: boolean;
  deprecateMessage?: string;
  description?: string;
  author?: PackageAuthor | string;
  keywords?: string[];
  primaryKind: EntityKind;
  featured: boolean;
  badges: string[];
  trust: RegistryTrust;
  installs: number;
  publishedAt: string;
}

// ---------------------------------------------------------------------------
// Registry config (from kb.config.json)
// ---------------------------------------------------------------------------

export interface RegistryConfig {
  url: string;
  publishKey?: string;
  /** Embedded Ed25519 public key for signature verification (bundled at build time) */
  signingPublicKey?: string;
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

export interface PackageStats {
  installs: number;
}

// ---------------------------------------------------------------------------
// Error codes
// ---------------------------------------------------------------------------

export type RegistryErrorCode =
  | 'PACKAGE_NOT_FOUND'
  | 'VERSION_NOT_FOUND'
  | 'VERSION_ALREADY_EXISTS'
  | 'VERSION_YANKED'
  | 'PACKAGE_DEPRECATED'
  | 'ACCESS_DENIED'
  | 'OFFICIAL_NAMESPACE_FORBIDDEN'
  | 'PUBLISHER_PERMISSION_REQUIRED'
  | 'CHANNEL_REVISION_CONFLICT'
  | 'INTEGRITY_MISMATCH'
  | 'INVALID_CHANNEL'
  | 'INVALID_METADATA'
  | 'ARCHIVE_INVALID'
  | 'HANDLE_NOT_FOUND'
  | 'SIGNATURE_INVALID'
  | 'TARBALL_TOO_LARGE'
  | (string & {});
