/**
 * RegistryService — stores and retrieves packages using platform.storage + platform.cache.
 * No direct filesystem or DB dependencies — swap adapters in kb.config.json.
 */

import { createHash, createPublicKey, randomBytes, sign as cryptoSign, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import semver from 'semver';
import type { IStorage, ICache, ILogger } from '@kb-labs/core-platform';
import {
  validateTriggerTemplates,
  type RegistryEntry,
  type RegistryVersionEntry,
  type RegistryVersionHistoryView,
  type RegistryChannel,
  type RegistryChannelPointer,
  type PromoteChannelRequest,
  type PromoteChannelResponse,
  type PackageMeta,
  type PublishRequest,
  type PublishResponse,
  type RegistryPackageSummary,
  type PackageStats,
  type ShareToken,
  type RegistryIdentityResolution,
  type MarketplaceOutboxRecord,
} from '@kb-labs/marketplace-registry-contracts';
import type { EntitySignature } from '@kb-labs/plugin-contracts';
import { inspectRegistryArchive } from './archive-inspector.js';
import {
  MarketplaceOutboxStore,
  type OutboxDrainOptions,
  type OutboxDrainResult,
  type OutboxRecordWithRetry,
  type StagedOutboxConfirmation,
  type StagedOutboxReconcileResult,
} from './outbox-store.js';

const STORAGE_PREFIX = 'marketplace-registry';
const CACHE_TTL_META = 5 * 60 * 1000;
const CACHE_TTL_SEARCH = 60 * 1000;
const CACHE_TTL_SHARE_DEFAULT = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_TARBALL_SIZE = 50 * 1024 * 1024; // 50 MB (official ceiling)

/**
 * Concrete anti-spam, quota, and rate-limit configuration for RegistryService.
 * Authorized `officialPublisherNamespaces` are exempt from community rate limits
 * and small community quotas so multi-plugin `@kb-labs/*` release waves never self-throttle.
 */
export interface RegistryLimitsConfig {
  readonly maxTarballBytes: number;
  readonly maxOfficialTarballBytes: number;
  readonly maxUncompressedBytes: number;
  readonly maxArchiveEntries: number;
  readonly maxPackagesPerAuthor: number;
  readonly maxVersionsPerPackage: number;
  readonly maxTotalBytesPerAuthor: number;
  readonly maxTotalRegistryBytes: number;
  readonly maxPublishesPerAuthorPerHour: number;
  readonly maxPublishesPerAuthorPerDay: number;
  readonly maxGlobalPublishesPerHour: number;
  readonly publishSuspended: boolean | (() => boolean);
}

export const DEFAULT_REGISTRY_LIMITS: RegistryLimitsConfig = Object.freeze({
  maxTarballBytes: 15 * 1024 * 1024, // 15 MB community compressed cap
  maxOfficialTarballBytes: MAX_TARBALL_SIZE, // 50 MB official compressed cap
  maxUncompressedBytes: 64 * 1024 * 1024, // 64 MB community uncompressed cap
  maxArchiveEntries: 2_000, // 2,000 community archive entries
  maxPackagesPerAuthor: 25,
  maxVersionsPerPackage: 100,
  maxTotalBytesPerAuthor: 200 * 1024 * 1024, // 200 MB per community author
  maxTotalRegistryBytes: 5 * 1024 * 1024 * 1024, // 5 GB global community cap
  maxPublishesPerAuthorPerHour: 10,
  maxPublishesPerAuthorPerDay: 30,
  maxGlobalPublishesPerHour: 100,
  publishSuspended: false,
});
const SHARE_TOKEN_PATTERN = /^kbrt_(?:[a-f0-9]{32}|[A-Za-z0-9_-]{43})$/;
const SHARE_TOKEN_DIGEST_PREFIX = 'sha256:';
const MAX_PACKAGE_CACHE_ALIASES = 4096;
const MAX_COMMITTED_PROMOTIONS_PER_CHANNEL = 50;
const MAX_COMMITTED_PROMOTIONS_TOTAL = 100;
const WRITE_LOCK_TTL_MS = 30_000;
const WRITE_LOCK_TIMEOUT_MS = 10_000;
const WRITE_LOCK_POLL_INTERVAL_MS = 20;
const WRITE_LOCK_SAFETY_MARGIN_MS = 2_000;
const WRITE_LOCK_RENEW_THRESHOLD_MS = 10_000;
const CANONICAL_AUTHOR_HANDLE = /^[a-z0-9-]{2,32}$/;

interface CommittedChannelPromotion {
  channel: RegistryChannel;
  revision: number;
  version: string;
  integrity: string;
  updatedBy?: string;
  updatedAt?: string;
}

function createChannelCasUnsupportedError(): Error {
  return Object.assign(
    new Error(
      'Storage adapter does not support atomic writeIfNotExists required for CAS channel promotion.',
    ),
    {
      code: 'CHANNEL_CAS_UNSUPPORTED',
      statusCode: 501,
      hint: 'Configure a storage adapter that implements atomic writeIfNotExists (e.g. @kb-labs/adapters-fs, @kb-labs/adapters-s3, or InMemoryStorage).',
    },
  );
}

interface PromotionMarker {
  channel: RegistryChannel;
  revision: number;
  version: string;
  integrity: string;
  updatedAt: string;
  updatedBy: string;
  writeFenceToken?: number;
  writerOwner?: string;
}

const PROMOTION_MARKER_PATH_RE = /\/promotions\/(stable|canary|candidate)\/rev-(\d+)\.json$/;

function promotionIdempotencyKey(
  packageId: string,
  version: string,
  channel: RegistryChannel,
  revision: number,
): string {
  return `promote:${packageId}@${version}:${channel}:rev${revision}`;
}

function parsePromotionMarkerPath(
  markerPath: string,
): { handle: string; name: string; packageId: string; channel: RegistryChannel; revision: number } | null {
  const packagesPrefix = `${STORAGE_PREFIX}/packages/`;
  if (!markerPath.startsWith(packagesPrefix)) { return null; }
  const match = PROMOTION_MARKER_PATH_RE.exec(markerPath);
  if (!match) { return null; }
  const channel = match[1] as RegistryChannel;
  const revision = Number(match[2]);
  if (!VALID_CHANNELS.has(channel) || !Number.isInteger(revision) || revision < 1) { return null; }
  const packageId = markerPath.slice(packagesPrefix.length, match.index);
  const slash = packageId.indexOf('/');
  if (slash <= 0 || slash === packageId.length - 1) { return null; }
  const handle = packageId.slice(0, slash);
  const name = packageId.slice(slash + 1);
  return { handle, name, packageId, channel, revision };
}

type StoredRegistryEntry = RegistryEntry & {
  committedPromotions?: CommittedChannelPromotion[];
  _writeFenceToken?: number;
  legacyAuthorNamespaceId?: string;
};

interface HandleOwnerRecord {
  handle: string;
  publisherId: string;
  createdAt: string;
  migratedFromNamespaceId?: string;
}

interface WriteLockEntry {
  owner: string;
  expiresAtMs: number;
}

interface WriteLockContext {
  lockKey: string;
  owner: string;
}

interface SaveEntryFence {
  writeLock: WriteLockContext;
  expectedWriteFenceToken?: number;
  expectedChannelRevision?: {
    channel: RegistryChannel;
    revision: number;
  };
  promotionMarker?: {
    channel: RegistryChannel;
    nextRevision: number;
    version: string;
    integrity: string;
    updatedAt: string;
    updatedBy: string;
  };
}

// Serializes concurrent write critical sections per (IStorage instance, lockKey)
// within a single process so multiple RegistryService instances sharing the same
// storage cannot race even when backed by a non-atomic cache (e.g. InMemoryCache).
const STORAGE_WRITE_LOCKS = new WeakMap<IStorage, Map<string, Promise<void>>>();

async function withStorageWriteLock<T>(
  storage: IStorage,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  let locks = STORAGE_WRITE_LOCKS.get(storage);
  if (!locks) {
    locks = new Map<string, Promise<void>>();
    STORAGE_WRITE_LOCKS.set(storage, locks);
  }

  const previous = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  locks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  }
}

function appendCommittedPromotion(
  existing: readonly CommittedChannelPromotion[] | undefined,
  promotion: CommittedChannelPromotion,
): CommittedChannelPromotion[] {
  const deduped = (existing ?? []).filter(
    (item) => !(item.channel === promotion.channel && item.revision === promotion.revision),
  );
  const next = [...deduped, promotion];
  const countsByChannel = new Map<RegistryChannel, number>();
  const keptReversed: CommittedChannelPromotion[] = [];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const item = next[i]!;
    const count = countsByChannel.get(item.channel) ?? 0;
    if (count >= MAX_COMMITTED_PROMOTIONS_PER_CHANNEL) {
      continue;
    }
    countsByChannel.set(item.channel, count + 1);
    keptReversed.push(item);
    if (keptReversed.length >= MAX_COMMITTED_PROMOTIONS_TOTAL) {
      break;
    }
  }
  return keptReversed.reverse();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
const CANONICAL_PACKAGE_PART = /^[a-z0-9][a-z0-9._-]*$/;
const SAFE_LEGACY_PATH_PART = /^[A-Za-z0-9._-]+$/;
const SEMVER_IDENTIFIER = '(?:0|[1-9]\\d*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const SEMVER_VERSION = new RegExp(`^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-(${SEMVER_IDENTIFIER}(?:\\.${SEMVER_IDENTIFIER})*))?(?:\\+([0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*))?$`);
const DEFAULT_OFFICIAL_NAMESPACES = ['kb-labs', '@kb-labs'] as const;
const VALID_CHANNELS = new Set<RegistryChannel>(['stable', 'canary', 'candidate']);

function normalizeOfficialNamespaces(raw?: readonly string[]): { handles: Set<string>; scopes: Set<string> } {
  const handles = new Set<string>();
  const scopes = new Set<string>();
  for (const item of raw ?? DEFAULT_OFFICIAL_NAMESPACES) {
    const normalized = item.trim().toLowerCase();
    if (!normalized) { continue; }
    const bare = normalized.startsWith('@') ? normalized.slice(1) : normalized;
    if (!bare) { continue; }
    handles.add(bare);
    scopes.add(`@${bare}`);
  }
  return { handles, scopes };
}

function rejectInvalidChannel(message: string, hint?: string): never {
  throw Object.assign(new Error(message), {
    code: 'INVALID_CHANNEL',
    statusCode: 422,
    ...(hint ? { hint } : {}),
  });
}

function validateChannel(channel: unknown): asserts channel is RegistryChannel {
  if (typeof channel !== 'string' || !VALID_CHANNELS.has(channel as RegistryChannel)) {
    rejectInvalidChannel(
      `Invalid release channel '${String(channel)}'`,
      "Use one of: 'stable', 'canary', 'candidate'.",
    );
  }
}

function hasStableVersion(entry: RegistryEntry): boolean {
  return Boolean(entry.channels?.stable) || entry.versions.some(version => (version.channel ?? 'stable') === 'stable');
}

function versionMatchesChannel(entry: RegistryEntry, version: RegistryVersionEntry, channel: RegistryChannel): boolean {
  if (entry.channels?.[channel]?.version === version.version) {
    return true;
  }
  return (version.channel ?? 'stable') === channel;
}

function selectChannelVersion(
  entry: RegistryEntry,
  versions: RegistryVersionEntry[],
  channel: RegistryChannel = 'stable',
): RegistryVersionEntry | undefined {
  const pointer = entry.channels?.[channel];
  if (pointer) {
    const pointed = versions.find(version => version.version === pointer.version);
    if (pointed) { return pointed; }
  }
  return versions.filter(version => (version.channel ?? 'stable') === channel).at(-1);
}

/**
 * Resolve the stable channel version strictly distinct from max SemVer.
 * When an explicit `channels.stable` pointer exists, only that version counts
 * (returning `undefined` if inaccessible or yanked). For legacy records without
 * an explicit pointer, pick the highest non-yanked, non-prerelease `stable` version.
 */
function resolveStableVersion(
  entry: RegistryEntry,
  accessibleVersions: readonly RegistryVersionEntry[],
): string | undefined {
  const pointer = entry.channels?.stable;
  if (pointer) {
    const target = accessibleVersions.find(v => v.version === pointer.version);
    return target && !target.yanked ? target.version : undefined;
  }
  const legacyStable = sortVersionsDescSemver(
    accessibleVersions.filter(v => !v.yanked && (v.channel ?? 'stable') === 'stable' && !semver.prerelease(v.version)),
  );
  return legacyStable[0]?.version;
}

/** Return a new array sorted descending by SemVer without mutating the source array. */
function sortVersionsDescSemver<T extends { version: string; publishedAt: string }>(versions: readonly T[]): T[] {
  return [...versions].sort((a, b) => {
    const aValid = semver.valid(a.version, { loose: false });
    const bValid = semver.valid(b.version, { loose: false });
    if (aValid && bValid) {
      const cmp = semver.rcompare(aValid, bValid);
      if (cmp !== 0) { return cmp; }
    } else if (aValid !== bValid) {
      return aValid ? -1 : 1;
    }
    return b.publishedAt.localeCompare(a.publishedAt);
  });
}

function verifyVersionSignature(
  entry: RegistryEntry,
  version: RegistryVersionEntry,
  signingPublicKey: KeyObject | null,
): 'verified' | 'unsigned' | 'invalid' {
  if (!version.signature) {
    return 'unsigned';
  }
  if (!signingPublicKey || version.signature.algorithm !== 'ed25519' || typeof version.signature.value !== 'string') {
    return 'invalid';
  }
  try {
    const payload = Buffer.from(JSON.stringify({ integrity: version.integrity, pkg: `${entry.authorHandle}/${entry.name}@${version.version}` }));
    const sigBytes = Buffer.from(version.signature.value, 'base64');
    return cryptoVerify(null, payload, signingPublicKey, sigBytes) ? 'verified' : 'invalid';
  } catch {
    return 'invalid';
  }
}

function projectVersionEntry(
  entry: RegistryEntry,
  version: RegistryVersionEntry,
  signingPublicKey: KeyObject | null,
): RegistryVersionEntry {
  return {
    ...version,
    channel: version.channel ?? 'stable',
    signatureStatus: verifyVersionSignature(entry, version, signingPublicKey),
  };
}

function shortIdentity(identity: string): string {
  return identity.slice(identity.lastIndexOf('/') + 1);
}

function versionIdentity(entry: RegistryEntry, version: RegistryVersionEntry): string | undefined {
  const identity = version.meta?.identity ?? entry.meta?.identity;
  return typeof identity === 'string' ? identity : undefined;
}

function canonicalIdentityNamespace(identity: string): string | undefined {
  const separator = identity.indexOf('/');
  if (!identity.startsWith('@') || separator <= 1 || separator === identity.length - 1) { return undefined; }
  return identity.slice(0, separator);
}

function identityHandle(identity: string): string | undefined {
  const separator = identity.indexOf('/');
  if (identity.startsWith('@') || separator <= 0 || separator === identity.length - 1) { return undefined; }
  return identity.slice(0, separator);
}

function rejectPublishAddress(field: string): never {
  throw Object.assign(new Error(`Registry publish has an invalid ${field}`), { code: 'INVALID_MANIFEST' });
}

function rejectInvalidMetadata(message: string): never {
  throw Object.assign(new Error(message), { code: 'INVALID_METADATA' });
}

const MAX_RELEASE_NOTES_LENGTH = 16_384;
const MAX_META_DESCRIPTION_LENGTH = 2000;
const MAX_META_README_LENGTH = 256_000;
const MAX_META_KEYWORDS_COUNT = 32;
const MAX_META_KEYWORD_LENGTH = 64;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateMetaFieldValues(meta: Record<string, unknown>): void {
  if (meta.description !== undefined) {
    if (typeof meta.description !== 'string' || meta.description.length > MAX_META_DESCRIPTION_LENGTH) {
      rejectInvalidMetadata(`Metadata field description must be a string <= ${MAX_META_DESCRIPTION_LENGTH} chars`);
    }
  }
  if (meta.readme !== undefined) {
    if (typeof meta.readme !== 'string' || meta.readme.length > MAX_META_README_LENGTH) {
      rejectInvalidMetadata(`Metadata field readme must be a string <= ${MAX_META_README_LENGTH} chars`);
    }
  }
  if (meta.keywords !== undefined) {
    if (!Array.isArray(meta.keywords) || meta.keywords.length > MAX_META_KEYWORDS_COUNT) {
      rejectInvalidMetadata(`Metadata field keywords must be an array of <= ${MAX_META_KEYWORDS_COUNT} strings`);
    }
    for (const kw of meta.keywords) {
      if (typeof kw !== 'string' || kw.length > MAX_META_KEYWORD_LENGTH) {
        rejectInvalidMetadata(`Each keyword must be a string <= ${MAX_META_KEYWORD_LENGTH} chars`);
      }
    }
  }
}

function validatePublishRequest(req: unknown): asserts req is PublishRequest {
  if (!isPlainObject(req)) {
    rejectInvalidMetadata('Publish request must be a JSON object');
  }
  if (req.visibility !== 'public' && req.visibility !== 'private') {
    rejectInvalidMetadata("Publish visibility must be 'public' or 'private'");
  }
  if (!isPlainObject(req.meta)) {
    rejectInvalidMetadata('Publish request meta must be a JSON object');
  }
  if (req.channel !== undefined) {
    validateChannel(req.channel);
  }
  if (req.releaseNotes !== undefined) {
    if (typeof req.releaseNotes !== 'string' || req.releaseNotes.length > MAX_RELEASE_NOTES_LENGTH) {
      rejectInvalidMetadata(`releaseNotes must be a string <= ${MAX_RELEASE_NOTES_LENGTH} chars`);
    }
  }
  if (req.meta.identity !== undefined && typeof req.meta.identity !== 'string') {
    rejectInvalidMetadata('Metadata field identity must be a string');
  }
  validateMetaFieldValues(req.meta);
  if (req.meta.triggerTemplates !== undefined) {
    const templateValidation = validateTriggerTemplates(req.meta.triggerTemplates);
    if (!templateValidation.ok) {
      rejectInvalidMetadata(templateValidation.error);
    }
  }
}

function isSafeLegacyHandle(handle: string): boolean {
  return SAFE_LEGACY_PATH_PART.test(handle) && handle !== '.' && handle !== '..';
}

function isSafeLegacyPackageName(name: string): boolean {
  if (name.includes('\\') || name.includes('%') || name.includes('\0')) { return false; }
  const parts = name.startsWith('@') ? name.slice(1).split('/') : name.split('/');
  if (parts.length !== (name.startsWith('@') ? 2 : 1)) { return false; }
  return parts.every(part => SAFE_LEGACY_PATH_PART.test(part) && part !== '.' && part !== '..');
}

function isCanonicalPackageName(name: string): boolean {
  const scoped = name.startsWith('@');
  const parts = scoped ? name.slice(1).split('/') : name.split('/');
  if (parts.length !== (scoped ? 2 : 1)) { return false; }
  return parts.every(part => CANONICAL_PACKAGE_PART.test(part));
}

const ALLOWED_META_UPDATE_KEYS = new Set([
  'description',
  'readme',
  'keywords',
  'homepage',
  'repository',
  'license',
  'author',
]);

function validateReadAddress(handle: string, name: string, version?: string): void {
  if (typeof handle !== 'string' || !isSafeLegacyHandle(handle)) { rejectPublishAddress('author handle'); }
  if (typeof name !== 'string' || !isSafeLegacyPackageName(name)) { rejectPublishAddress('package name'); }
  if (version !== undefined && (typeof version !== 'string' || !SEMVER_VERSION.test(version) || !semver.valid(version, { loose: false }))) {
    rejectPublishAddress('SemVer version');
  }
}

function buildPackageDownloadUrl(baseUrl: string, authorHandle: string, name: string, version: string): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  const apiPrefix = normalized.endsWith('/api/v1/registry') || normalized.endsWith('/api/v1') ? '' : '/api/v1';
  return `${normalized}${apiPrefix}/packages/${authorHandle}/${encodeURIComponent(name)}/${version}/tarball`;
}

function validatePublishAddress(handle: string, name: string, version: string): void {
  validateReadAddress(handle, name, version);
}

export interface RegistryServiceOptions {
  storage: IStorage;
  cache: ICache;
  logger: ILogger;
  /** Base URL of the registry (for share links and pageUrl in responses) */
  baseUrl: string;
  /** Ed25519 private key (PEM) for signing authorized official packages. Absent = no signing. */
  signingPrivateKey?: string;
  /**
   * Reserved official namespaces (handles or scoped prefixes, e.g. 'kb-labs', '@kb-labs').
   * Defaults to ['kb-labs', '@kb-labs'].
   */
  officialNamespaces?: readonly string[];
  /**
   * Authenticated Gateway namespaceIds authorized to publish under reserved official
   * namespaces and receive official Ed25519 signatures.
   * Defaults to [] (fail closed).
   */
  officialPublisherNamespaces?: readonly string[];
  /** Site URL for marketplace pages (e.g. https://kblabs.ru) */
  siteUrl?: string;
  /** Optional anti-spam, quota, and rate-limit overrides for community publishes. */
  limits?: Partial<RegistryLimitsConfig>;
}

export interface RegistryReadAccess {
  namespaceId: string | null;
  shareToken?: { pkg: string } | null;
}

export class RegistryService {
  private readonly storage: IStorage;
  private readonly cache: ICache;
  private readonly log: ILogger;
  private readonly baseUrl: string;
  private readonly signingPrivateKey?: string;
  private readonly signingPublicKey: KeyObject | null;
  private readonly officialHandles: Set<string>;
  private readonly officialScopes: Set<string>;
  private readonly officialPublisherNamespaces: Set<string>;
  private readonly siteUrl?: string;
  private readonly limits: RegistryLimitsConfig;
  private readonly publishTails = new Map<string, Promise<void>>();
  private readonly rateLimitTails = new Map<string, Promise<void>>();
  private readonly packageCacheKeys = new Map<string, string>();
  private readonly outbox: MarketplaceOutboxStore;

  constructor(opts: RegistryServiceOptions) {
    this.storage = opts.storage;
    this.cache = opts.cache;
    this.log = opts.logger;
    this.baseUrl = opts.baseUrl;
    this.signingPrivateKey = opts.signingPrivateKey;
    this.signingPublicKey = opts.signingPrivateKey
      ? (() => {
        try { return createPublicKey(opts.signingPrivateKey); } catch { return null; }
      })()
      : null;
    const official = normalizeOfficialNamespaces(opts.officialNamespaces);
    this.officialHandles = official.handles;
    this.officialScopes = official.scopes;
    this.officialPublisherNamespaces = new Set(
      (opts.officialPublisherNamespaces ?? []).map(ns => ns.trim()).filter(Boolean),
    );
    this.siteUrl = opts.siteUrl;
    this.limits = {
      ...DEFAULT_REGISTRY_LIMITS,
      ...opts.limits,
    };
    this.outbox = new MarketplaceOutboxStore({
      storage: this.storage,
      cache: this.cache,
      storagePrefix: STORAGE_PREFIX,
      logger: this.log,
    });
  }

  /** Exposed for API-layer mutation rate-limiter exemption checks. */
  isOfficialPublisherNamespace(publisherId: string): boolean {
    return this.isOfficialPublisher(publisherId);
  }

  private isPublishSuspended(): boolean {
    return typeof this.limits.publishSuspended === 'function'
      ? this.limits.publishSuspended()
      : this.limits.publishSuspended;
  }

  private async incrementRateLimitWindow(
    key: string,
    max: number,
    windowMs: number,
    nowMs: number,
  ): Promise<{ allowed: boolean; retryAfter: number }> {
    const previous = this.rateLimitTails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    const queuedTail = previous.then(() => tail);
    this.rateLimitTails.set(key, queuedTail);

    await previous;
    try {
      const current = await this.cache.get<number>(key);
      const count = typeof current === 'number' && Number.isFinite(current) ? current : 0;
      const elapsedInWindow = nowMs % windowMs;
      const retryAfter = Math.max(1, Math.ceil((windowMs - elapsedInWindow) / 1000));
      if (count >= max) {
        return { allowed: false, retryAfter };
      }
      await this.cache.set(key, count + 1, windowMs);
      return { allowed: true, retryAfter };
    } finally {
      release();
      if (this.rateLimitTails.get(key) === queuedTail) {
        this.rateLimitTails.delete(key);
      }
    }
  }

  private async enforceCommunityPublishRateLimits(authorNamespaceId: string): Promise<void> {
    const nowMs = Date.now();
    const hourMs = 3_600_000;
    const dayMs = 86_400_000;
    const hourBucket = Math.floor(nowMs / hourMs);
    const dayBucket = Math.floor(nowMs / dayMs);

    const checks: Array<{ key: string; max: number; windowMs: number; label: string }> = [
      {
        key: `registry:rl:publish:author-hour:${authorNamespaceId}:${hourBucket}`,
        max: this.limits.maxPublishesPerAuthorPerHour,
        windowMs: hourMs,
        label: `author hourly limit (${this.limits.maxPublishesPerAuthorPerHour}/hour)`,
      },
      {
        key: `registry:rl:publish:author-day:${authorNamespaceId}:${dayBucket}`,
        max: this.limits.maxPublishesPerAuthorPerDay,
        windowMs: dayMs,
        label: `author daily limit (${this.limits.maxPublishesPerAuthorPerDay}/day)`,
      },
      {
        key: `registry:rl:publish:global-hour:${hourBucket}`,
        max: this.limits.maxGlobalPublishesPerHour,
        windowMs: hourMs,
        label: `global hourly publish limit (${this.limits.maxGlobalPublishesPerHour}/hour)`,
      },
    ];

    for (const check of checks) {
      if (check.max <= 0) {
        continue;
      }
      const res = await this.incrementRateLimitWindow(check.key, check.max, check.windowMs, nowMs);
      if (!res.allowed) {
        throw Object.assign(
          new Error(`Publish rate limit exceeded: ${check.label}.`),
          {
            code: 'RATE_LIMITED',
            statusCode: 429,
            retryAfter: res.retryAfter,
            hint: `Wait ${res.retryAfter}s before publishing again.`,
          },
        );
      }
    }
  }

  private async enforceCommunityQuotas(
    authorNamespaceId: string,
    existing: StoredRegistryEntry | null,
    incomingBytes: number,
  ): Promise<void> {
    if (existing && existing.versions.length >= this.limits.maxVersionsPerPackage) {
      throw Object.assign(
        new Error(
          `Package ${existing.authorHandle}/${existing.name} reached the maximum version limit (${this.limits.maxVersionsPerPackage}).`,
        ),
        {
          code: 'QUOTA_EXCEEDED',
          statusCode: 422,
          hint: 'Publish under a new package or contact the Registry operator to request a higher quota.',
        },
      );
    }

    const entries = await this.loadResolveEntries();
    let authorPackageCount = 0;
    let authorBytes = 0;
    let globalCommunityBytes = 0;

    for (const entry of entries) {
      if (this.isOfficialPublisher(entry.authorNamespaceId) || entry.trust === 'trusted') {
        continue;
      }
      const entryBytes = entry.versions.reduce((sum, v) => sum + (v.sizeBytes ?? 0), 0);
      globalCommunityBytes += entryBytes;
      if (entry.authorNamespaceId === authorNamespaceId) {
        authorPackageCount += 1;
        authorBytes += entryBytes;
      }
    }

    if (!existing && authorPackageCount >= this.limits.maxPackagesPerAuthor) {
      throw Object.assign(
        new Error(
          `Author reached the maximum package limit (${this.limits.maxPackagesPerAuthor} packages).`,
        ),
        {
          code: 'QUOTA_EXCEEDED',
          statusCode: 422,
          hint: 'Update existing packages instead of creating new ones, or contact the Registry operator to request a higher quota.',
        },
      );
    }

    if (authorBytes + incomingBytes > this.limits.maxTotalBytesPerAuthor) {
      throw Object.assign(
        new Error(
          `Author storage quota exceeded (${this.limits.maxTotalBytesPerAuthor} bytes max across all versions).`,
        ),
        {
          code: 'QUOTA_EXCEEDED',
          statusCode: 422,
          hint: 'Reduce tarball size or contact the Registry operator to request a higher storage quota.',
        },
      );
    }

    if (globalCommunityBytes + incomingBytes > this.limits.maxTotalRegistryBytes) {
      throw Object.assign(
        new Error(
          `Registry community storage capacity exceeded (${this.limits.maxTotalRegistryBytes} bytes max).`,
        ),
        {
          code: 'REGISTRY_CAPACITY_EXCEEDED',
          statusCode: 507,
          hint: 'Publishing is temporarily paused while Registry storage capacity is expanded.',
        },
      );
    }
  }

  private isReservedOfficialTarget(authorHandle: string, name: string, identity?: string): boolean {
    if (this.officialHandles.has(authorHandle.toLowerCase())) { return true; }
    const pkgScope = canonicalIdentityNamespace(name)?.toLowerCase();
    if (pkgScope && this.officialScopes.has(pkgScope)) { return true; }
    if (typeof identity !== 'string' || !identity) { return false; }
    const idScope = canonicalIdentityNamespace(identity)?.toLowerCase();
    if (idScope && this.officialScopes.has(idScope)) { return true; }
    const idHandle = identityHandle(identity)?.toLowerCase();
    if (idHandle && this.officialHandles.has(idHandle)) { return true; }
    return this.officialHandles.has(identity.toLowerCase());
  }

  private isOfficialPublisher(authorNamespaceId: string): boolean {
    return authorNamespaceId.length > 0 && this.officialPublisherNamespaces.has(authorNamespaceId);
  }

  private async withHandleLock<T>(authorHandle: string, fn: () => Promise<T>): Promise<T> {
    // Safe publish path segments are ASCII, so folding case on the handle alone
    // serializes concurrent handle ownership checks and channel updates.
    const key = authorHandle.toLowerCase();
    const previous = this.publishTails.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    const queuedTail = previous.then(() => tail);
    this.publishTails.set(key, queuedTail);

    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.publishTails.get(key) === queuedTail) {
        this.publishTails.delete(key);
      }
    }
  }

  private async withDistributedWriteLock<T>(
    authorHandle: string,
    name: string,
    fn: (lock: WriteLockContext) => Promise<T>,
  ): Promise<T> {
    const lockKey = `registry:write-lock:${authorHandle}/${name}`;
    return withStorageWriteLock(this.storage, lockKey, async () => {
      const owner = randomBytes(16).toString('hex');
      const deadline = Date.now() + WRITE_LOCK_TIMEOUT_MS;
      let acquired = false;

      while (!acquired) {
        const entry: WriteLockEntry = {
          owner,
          expiresAtMs: Date.now() + WRITE_LOCK_TTL_MS,
        };
        acquired = await this.cache.setIfNotExists(lockKey, entry, WRITE_LOCK_TTL_MS);
        if (acquired) {
          break;
        }
        if (Date.now() >= deadline) {
          throw Object.assign(
            new Error(`Timed out acquiring write lock for ${authorHandle}/${name}`),
            {
              code: 'REGISTRY_WRITE_LOCK_TIMEOUT',
              statusCode: 409,
              hint: 'Retry the operation after the concurrent write finishes.',
            },
          );
        }
        await sleep(WRITE_LOCK_POLL_INTERVAL_MS);
      }

      try {
        return await fn({ lockKey, owner });
      } finally {
        // ICache lacks atomic compare-and-delete; only delete when we still own
        // the lock with comfortable safety margin remaining, otherwise let TTL expire.
        try {
          const current = await this.cache.get<WriteLockEntry>(lockKey);
          if (
            current &&
            current.owner === owner &&
            current.expiresAtMs - Date.now() > WRITE_LOCK_SAFETY_MARGIN_MS
          ) {
            await this.cache.delete(lockKey);
          }
        } catch (err) {
          this.log.warn('Failed to release registry write lock', {
            lockKey,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    });
  }

  private async assertWriteLockHeld(
    lockKey: string,
    owner: string,
    nowMs: number = Date.now(),
  ): Promise<void> {
    const current = await this.cache.get<WriteLockEntry>(lockKey);
    const remainingMs = current ? current.expiresAtMs - nowMs : 0;
    if (!current || current.owner !== owner || remainingMs <= WRITE_LOCK_SAFETY_MARGIN_MS) {
      throw Object.assign(
        new Error(`Write lock lost or near expiry for ${lockKey}`),
        {
          code: 'REGISTRY_WRITE_LOCK_LOST',
          statusCode: 409,
          hint: 'Retry the operation because the distributed write lock expired or was acquired by another replica.',
        },
      );
    }
    if (remainingMs < WRITE_LOCK_RENEW_THRESHOLD_MS) {
      await this.cache.set(
        lockKey,
        { owner, expiresAtMs: nowMs + WRITE_LOCK_TTL_MS } satisfies WriteLockEntry,
        WRITE_LOCK_TTL_MS,
      );
    }
  }

  // ── Publish ────────────────────────────────────────────────────────────────

  async publish(
    tarball: Buffer,
    req: PublishRequest,
    authorHandle: string,
    authorNamespaceId: string,
    options?: { officialPublisherAuthorized?: boolean },
  ): Promise<PublishResponse> {
    validatePublishRequest(req);
    const { name, version } = req.meta;
    validatePublishAddress(authorHandle, name, version);
    if (!CANONICAL_AUTHOR_HANDLE.test(authorHandle)) {
      rejectPublishAddress('author handle');
    }
    const isOfficialTarget = this.isReservedOfficialTarget(authorHandle, name, req.meta.identity);
    const isOfficialPublisher = Boolean(options?.officialPublisherAuthorized) || this.isOfficialPublisher(authorNamespaceId);
    if (!isOfficialPublisher && this.isPublishSuspended()) {
      throw Object.assign(
        new Error('Community publishing is temporarily suspended.'),
        {
          code: 'REGISTRY_PUBLISH_SUSPENDED',
          statusCode: 503,
          hint: 'Community publishing is temporarily suspended; downloads and existing packages remain available.',
        },
      );
    }
    const maxCompressedBytes = isOfficialPublisher
      ? this.limits.maxOfficialTarballBytes
      : this.limits.maxTarballBytes;
    if (tarball.length > maxCompressedBytes) {
      throw Object.assign(
        new Error(`Tarball exceeds ${maxCompressedBytes} bytes limit.`),
        {
          code: 'TARBALL_TOO_LARGE',
          statusCode: 422,
          hint: 'Exclude unnecessary artifacts or reduce package size before publishing again.',
        },
      );
    }
    if (isOfficialTarget && !isOfficialPublisher) {
      throw Object.assign(
        new Error(
          `Namespace ${authorNamespaceId} is not authorized to publish to reserved official namespace (${authorHandle}/${name}, identity ${req.meta.identity ?? name}).`,
        ),
        {
          code: 'OFFICIAL_NAMESPACE_FORBIDDEN',
          statusCode: 403,
          hint: 'Use a non-official author handle and identity for third-party uploads, or publish with an authorized official publisher credential.',
        },
      );
    }
    const existing = await this.loadEntry(authorHandle, name);
    if (existing && existing.authorNamespaceId !== authorNamespaceId) {
      throw Object.assign(
        new Error(`Namespace ${authorNamespaceId} does not own ${authorHandle}/${name}`),
        { code: 'FORBIDDEN' },
      );
    }
    if (!existing && !isCanonicalPackageName(name)) {
      rejectPublishAddress('package name');
    }
    return this.withHandleLock(authorHandle, () =>
      this.withDistributedWriteLock(authorHandle, name, (writeLock) =>
        this.publishVersion(
          tarball,
          req,
          authorHandle,
          authorNamespaceId,
          isOfficialPublisher,
          isOfficialTarget && isOfficialPublisher,
          writeLock,
        ),
      ),
    );
  }

  private async publishVersion(
    tarball: Buffer,
    req: PublishRequest,
    authorHandle: string,
    authorNamespaceId: string,
    isOfficialPublisher: boolean,
    canSignOfficial: boolean,
    writeLock: WriteLockContext,
  ): Promise<PublishResponse> {
    const { meta, visibility, primaryKind } = req;
    const channel: RegistryChannel = req.channel ?? 'stable';
    const { name, version } = meta;

    const maxCompressedBytes = isOfficialPublisher
      ? this.limits.maxOfficialTarballBytes
      : this.limits.maxTarballBytes;
    if (tarball.length > maxCompressedBytes) {
      throw Object.assign(
        new Error(`Tarball exceeds ${maxCompressedBytes} bytes limit.`),
        {
          code: 'TARBALL_TOO_LARGE',
          statusCode: 422,
          hint: 'Exclude unnecessary artifacts or reduce package size before publishing again.',
        },
      );
    }

    const existing = await this.loadEntry(authorHandle, name);

    if (existing) {
      if (existing.authorNamespaceId !== authorNamespaceId) {
        throw Object.assign(
          new Error(`Namespace ${authorNamespaceId} does not own ${authorHandle}/${name}`),
          { code: 'FORBIDDEN' },
        );
      }
      if (existing.versions.some(v => v.version === version)) {
        throw Object.assign(
          new Error(`Version ${version} already exists. Versions are immutable.`),
          { code: 'VERSION_ALREADY_EXISTS' },
        );
      }
    } else {
      const persistedOwner = await this.loadHandleOwner(authorHandle);
      if (persistedOwner && persistedOwner.publisherId !== authorNamespaceId) {
        throw Object.assign(
          new Error(`Namespace ${authorNamespaceId} does not own handle ${authorHandle}`),
          { code: 'FORBIDDEN' },
        );
      }
    }

    // Layer 1 anti-spam: enforce rate limits & quotas BEFORE decompressing tarballs
    // (protects CPU/memory from gunzip spam) and BEFORE any storage write or handle claim.
    if (!isOfficialPublisher) {
      await this.enforceCommunityPublishRateLimits(authorNamespaceId);
      await this.enforceCommunityQuotas(authorNamespaceId, existing, tarball.length);
    }

    // P0.4: Bounded, strictly non-executing archive inspection BEFORE claiming handles
    // or writing any tarball, signature, or metadata blobs to storage.
    await inspectRegistryArchive(tarball, req, {
      limits: {
        maxCompressedBytes,
        maxUncompressedBytes: isOfficialPublisher ? 128 * 1024 * 1024 : this.limits.maxUncompressedBytes,
        maxEntries: isOfficialPublisher ? 5_000 : this.limits.maxArchiveEntries,
      },
    });

    if (existing) {
      await this.ensureHandleOwnerRecord(authorHandle, authorNamespaceId);
    } else {
      const persistedOwner = await this.loadHandleOwner(authorHandle);
      if (persistedOwner) {
        if (persistedOwner.publisherId !== authorNamespaceId) {
          throw Object.assign(
            new Error(`Namespace ${authorNamespaceId} does not own handle ${authorHandle}`),
            { code: 'FORBIDDEN' },
          );
        }
      } else {
        const entries = await this.loadResolveEntries();
        const handleOwner = entries.find(candidate => candidate.authorHandle.toLowerCase() === authorHandle.toLowerCase());
        if (handleOwner && handleOwner.authorNamespaceId !== authorNamespaceId) {
          await this.ensureHandleOwnerRecord(handleOwner.authorHandle, handleOwner.authorNamespaceId);
          throw Object.assign(
            new Error(`Namespace ${authorNamespaceId} does not own handle ${authorHandle}`),
            { code: 'FORBIDDEN' },
          );
        }
        await this.claimHandleOwner(authorHandle, authorNamespaceId);
      }
    }

    const integrity = `sha256-${createHash('sha256').update(tarball).digest('base64')}`;
    const tarballPath = this.tarballPath(authorHandle, name, version);
    await this.storage.write(tarballPath, tarball);

    let signature: EntitySignature | undefined;
    if (this.signingPrivateKey && canSignOfficial) {
      signature = this.signTarball(
        tarball,
        integrity,
        existing?.authorHandle ?? authorHandle,
        existing?.name ?? name,
        version,
      );
      const sigPath = this.sigPath(authorHandle, name, version);
      await this.storage.write(sigPath, Buffer.from(JSON.stringify(signature)));
    }

    const now = new Date().toISOString();
    const versionEntry: RegistryVersionEntry = {
      version,
      publishedAt: now,
      integrity,
      channel,
      visibility,
      meta,
      primaryKind,
      sizeBytes: tarball.length,
      ...(req.releaseNotes !== undefined ? { releaseNotes: req.releaseNotes } : {}),
      signature,
    };

    const previousVersions = existing?.versions.map(version => ({
      ...version,
      visibility: version.visibility ?? 'private',
      meta: version.meta ?? existing.meta,
      primaryKind: version.primaryKind ?? existing.primaryKind,
    })) ?? [];
    const previousPointer = existing?.channels?.[channel];
    const expectedChannelRevision = previousPointer?.revision ?? 0;
    const expectedWriteFenceToken = existing?._writeFenceToken ?? 0;
    const channels: Partial<Record<RegistryChannel, RegistryChannelPointer>> = {
      ...(existing?.channels ?? {}),
      [channel]: {
        channel,
        version,
        revision: expectedChannelRevision + 1,
        updatedAt: now,
        updatedBy: authorNamespaceId,
      },
    };
    const updateTopLevel = !existing || channel === 'stable' || !hasStableVersion(existing);
    const entry: StoredRegistryEntry = existing
      ? {
          ...existing,
          visibility: updateTopLevel ? visibility : existing.visibility,
          legacyStatsVisibility: 'private',
          primaryKind: updateTopLevel ? primaryKind : existing.primaryKind,
          trust: visibility === 'public' && signature ? 'trusted' : existing.trust,
          versions: [...previousVersions, versionEntry],
          channels,
          _writeFenceToken: expectedWriteFenceToken + 1,
          meta: updateTopLevel ? meta : existing.meta,
          updatedAt: now,
        }
      : {
          name,
          authorHandle,
          authorNamespaceId,
          primaryKind,
          visibility,
          legacyStatsVisibility: visibility,
          trust: visibility === 'public' && signature ? 'trusted' : 'untrusted',
          allowlist: [],
          versions: [versionEntry],
          channels,
          _writeFenceToken: expectedWriteFenceToken + 1,
          deprecated: false,
          featured: false,
          badges: [],
          tags: meta.keywords ?? [],
          meta,
          createdAt: now,
          updatedAt: now,
        };

    const packageId = `${authorHandle}/${name}`;
    const channelRevision = channels[channel]!.revision;
    const outboxEvent = {
      eventType: 'marketplace.package.published' as const,
      idempotencyKey: `publish:${packageId}@${version}:${channel}`,
      createdAt: now,
      payload: {
        packageId,
        handle: authorHandle,
        name,
        version,
        integrity,
        channel,
        visibility,
        primaryKind,
        authorNamespaceId,
        channelRevision,
      },
    };
    await this.outbox.enqueueStaged(outboxEvent);
    await this.saveEntry(authorHandle, name, entry, {
      writeLock,
      expectedWriteFenceToken,
      expectedChannelRevision: { channel, revision: expectedChannelRevision },
    });
    await this.outbox.activateStaged(outboxEvent.idempotencyKey, {
      eventType: outboxEvent.eventType,
      payload: outboxEvent.payload,
      createdAt: outboxEvent.createdAt,
    });
    await this.invalidateCaches(existing?.authorHandle ?? authorHandle, existing?.name ?? name);

    if (visibility === 'public' && channel === 'stable') {
      await this.rebuildIndex();
    }

    const fullName = `${authorHandle}/${name}`;
    return {
      handle: authorHandle,
      name,
      version,
      channel,
      visibility,
      trust: entry.trust,
      signature,
      installCommand: `kb marketplace install ${entry.meta.identity ?? fullName}`,
      pageUrl: this.siteUrl ? `${this.siteUrl}/ru/marketplace/${fullName}` : undefined,
    };
  }

  // ── Channels ───────────────────────────────────────────────────────────────

  async getChannel(
    authorHandle: string,
    name: string,
    channel: RegistryChannel,
  ): Promise<RegistryChannelPointer | null> {
    validateReadAddress(authorHandle, name);
    validateChannel(channel);
    const entry = await this.requireEntry(authorHandle, name);
    return entry.channels?.[channel] ?? null;
  }

  async getChannels(
    authorHandle: string,
    name: string,
  ): Promise<Partial<Record<RegistryChannel, RegistryChannelPointer>>> {
    validateReadAddress(authorHandle, name);
    const entry = await this.requireEntry(authorHandle, name);
    return { ...(entry.channels ?? {}) };
  }

  async promoteChannel(
    authorHandle: string,
    name: string,
    channel: RegistryChannel,
    req: PromoteChannelRequest,
    updatedBy?: string,
    options?: { callerPublisherId?: string },
  ): Promise<PromoteChannelResponse> {
    validateReadAddress(authorHandle, name);
    validateChannel(channel);
    if (!isPlainObject(req) || typeof req.version !== 'string') {
      rejectInvalidChannel('Promote channel request must specify a valid version string.');
    }
    validateReadAddress(authorHandle, name, req.version);
    if (
      req.expectedRevision !== undefined &&
      (typeof req.expectedRevision !== 'number' || !Number.isInteger(req.expectedRevision) || req.expectedRevision < 0)
    ) {
      rejectInvalidChannel('expectedRevision must be a non-negative integer.');
    }
    if (
      req.expectedIntegrity !== undefined &&
      (typeof req.expectedIntegrity !== 'string' || req.expectedIntegrity.trim().length === 0)
    ) {
      rejectInvalidChannel('expectedIntegrity must be a non-empty string.');
    }
    if (typeof this.storage.writeIfNotExists !== 'function') {
      throw createChannelCasUnsupportedError();
    }

    return this.withHandleLock(authorHandle, () =>
      this.withDistributedWriteLock(authorHandle, name, async (writeLock) => {
        const entry = await this.requireEntry(authorHandle, name);
        if (options?.callerPublisherId !== undefined && entry.authorNamespaceId !== options.callerPublisherId) {
          throw Object.assign(
            new Error(`Namespace ${options.callerPublisherId} does not own ${authorHandle}/${name}`),
            { code: 'FORBIDDEN' },
          );
        }
        const targetVersion = entry.versions.find(v => v.version === req.version);
        if (!targetVersion) {
          throw Object.assign(new Error(`Version ${req.version} not found`), { code: 'VERSION_NOT_FOUND' });
        }
        if (targetVersion.yanked) {
          throw Object.assign(new Error(`Version ${req.version} has been yanked`), { code: 'VERSION_YANKED' });
        }
        if (channel === 'stable' && semver.prerelease(req.version)) {
          rejectInvalidChannel(
            `Prerelease version ${req.version} cannot be promoted to stable channel`,
            'Publish a non-prerelease SemVer version to the candidate channel before promoting it to stable.',
          );
        }

        const currentPointer = entry.channels?.[channel];
        const currentRevision = currentPointer?.revision ?? 0;
        const expectedWriteFenceToken = entry._writeFenceToken ?? 0;
        if (req.expectedRevision !== undefined && req.expectedRevision !== currentRevision) {
          throw Object.assign(
            new Error(`Channel ${channel} revision mismatch: expected ${req.expectedRevision}, actual ${currentRevision}`),
            {
              code: 'CHANNEL_REVISION_CONFLICT',
              statusCode: 409,
              hint: `Re-read the current ${channel} channel pointer and retry with expectedRevision ${currentRevision}.`,
            },
          );
        }
        if (req.expectedIntegrity !== undefined && targetVersion.integrity !== req.expectedIntegrity) {
          throw Object.assign(
            new Error(
              `Integrity mismatch for ${entry.authorHandle}/${entry.name}@${req.version}: expected ${req.expectedIntegrity}, actual ${targetVersion.integrity}`,
            ),
            {
              code: 'INTEGRITY_MISMATCH',
              statusCode: 409,
              hint: 'Verify the exact tarball integrity from the release event before promoting.',
            },
          );
        }

        const now = new Date().toISOString();
        const nextRevision = currentRevision + 1;
        const resolvedUpdatedBy = updatedBy ?? entry.authorNamespaceId;
        const nextPointer: RegistryChannelPointer = {
          channel,
          version: req.version,
          revision: nextRevision,
          updatedAt: now,
          updatedBy: resolvedUpdatedBy,
        };
        const channels: Partial<Record<RegistryChannel, RegistryChannelPointer>> = {
          ...(entry.channels ?? {}),
          [channel]: nextPointer,
        };
        const committedPromotions = appendCommittedPromotion(entry.committedPromotions, {
          channel,
          revision: nextRevision,
          version: req.version,
          integrity: targetVersion.integrity,
          updatedBy: resolvedUpdatedBy,
          updatedAt: now,
        });
        const updatedEntry: StoredRegistryEntry = channel === 'stable'
          ? {
              ...entry,
              channels,
              committedPromotions,
              _writeFenceToken: expectedWriteFenceToken + 1,
              meta: targetVersion.meta ?? entry.meta,
              visibility: targetVersion.visibility ?? entry.visibility,
              primaryKind: targetVersion.primaryKind ?? entry.primaryKind,
              updatedAt: now,
            }
          : {
              ...entry,
              channels,
              committedPromotions,
              _writeFenceToken: expectedWriteFenceToken + 1,
              updatedAt: now,
            };

        const packageId = `${entry.authorHandle}/${entry.name}`;
        const outboxEvent = {
          eventType: 'marketplace.channel.promoted' as const,
          idempotencyKey: promotionIdempotencyKey(packageId, req.version, channel, nextRevision),
          createdAt: now,
          payload: {
            packageId,
            handle: entry.authorHandle,
            name: entry.name,
            version: req.version,
            integrity: targetVersion.integrity,
            channel,
            ...(currentPointer ? { previousVersion: currentPointer.version } : {}),
            revision: nextRevision,
            updatedBy: resolvedUpdatedBy,
          },
        };
        await this.outbox.enqueueStaged(outboxEvent);
        await this.saveEntry(authorHandle, name, updatedEntry, {
          writeLock,
          expectedWriteFenceToken,
          expectedChannelRevision: { channel, revision: currentRevision },
          promotionMarker: {
            channel,
            nextRevision,
            version: req.version,
            integrity: targetVersion.integrity,
            updatedAt: now,
            updatedBy: resolvedUpdatedBy,
          },
        });
        await this.outbox.activateStaged(outboxEvent.idempotencyKey, {
          eventType: outboxEvent.eventType,
          payload: outboxEvent.payload,
          createdAt: outboxEvent.createdAt,
        });
        await this.invalidateCaches(entry.authorHandle, entry.name);
        if (channel === 'stable' && (entry.visibility === 'public' || targetVersion.visibility === 'public')) {
          await this.rebuildIndex();
        }

        return {
          handle: entry.authorHandle,
          name: entry.name,
          channel,
          version: req.version,
          revision: nextRevision,
          ...(currentPointer ? { previousVersion: currentPointer.version } : {}),
          updatedAt: now,
        };
      }),
    );
  }

  // ── Outbox ─────────────────────────────────────────────────────────────────

  async reconcileStagedOutbox(nowMs: number = Date.now()): Promise<StagedOutboxReconcileResult> {
    const result = await this.outbox.reconcileStaged(
      record => this.confirmStagedOutboxRecord(record),
      nowMs,
    );
    const recoveredFromMarkers = await this.reconcileCommittedPromotionMarkers();
    if (recoveredFromMarkers === 0) {
      return result;
    }
    return {
      ...result,
      activated: result.activated + recoveredFromMarkers,
    };
  }

  private async reconcileCommittedPromotionMarkers(): Promise<number> {
    if (typeof this.storage.writeIfNotExists !== 'function') {
      return 0;
    }
    const allPaths = await this.storage.list(`${STORAGE_PREFIX}/packages/`);
    const markerPaths = allPaths.filter(path => PROMOTION_MARKER_PATH_RE.test(path));
    if (markerPaths.length === 0) {
      return 0;
    }
    const knownIds = await this.outbox.listKnownActiveOrDispatchedIds();
    let activated = 0;

    for (const markerPath of markerPaths) {
      const parsedPath = parsePromotionMarkerPath(markerPath);
      if (!parsedPath) { continue; }
      try {
        const raw = await this.storage.read(markerPath);
        if (!raw) { continue; }
        const parsed: unknown = JSON.parse(raw.toString('utf8'));
        if (!isPlainObject(parsed)) {
          this.log.warn('Skipping malformed historical promotion marker: expected JSON object', {
            markerPath,
          });
          continue;
        }
        const marker = parsed as Partial<PromotionMarker>;
        if (
          marker.channel !== parsedPath.channel ||
          marker.revision !== parsedPath.revision ||
          typeof marker.version !== 'string' ||
          typeof marker.integrity !== 'string' ||
          (marker.updatedAt !== undefined && typeof marker.updatedAt !== 'string') ||
          (marker.updatedBy !== undefined && typeof marker.updatedBy !== 'string')
        ) {
          this.log.warn('Skipping malformed historical promotion marker: invalid fields', {
            markerPath,
            expectedChannel: parsedPath.channel,
            expectedRevision: parsedPath.revision,
          });
          continue;
        }

        const idempotencyKey = promotionIdempotencyKey(
          parsedPath.packageId,
          marker.version,
          marker.channel,
          marker.revision,
        );
        const recordId = this.outbox.recordIdForKey(idempotencyKey);
        if (knownIds.has(recordId)) {
          continue;
        }

        let previousVersion: string | undefined;
        if (marker.revision > 1) {
          const prevMarkerPath = this.promotionMarkerPath(
            parsedPath.handle,
            parsedPath.name,
            marker.channel,
            marker.revision - 1,
          );
          try {
            const prevRaw = await this.storage.read(prevMarkerPath);
            if (prevRaw) {
              const prevParsed: unknown = JSON.parse(prevRaw.toString('utf8'));
              if (isPlainObject(prevParsed) && typeof prevParsed.version === 'string') {
                previousVersion = prevParsed.version;
              }
            }
          } catch (err) {
            this.log.warn('Failed to read previous promotion marker while reconstructing outbox event', {
              markerPath,
              prevMarkerPath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const { created } = await this.outbox.activateStagedWithStatus(idempotencyKey, {
          eventType: 'marketplace.channel.promoted',
          createdAt: marker.updatedAt,
          payload: {
            packageId: parsedPath.packageId,
            handle: parsedPath.handle,
            name: parsedPath.name,
            version: marker.version,
            integrity: marker.integrity,
            channel: marker.channel,
            ...(previousVersion !== undefined ? { previousVersion } : {}),
            revision: marker.revision,
            ...(marker.updatedBy !== undefined ? { updatedBy: marker.updatedBy } : {}),
          },
        });
        knownIds.add(recordId);
        if (created) {
          activated += 1;
        }
      } catch (err) {
        this.log.warn('Skipping unreadable or malformed historical promotion marker', {
          markerPath,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    return activated;
  }

  async listPendingOutbox(nowMs: number = Date.now()): Promise<MarketplaceOutboxRecord[]> {
    await this.reconcileStagedOutbox(nowMs);
    return this.outbox.listPending(nowMs);
  }

  async claimPendingOutbox(
    limit: number,
    workerId: string,
    leaseMs?: number,
    nowMs: number = Date.now(),
  ): Promise<OutboxRecordWithRetry[]> {
    await this.reconcileStagedOutbox(nowMs);
    return this.outbox.claimPending(limit, workerId, leaseMs, nowMs);
  }

  async markOutboxDispatched(
    id: string,
    workerId?: string,
    nowIso?: string,
  ): Promise<OutboxRecordWithRetry> {
    return this.outbox.markDispatched(id, workerId, nowIso);
  }

  async markOutboxRetryableFailure(
    id: string,
    err: unknown,
    workerId?: string,
    nowMs: number = Date.now(),
  ): Promise<OutboxRecordWithRetry> {
    return this.outbox.markRetryableFailure(id, err, workerId, nowMs);
  }

  async drainOutbox(
    dispatcher: (record: MarketplaceOutboxRecord) => Promise<void>,
    optsOrNowMs?: number | OutboxDrainOptions,
  ): Promise<OutboxDrainResult> {
    const nowMs = typeof optsOrNowMs === 'number' ? optsOrNowMs : optsOrNowMs?.nowMs;
    await this.reconcileStagedOutbox(nowMs);
    return this.outbox.drain(async (record) => {
      await dispatcher({
        id: record.id,
        eventType: record.eventType,
        eventId: record.eventId,
        idempotencyKey: record.idempotencyKey,
        payload: record.payload,
        status: 'pending',
        attempts: record.attempts,
        ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
        createdAt: record.createdAt,
        ...(record.dispatchedAt !== undefined ? { dispatchedAt: record.dispatchedAt } : {}),
      });
    }, optsOrNowMs);
  }

  private async confirmStagedOutboxRecord(record: OutboxRecordWithRetry): Promise<StagedOutboxConfirmation> {
    const { handle, name, version, channel, integrity, revision } = record.payload;
    if (typeof handle !== 'string' || typeof name !== 'string' || typeof version !== 'string') {
      return false;
    }
    let entry: StoredRegistryEntry | null;
    try {
      entry = await this.loadEntry(handle, name);
    } catch (err) {
      if (err instanceof SyntaxError) {
        this.log.warn('Skipping staged outbox confirmation due to malformed metadata or promotion marker', {
          outboxId: record.id,
          idempotencyKey: record.idempotencyKey,
          handle,
          name,
          error: err.message,
        });
        return { committed: false, uncertain: true };
      }
      throw err;
    }
    if (!entry) { return false; }

    const versionEntry = entry.versions.find(v => v.version === version);
    if (!versionEntry) { return false; }
    if (typeof integrity === 'string' && versionEntry.integrity !== integrity) {
      return false;
    }

    if (record.eventType === 'marketplace.package.published') {
      if (typeof channel === 'string' && (versionEntry.channel ?? 'stable') !== channel) {
        return false;
      }
      return true;
    }

    if (record.eventType === 'marketplace.channel.promoted') {
      if (
        typeof channel !== 'string' ||
        !VALID_CHANNELS.has(channel as RegistryChannel) ||
        typeof revision !== 'number' ||
        !Number.isInteger(revision) ||
        typeof integrity !== 'string'
      ) {
        return false;
      }
      const targetChannel = channel as RegistryChannel;
      const buildAuthoritativeConfirmation = (authoritative: {
        version: string;
        integrity: string;
        revision: number;
        updatedBy?: string;
        updatedAt?: string;
      }): StagedOutboxConfirmation => ({
        committed: true,
        payload: {
          ...record.payload,
          version: authoritative.version,
          integrity: authoritative.integrity,
          revision: authoritative.revision,
          ...(authoritative.updatedBy !== undefined ? { updatedBy: authoritative.updatedBy } : {}),
        },
        ...(authoritative.updatedAt !== undefined ? { createdAt: authoritative.updatedAt } : {}),
      });

      // Authoritative immutable promotion marker always governs event attribution.
      const markerPath = this.promotionMarkerPath(handle, name, targetChannel, revision);
      const markerRaw = await this.storage.read(markerPath);
      if (markerRaw) {
        let parsedMarker: unknown;
        try {
          parsedMarker = JSON.parse(markerRaw.toString('utf8'));
        } catch (err) {
          this.log.warn('Skipping staged outbox confirmation due to malformed promotion marker', {
            outboxId: record.id,
            idempotencyKey: record.idempotencyKey,
            handle,
            name,
            markerPath,
            error: err instanceof Error ? err.message : String(err),
          });
          return { committed: false, uncertain: true };
        }
        if (!isPlainObject(parsedMarker)) {
          this.log.warn('Skipping staged outbox confirmation due to malformed promotion marker: expected JSON object', {
            outboxId: record.id,
            idempotencyKey: record.idempotencyKey,
            handle,
            name,
            markerPath,
          });
          return { committed: false, uncertain: true };
        }
        const marker = parsedMarker as Partial<PromotionMarker>;
        if (
          marker.channel === targetChannel &&
          marker.revision === revision &&
          marker.version === version &&
          marker.integrity === integrity
        ) {
          return buildAuthoritativeConfirmation({
            version: marker.version,
            integrity: marker.integrity,
            revision: marker.revision,
            updatedBy: typeof marker.updatedBy === 'string' ? marker.updatedBy : undefined,
            updatedAt: typeof marker.updatedAt === 'string' ? marker.updatedAt : undefined,
          });
        }
        return false;
      }

      const pointer = entry.channels?.[targetChannel];
      if (
        pointer &&
        pointer.channel === targetChannel &&
        pointer.revision === revision &&
        pointer.version === version
      ) {
        return buildAuthoritativeConfirmation({
          version: pointer.version,
          integrity: versionEntry.integrity,
          revision: pointer.revision,
          updatedBy: pointer.updatedBy,
          updatedAt: pointer.updatedAt,
        });
      }
      const committed = (entry.committedPromotions ?? []).find(
        (item) =>
          item.channel === targetChannel &&
          item.revision === revision &&
          item.version === version &&
          item.integrity === integrity,
      );
      if (committed) {
        return buildAuthoritativeConfirmation(committed);
      }
      return false;
    }

    return false;
  }

  // ── Update metadata only ───────────────────────────────────────────────────

  async updateMeta(authorHandle: string, name: string, meta: Partial<PackageMeta>): Promise<void> {
    validateReadAddress(authorHandle, name);
    if (!isPlainObject(meta)) {
      rejectInvalidMetadata('Metadata update body must be a JSON object');
    }
    const filtered: Partial<PackageMeta> = {};
    for (const [key, value] of Object.entries(meta)) {
      if (!ALLOWED_META_UPDATE_KEYS.has(key)) {
        throw Object.assign(new Error(`Metadata field ${key} cannot be modified`), { code: 'INVALID_MANIFEST' });
      }
      (filtered as Record<string, unknown>)[key] = value;
    }
    validateMetaFieldValues(filtered as Record<string, unknown>);
    await this.withDistributedWriteLock(authorHandle, name, async (writeLock) => {
      const entry = await this.requireEntry(authorHandle, name);
      const expectedWriteFenceToken = entry._writeFenceToken ?? 0;
      const updatedMeta = { ...entry.meta, ...filtered };
      const versions = entry.versions.map(version => ({
        ...version,
        visibility: version.visibility ?? 'private',
        meta: version.meta ?? entry.meta,
        primaryKind: version.primaryKind ?? entry.primaryKind,
      }));
      const latestIndex = versions.length - 1;
      if (latestIndex >= 0) { versions[latestIndex] = { ...versions[latestIndex]!, meta: updatedMeta }; }
      const updated: StoredRegistryEntry = {
        ...entry,
        meta: updatedMeta,
        versions,
        _writeFenceToken: expectedWriteFenceToken + 1,
        updatedAt: new Date().toISOString(),
      };
      await this.saveEntry(authorHandle, name, updated, { writeLock, expectedWriteFenceToken });
      await this.invalidateCaches(entry.authorHandle, entry.name);
      if (entry.visibility === 'public') { await this.rebuildIndex(); }
    });
  }

  // ── Yank version ──────────────────────────────────────────────────────────

  async yank(authorHandle: string, name: string, version: string, reason?: string): Promise<void> {
    validateReadAddress(authorHandle, name, version);
    await this.withDistributedWriteLock(authorHandle, name, async (writeLock) => {
      const entry = await this.requireEntry(authorHandle, name);
      const expectedWriteFenceToken = entry._writeFenceToken ?? 0;
      const versions = entry.versions.map(v =>
        v.version === version ? { ...v, yanked: true, yankReason: reason } : v,
      );
      if (versions.every((v, i) => v === entry.versions[i])) {
        throw Object.assign(new Error(`Version ${version} not found`), { code: 'VERSION_NOT_FOUND' });
      }
      await this.saveEntry(
        authorHandle,
        name,
        {
          ...entry,
          versions,
          _writeFenceToken: expectedWriteFenceToken + 1,
          updatedAt: new Date().toISOString(),
        },
        { writeLock, expectedWriteFenceToken },
      );
      await this.invalidateCaches(entry.authorHandle, entry.name);
    });
  }

  // ── Deprecate package ─────────────────────────────────────────────────────

  async deprecate(authorHandle: string, name: string, message?: string): Promise<void> {
    validateReadAddress(authorHandle, name);
    await this.withDistributedWriteLock(authorHandle, name, async (writeLock) => {
      const entry = await this.requireEntry(authorHandle, name);
      const expectedWriteFenceToken = entry._writeFenceToken ?? 0;
      await this.saveEntry(
        authorHandle,
        name,
        {
          ...entry,
          deprecated: true,
          deprecateMessage: message,
          _writeFenceToken: expectedWriteFenceToken + 1,
          updatedAt: new Date().toISOString(),
        },
        { writeLock, expectedWriteFenceToken },
      );
      await this.invalidateCaches(entry.authorHandle, entry.name);
      if (entry.visibility === 'public') { await this.rebuildIndex(); }
    });
  }

  // ── Share ──────────────────────────────────────────────────────────────────

  async addToAllowlist(authorHandle: string, name: string, namespaceId: string): Promise<void> {
    validateReadAddress(authorHandle, name);
    await this.withDistributedWriteLock(authorHandle, name, async (writeLock) => {
      const entry = await this.requireEntry(authorHandle, name);
      if (entry.allowlist.includes(namespaceId)) { return; }
      const expectedWriteFenceToken = entry._writeFenceToken ?? 0;
      await this.saveEntry(
        authorHandle,
        name,
        {
          ...entry,
          allowlist: [...entry.allowlist, namespaceId],
          _writeFenceToken: expectedWriteFenceToken + 1,
          updatedAt: new Date().toISOString(),
        },
        { writeLock, expectedWriteFenceToken },
      );
      await this.invalidateCaches(entry.authorHandle, entry.name);
    });
  }

  async createShareToken(
    authorHandle: string,
    name: string,
    ttlMs: number = CACHE_TTL_SHARE_DEFAULT,
  ): Promise<ShareToken> {
    validateReadAddress(authorHandle, name);
    await this.requireEntry(authorHandle, name);
    const token = `kbrt_${randomBytes(32).toString('base64url')}`;
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const pkg = `${authorHandle}/${name}`;
    await this.cache.set(shareTokenCacheKey(token), { pkg, expiresAt }, ttlMs);
    return { token, pkg, expiresAt };
  }

  async resolveShareToken(token: string): Promise<{ pkg: string } | null> {
    // Only tokens issued by this Registry are valid credentials. In particular,
    // never let a digest namespace value reach the legacy-key fallback: the
    // State Broker treats digest keys as safe path keys, while legacy bearer
    // values must stay in request bodies.
    if (typeof token !== 'string' || token.startsWith(SHARE_TOKEN_DIGEST_PREFIX) || !SHARE_TOKEN_PATTERN.test(token)) {
      return null;
    }

    const cacheKey = shareTokenCacheKey(token);
    const current = await this.cache.get<{ pkg: string; expiresAt: string }>(cacheKey);
    if (current) { return current; }

    // Tokens issued before digest-key storage used the credential in the cache
    // key. Read the legacy entry without moving it: separate get/set/delete
    // calls can race concurrent lookups or revocation and restore a deleted
    // token. The old entry expires under its original TTL.
    const legacyKey = `registry:sharetoken:${token}`;
    const legacy = await this.cache.get<{ pkg: string; expiresAt: string }>(legacyKey);
    if (!legacy) { return null; }
    const expiresAt = Date.parse(legacy.expiresAt);
    return Number.isFinite(expiresAt) && expiresAt > Date.now() ? legacy : null;
  }

  // ── Download ───────────────────────────────────────────────────────────────

  async getTarball(
    authorHandle: string,
    name: string,
    version: string,
    access?: RegistryReadAccess,
  ): Promise<{ tarball: Buffer; signature?: EntitySignature }> {
    validateReadAddress(authorHandle, name, version);
    const entry = await this.requireEntry(authorHandle, name);
    const vEntry = entry.versions.find(v => v.version === version);
    if (!vEntry || (access && !this.canAccess(entry, access.namespaceId, access.shareToken, version))) {
      throw Object.assign(new Error(`Version ${version} not found`), { code: 'VERSION_NOT_FOUND' });
    }
    if (vEntry.yanked) {
      throw Object.assign(new Error(`Version ${version} has been yanked`), { code: 'VERSION_YANKED' });
    }

    const tarball = await this.storage.read(this.tarballPath(authorHandle, name, version))
      ?? await this.readPreviousHexTarball(authorHandle, name, version)
      ?? await this.storage.read(this.legacyTarballPath(authorHandle, name, version));
    if (!tarball) {
      throw Object.assign(new Error('Tarball not found in storage'), { code: 'VERSION_NOT_FOUND' });
    }
    return { tarball, signature: vEntry.signature };
  }

  // ── Access check ──────────────────────────────────────────────────────────

  canAccess(
    entry: RegistryEntry,
    callerNamespaceId: string | null,
    shareToken?: { pkg: string } | null,
    version?: string,
  ): boolean {
    if (version !== undefined) {
      const versionEntry = entry.versions.find(candidate => candidate.version === version);
      if (!versionEntry) { return false; }
      if ((versionEntry.visibility ?? 'private') === 'public') { return true; }
      return this.canAccessPrivate(entry, callerNamespaceId, shareToken);
    }
    if (entry.versions.some(candidate => (candidate.visibility ?? 'private') === 'public')) { return true; }
    if (entry.versions.length === 0 && entry.visibility === 'public') { return true; }
    return this.canAccessPrivate(entry, callerNamespaceId, shareToken);
  }

  private canAccessPrivate(entry: RegistryEntry, callerNamespaceId: string | null, shareToken?: { pkg: string } | null): boolean {
    if (!callerNamespaceId) {
      return !!shareToken && shareToken.pkg === `${entry.authorHandle}/${entry.name}`;
    }
    if (entry.authorNamespaceId === callerNamespaceId) { return true; }
    if (entry.allowlist.includes(callerNamespaceId)) { return true; }
    return !!shareToken && shareToken.pkg === `${entry.authorHandle}/${entry.name}`;
  }

  getVisibleEntry(
    entry: RegistryEntry,
    callerNamespaceId: string | null,
    shareToken?: { pkg: string } | null,
  ): RegistryEntry | null {
    const versions = entry.versions
      .filter(version => this.canAccess(entry, callerNamespaceId, shareToken, version.version))
      .map(version => projectVersionEntry(entry, version, this.signingPublicKey));
    const latest = selectChannelVersion(entry, versions, 'stable') ?? versions.at(-1);
    if (!latest) { return null; }
    const isOwner = callerNamespaceId === entry.authorNamespaceId;
    const meta = latest.meta ?? entry.meta;
    const accessibleVersions = new Set(versions.map(version => version.version));
    const channels = entry.channels
      ? Object.fromEntries(
        Object.entries(entry.channels).filter(([, pointer]) => pointer && accessibleVersions.has(pointer.version)),
      ) as Partial<Record<RegistryChannel, RegistryChannelPointer>>
      : undefined;
    const stableVersion = resolveStableVersion(entry, versions);
    const {
      committedPromotions: _committedPromotions,
      _writeFenceToken: _discardWriteFenceToken,
      ...visibleBase
    } = entry as StoredRegistryEntry;
    return {
      ...visibleBase,
      authorNamespaceId: isOwner ? entry.authorNamespaceId : '',
      allowlist: isOwner ? entry.allowlist : [],
      legacyStatsVisibility: undefined,
      createdAt: isOwner ? entry.createdAt : versions[0]!.publishedAt,
      updatedAt: isOwner ? entry.updatedAt : latest.publishedAt,
      tags: isOwner ? entry.tags : latest.meta ? latest.meta.keywords ?? [] : entry.tags,
      visibility: latest.visibility ?? 'private',
      primaryKind: latest.primaryKind ?? entry.primaryKind,
      meta,
      versions,
      ...(stableVersion !== undefined ? { stableVersion } : {}),
      ...(channels ? { channels } : {}),
    };
  }

  /**
   * Build a visibility-filtered, non-mutating SemVer-sorted version history view
   * keeping `stableVersion` strictly distinct from highest SemVer.
   */
  getVersionHistoryView(
    entry: RegistryEntry,
    callerNamespaceId: string | null,
    shareToken?: { pkg: string } | null,
    installedVersion?: string,
  ): RegistryVersionHistoryView | null {
    const visible = entry.versions
      .filter(version => this.canAccess(entry, callerNamespaceId, shareToken, version.version))
      .map(version => projectVersionEntry(entry, version, this.signingPublicKey));
    if (visible.length === 0) {
      return null;
    }
    const accessibleVersions = new Set(visible.map(version => version.version));
    const channels = entry.channels
      ? Object.fromEntries(
        Object.entries(entry.channels).filter(([, pointer]) => pointer && accessibleVersions.has(pointer.version)),
      ) as Partial<Record<RegistryChannel, RegistryChannelPointer>>
      : {};
    const stableVersion = resolveStableVersion(entry, visible);
    return {
      ...(installedVersion !== undefined ? { installedVersion } : {}),
      ...(stableVersion !== undefined ? { stableVersion } : {}),
      channels,
      versions: sortVersionsDescSemver(visible),
      deprecated: entry.deprecated,
      ...(entry.deprecateMessage !== undefined ? { deprecateMessage: entry.deprecateMessage } : {}),
    };
  }

  // ── Metadata reads ─────────────────────────────────────────────────────────

  async getEntry(authorHandle: string, name: string): Promise<RegistryEntry | null> {
    validateReadAddress(authorHandle, name);
    const lookupKey = `${authorHandle}/${name}`;
    const knownCacheKey = this.packageCacheKeys.get(lookupKey);
    if (knownCacheKey) {
      const cached = await this.cache.get<RegistryEntry>(knownCacheKey);
      if (cached) { return cached; }
    }

    const entry = await this.loadEntry(authorHandle, name);
    if (!entry) { return null; }
    const cacheKey = `registry:pkg:${entry.authorHandle}/${entry.name}`;
    if (!this.packageCacheKeys.has(lookupKey) && this.packageCacheKeys.size >= MAX_PACKAGE_CACHE_ALIASES) {
      const oldestLookupKey = this.packageCacheKeys.keys().next().value;
      if (oldestLookupKey) { this.packageCacheKeys.delete(oldestLookupKey); }
    }
    this.packageCacheKeys.set(lookupKey, cacheKey);
    const cached = knownCacheKey ? null : await this.cache.get<RegistryEntry>(cacheKey);
    if (cached) { return cached; }
    await this.cache.set(cacheKey, entry, CACHE_TTL_META);
    return entry;
  }

  private async loadResolveEntries(): Promise<RegistryEntry[]> {
    const generation = await this.cache.get<string>('registry:search:generation') ?? '0';
    const cacheKey = `registry:search:${generation}:resolve-entries`;
    const cached = await this.cache.get<RegistryEntry[]>(cacheKey);
    if (cached) { return cached; }

    const allPaths = await this.storage.list(`${STORAGE_PREFIX}/packages/`);
    const metaPaths = allPaths.filter(path => path.endsWith('/meta.json'));
    const markersByPkg = groupPromotionMarkersByPackage(allPaths);
    const entries: RegistryEntry[] = [];
    for (const path of metaPaths) {
      const raw = await this.storage.read(path);
      if (raw) {
        const parsed = JSON.parse(raw.toString()) as StoredRegistryEntry;
        const pkgMarkers = markersByPkg.get(this.promotionsDir(parsed.authorHandle, parsed.name)) ?? [];
        entries.push(await this.reconcileEntryWithPromotionMarkers(parsed, parsed.authorHandle, parsed.name, pkgMarkers));
      }
    }
    await this.cache.set(cacheKey, entries, CACHE_TTL_SEARCH);
    return entries;
  }

  async resolveIdentity(
    identity: string,
    callerNamespaceId: string | null = null,
    shareToken: { pkg: string } | null = null,
    requestedVersion?: string,
    requestedChannel?: RegistryChannel,
  ): Promise<RegistryIdentityResolution> {
    if (requestedChannel !== undefined) {
      validateChannel(requestedChannel);
    }
    const effectiveChannel: RegistryChannel = requestedChannel ?? 'stable';
    const entries = await this.loadResolveEntries();

    const qualifiedIdentity = identity.includes('/');
    const matchingVersions = (entry: RegistryEntry, exact: boolean) => entry.versions.filter(version => {
      if (version.yanked) { return false; }
      if (requestedVersion ? version.version !== requestedVersion : !versionMatchesChannel(entry, version, effectiveChannel)) {
        return false;
      }
      const candidateIdentity = versionIdentity(entry, version);
      if (!candidateIdentity) { return false; }
      return exact ? candidateIdentity === identity : shortIdentity(candidateIdentity) === identity;
    });
    const exactMatches = qualifiedIdentity ? entries.filter(entry => matchingVersions(entry, true).length > 0) : [];
    const shortMatches = entries.filter(entry => matchingVersions(entry, false).length > 0);
    const accessibleFor = (entry: RegistryEntry, exact: boolean) => matchingVersions(entry, exact)
      .filter(version => this.canAccess(entry, callerNamespaceId, shareToken, version.version));
    const accessibleExactMatches = exactMatches.filter(entry => accessibleFor(entry, true).length > 0);
    const deniedExactMatches = exactMatches.filter(entry => matchingVersions(entry, true).length > 0);
    const matches = exactMatches.length > 0
      ? accessibleExactMatches.length > 0 ? accessibleExactMatches : deniedExactMatches.slice(0, 1)
      : shortMatches.filter(entry => accessibleFor(entry, false).length > 0);
    if (!exactMatches.length && !matches.length && shortMatches.length) {
      return { status: 'not-found-owned' };
    }
    if (shareToken) {
      const tokenMatches = matches.filter(entry => `${entry.authorHandle}/${entry.name}` === shareToken.pkg);
      if (tokenMatches.length === 1) {
        return this.resolutionForEntry(tokenMatches[0]!, callerNamespaceId, shareToken, false, requestedVersion, identity, qualifiedIdentity, effectiveChannel);
      }
    }
    if (matches.length > 1) {
      throw Object.assign(new Error(`Marketplace identity ${identity} is ambiguous in the Registry.`), { code: 'IDENTITY_AMBIGUOUS' });
    }
    const entry = matches[0];
    if (entry) {
      const inaccessibleExact = exactMatches.length > 0 && accessibleExactMatches.length === 0;
      return this.resolutionForEntry(entry, callerNamespaceId, shareToken, inaccessibleExact, requestedVersion, identity, qualifiedIdentity, effectiveChannel);
    }

    if (requestedVersion) {
      const yankedMatch = entries.find(candidate => candidate.versions.some(version => {
        if (!version.yanked || version.version !== requestedVersion) { return false; }
        const candidateIdentity = versionIdentity(candidate, version);
        if (!candidateIdentity) { return false; }
        const identityMatches = qualifiedIdentity
          ? candidateIdentity === identity
          : shortIdentity(candidateIdentity) === identity;
        return identityMatches && this.canAccess(candidate, callerNamespaceId, shareToken, version.version);
      }));
      if (yankedMatch) {
        throw Object.assign(
          new Error(`Version ${requestedVersion} of ${identity} has been yanked`),
          { code: 'VERSION_YANKED' },
        );
      }
    }

    const namespace = canonicalIdentityNamespace(identity);
    if (namespace && entries.some(candidate => {
      const candidateIdentity = candidate.meta?.identity;
      return typeof candidateIdentity === 'string' && canonicalIdentityNamespace(candidateIdentity) === namespace;
    })) {
      return { status: 'not-found-owned' };
    }
    const handle = identityHandle(identity);
    if (handle && entries.some(candidate => candidate.authorHandle.toLowerCase() === handle.toLowerCase())) {
      return { status: 'not-found-owned' };
    }
    return { status: 'not-found-unowned' };
  }

  private resolutionForEntry(
    entry: RegistryEntry,
    callerNamespaceId: string | null = null,
    shareToken: { pkg: string } | null = null,
    includeDeniedVersion = false,
    requestedVersion?: string,
    identity?: string,
    exactIdentity = false,
    channel: RegistryChannel = 'stable',
  ): RegistryIdentityResolution {
    const matchesQuery = (version: RegistryVersionEntry) => {
      if (version.yanked) { return false; }
      if (requestedVersion ? version.version !== requestedVersion : !versionMatchesChannel(entry, version, channel)) {
        return false;
      }
      if (identity) {
        const candidateIdentity = versionIdentity(entry, version);
        if (!candidateIdentity || (exactIdentity ? candidateIdentity !== identity : shortIdentity(candidateIdentity) !== identity)) {
          return false;
        }
      }
      return true;
    };
    const available = entry.versions.filter(version =>
      matchesQuery(version) && (includeDeniedVersion || this.canAccess(entry, callerNamespaceId, shareToken, version.version)),
    );
    const selectFrom = (candidates: RegistryVersionEntry[]) => requestedVersion
      ? candidates.at(-1)
      : selectChannelVersion(entry, candidates, channel);
    const latest = selectFrom(available) ?? (includeDeniedVersion
      ? selectFrom(entry.versions.filter(matchesQuery))
      : undefined);
    if (!latest || entry.deprecated) { return { status: 'not-found-owned' }; }
    const meta = latest.meta ?? entry.meta;
    return {
      status: 'found',
      package: {
        id: meta.name,
        canonicalIdentity: meta.identity,
        version: latest.version,
        integrity: latest.integrity,
        ...(latest.signature ? { signature: latest.signature } : {}),
        primaryKind: latest.primaryKind ?? entry.primaryKind,
        downloadUrl: buildPackageDownloadUrl(this.baseUrl, entry.authorHandle, entry.name, latest.version),
        signatureSubject: `${entry.authorHandle}/${entry.name}`,
      },
    };
  }

  async getStats(
    authorHandle: string,
    name: string,
    callerNamespaceId: string | null = null,
    shareToken: { pkg: string } | null = null,
  ): Promise<PackageStats> {
    const entry = await this.getEntry(authorHandle, name);
    if (!entry) {
      return { installs: 0 };
    }
    const legacyStats = await this.cache.get<PackageStats>(`registry:stats:${authorHandle}/${name}`);
    const legacyVisibility = entry.legacyStatsVisibility ?? 'private';
    let installs = legacyStats && (legacyVisibility === 'public' || this.canAccessPrivate(entry, callerNamespaceId, shareToken))
      ? legacyStats.installs
      : 0;
    for (const version of entry.versions) {
      if (!this.canAccess(entry, callerNamespaceId, shareToken, version.version)) { continue; }
      const versionStats = await this.cache.get<PackageStats>(`registry:stats:${authorHandle}/${name}/${version.version}`);
      installs += versionStats?.installs ?? 0;
    }
    return { installs };
  }

  async incrementInstalls(authorHandle: string, name: string, version?: string): Promise<void> {
    const key = version
      ? `registry:stats:${authorHandle}/${name}/${version}`
      : `registry:stats:${authorHandle}/${name}`;
    const current = await this.cache.get<PackageStats>(key) ?? { installs: 0 };
    await this.cache.set(key, { installs: current.installs + 1 });
  }

  async listPublicPackages(): Promise<RegistryPackageSummary[]> {
    const generation = await this.cache.get<string>('registry:search:generation') ?? '0';
    const cached = await this.cache.get<RegistryPackageSummary[]>(`registry:search:${generation}:catalog-index`);
    if (cached) { return cached; }
    return this.rebuildIndex(generation);
  }

  async searchPackages(query: string): Promise<RegistryPackageSummary[]> {
    const q = query.toLowerCase().trim().slice(0, 128);
    const all = await this.listPublicPackages();
    if (!q) { return all; }
    return all.filter(p =>
      p.name.toLowerCase().includes(q) ||
      p.fullName.toLowerCase().includes(q) ||
      p.identity?.toLowerCase().includes(q) ||
      p.description?.toLowerCase().includes(q) ||
      p.keywords?.some(k => k.toLowerCase().includes(q)),
    );
  }

  async listByAuthor(authorNamespaceId: string): Promise<RegistryEntry[]> {
    const paths = await this.storage.list(`${STORAGE_PREFIX}/packages/`);
    const markersByPkg = groupPromotionMarkersByPackage(paths);
    const results: RegistryEntry[] = [];
    for (const path of paths.filter(p => p.endsWith('/meta.json'))) {
      const raw = await this.storage.read(path);
      if (!raw) { continue; }
      const entry = JSON.parse(raw.toString()) as StoredRegistryEntry;
      if (entry.authorNamespaceId === authorNamespaceId) {
        const pkgMarkers = markersByPkg.get(this.promotionsDir(entry.authorHandle, entry.name)) ?? [];
        results.push(await this.reconcileEntryWithPromotionMarkers(entry, entry.authorHandle, entry.name, pkgMarkers));
      }
    }
    return results;
  }

  async setFeatured(authorHandle: string, name: string, featured: boolean): Promise<void> {
    validateReadAddress(authorHandle, name);
    await this.withDistributedWriteLock(authorHandle, name, async (writeLock) => {
      const entry = await this.requireEntry(authorHandle, name);
      const expectedWriteFenceToken = entry._writeFenceToken ?? 0;
      await this.saveEntry(
        authorHandle,
        name,
        {
          ...entry,
          featured,
          _writeFenceToken: expectedWriteFenceToken + 1,
          updatedAt: new Date().toISOString(),
        },
        { writeLock, expectedWriteFenceToken },
      );
      await this.invalidateCaches(entry.authorHandle, entry.name);
      if (entry.visibility === 'public') { await this.rebuildIndex(); }
    });
  }

  /**
   * Idempotently migrate legacy tenant-keyed ownership (`authorNamespaceId`)
   * to explicit `RegistryPublisherPrincipal` IDs and persist the `_handles/` index.
   */
  async migratePublisherOwnership(
    mapping: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
  ): Promise<{ migratedPackages: number; skippedPackages: number; migratedHandles: number }> {
    const lookup = (id: string): string | undefined =>
      mapping instanceof Map ? mapping.get(id) : (mapping as Readonly<Record<string, string>>)[id];

    const allPaths = await this.storage.list(`${STORAGE_PREFIX}/packages/`);
    const metaPaths = allPaths.filter((p) => p.endsWith('/meta.json'));

    let migratedPackages = 0;
    let skippedPackages = 0;
    let migratedHandles = 0;
    let rebuildRequired = false;
    const touchedHandles = new Map<string, { handle: string; from: string; to: string }>();

    for (const metaPath of metaPaths) {
      const raw = await this.storage.read(metaPath);
      if (!raw) { continue; }
      const parsed = JSON.parse(raw.toString('utf8')) as StoredRegistryEntry;
      const mappedFromCurrent = lookup(parsed.authorNamespaceId);
      const alreadyMigratedFrom = parsed.legacyAuthorNamespaceId
        ? lookup(parsed.legacyAuthorNamespaceId)
        : undefined;

      // Recoverable idempotency: if a previous run migrated meta.json before failing
      // to write _handles/<handle>.json or rebuild the index, keep tracking this handle.
      if (alreadyMigratedFrom && parsed.authorNamespaceId === alreadyMigratedFrom) {
        touchedHandles.set(parsed.authorHandle.toLowerCase(), {
          handle: parsed.authorHandle,
          from: parsed.legacyAuthorNamespaceId!,
          to: alreadyMigratedFrom,
        });
        if (parsed.visibility === 'public') {
          rebuildRequired = true;
        }
        skippedPackages += 1;
        continue;
      }

      if (!mappedFromCurrent || mappedFromCurrent === parsed.authorNamespaceId) {
        skippedPackages += 1;
        continue;
      }

      const previousOwner = parsed.authorNamespaceId;
      await this.withHandleLock(parsed.authorHandle, () =>
        this.withDistributedWriteLock(parsed.authorHandle, parsed.name, async (writeLock) => {
          const latest = await this.loadEntry(parsed.authorHandle, parsed.name);
          if (!latest) {
            skippedPackages += 1;
            return;
          }
          if (latest.authorNamespaceId === mappedFromCurrent && latest.legacyAuthorNamespaceId === previousOwner) {
            touchedHandles.set(latest.authorHandle.toLowerCase(), {
              handle: latest.authorHandle,
              from: previousOwner,
              to: mappedFromCurrent,
            });
            if (latest.visibility === 'public') { rebuildRequired = true; }
            skippedPackages += 1;
            return;
          }
          if (latest.authorNamespaceId !== previousOwner) {
            skippedPackages += 1;
            return;
          }
          const updated: StoredRegistryEntry = {
            ...latest,
            authorNamespaceId: mappedFromCurrent,
            legacyAuthorNamespaceId: latest.legacyAuthorNamespaceId ?? previousOwner,
            _writeFenceToken: (latest._writeFenceToken ?? 0) + 1,
            updatedAt: new Date().toISOString(),
          };
          await this.saveEntry(latest.authorHandle, latest.name, updated, {
            writeLock,
            expectedWriteFenceToken: latest._writeFenceToken ?? 0,
          });
          await this.invalidateCaches(latest.authorHandle, latest.name);
          migratedPackages += 1;
          if (latest.visibility === 'public') { rebuildRequired = true; }
          touchedHandles.set(latest.authorHandle.toLowerCase(), {
            handle: latest.authorHandle,
            from: previousOwner,
            to: mappedFromCurrent,
          });
        }),
      );
    }

    for (const { handle, from, to } of touchedHandles.values()) {
      await this.withHandleLock(handle, async () => {
        const existingOwner = await this.loadHandleOwner(handle);
        if (!existingOwner || existingOwner.publisherId === from) {
          const record: HandleOwnerRecord = {
            handle: existingOwner?.handle ?? handle.toLowerCase(),
            publisherId: to,
            createdAt: existingOwner?.createdAt ?? new Date().toISOString(),
            migratedFromNamespaceId: existingOwner?.migratedFromNamespaceId ?? from,
          };
          await this.storage.write(this.handleOwnerPath(handle), Buffer.from(JSON.stringify(record)));
          migratedHandles += 1;
        }
      });
    }

    if (rebuildRequired) {
      await this.rebuildIndex();
    }

    return { migratedPackages, skippedPackages, migratedHandles };
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private handleOwnerPath(handle: string): string {
    return `${STORAGE_PREFIX}/_handles/${handle.toLowerCase()}.json`;
  }

  private async loadHandleOwner(handle: string): Promise<HandleOwnerRecord | null> {
    const raw = await this.storage.read(this.handleOwnerPath(handle));
    if (!raw) { return null; }
    return JSON.parse(raw.toString('utf8')) as HandleOwnerRecord;
  }

  private async ensureHandleOwnerRecord(handle: string, publisherId: string): Promise<void> {
    const existing = await this.loadHandleOwner(handle);
    if (existing) { return; }
    const record: HandleOwnerRecord = {
      handle: handle.toLowerCase(),
      publisherId,
      createdAt: new Date().toISOString(),
    };
    const payload = Buffer.from(JSON.stringify(record));
    if (typeof this.storage.writeIfNotExists === 'function') {
      await this.storage.writeIfNotExists(this.handleOwnerPath(handle), payload);
    } else {
      await this.storage.write(this.handleOwnerPath(handle), payload);
    }
  }

  private async claimHandleOwner(handle: string, publisherId: string): Promise<void> {
    const record: HandleOwnerRecord = {
      handle: handle.toLowerCase(),
      publisherId,
      createdAt: new Date().toISOString(),
    };
    const payload = Buffer.from(JSON.stringify(record));
    if (typeof this.storage.writeIfNotExists === 'function') {
      const claimed = await this.storage.writeIfNotExists(this.handleOwnerPath(handle), payload);
      if (!claimed) {
        const owner = await this.loadHandleOwner(handle);
        if (owner && owner.publisherId !== publisherId) {
          throw Object.assign(
            new Error(`Namespace ${publisherId} does not own handle ${handle}`),
            { code: 'FORBIDDEN' },
          );
        }
      }
      return;
    }
    const existing = await this.loadHandleOwner(handle);
    if (existing && existing.publisherId !== publisherId) {
      throw Object.assign(
        new Error(`Namespace ${publisherId} does not own handle ${handle}`),
        { code: 'FORBIDDEN' },
      );
    }
    if (!existing) {
      await this.storage.write(this.handleOwnerPath(handle), payload);
    }
  }

  private metaPath(handle: string, name: string): string {
    return `${STORAGE_PREFIX}/packages/${handle}/${name}/meta.json`;
  }

  private promotionsDir(handle: string, name: string): string {
    return `${STORAGE_PREFIX}/packages/${handle}/${name}/promotions/`;
  }

  private promotionMarkerPath(
    handle: string,
    name: string,
    channel: RegistryChannel,
    revision: number,
  ): string {
    return `${this.promotionsDir(handle, name)}${channel}/rev-${revision}.json`;
  }

  private versionStorageSegment(version: string): string {
    return `v-${createHash('sha256').update(version, 'utf8').digest('hex')}`;
  }

  private tarballPath(handle: string, name: string, version: string): string {
    return `${STORAGE_PREFIX}/packages/${handle}/${name}/${this.versionStorageSegment(version)}.tgz`;
  }

  private legacyTarballPath(handle: string, name: string, version: string): string {
    return `${STORAGE_PREFIX}/packages/${handle}/${name}/${version}.tgz`;
  }

  private hexVersionTarballPath(handle: string, name: string, version: string): string {
    const legacySegment = `v-${Buffer.from(version, 'utf8').toString('hex')}`;
    return `${STORAGE_PREFIX}/packages/${handle}/${name}/${legacySegment}.tgz`;
  }

  private async readPreviousHexTarball(handle: string, name: string, version: string): Promise<Buffer | null> {
    try {
      return await this.storage.read(this.hexVersionTarballPath(handle, name, version));
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENAMETOOLONG') {
        return null;
      }
      throw error;
    }
  }

  private sigPath(handle: string, name: string, version: string): string {
    return `${STORAGE_PREFIX}/packages/${handle}/${name}/${this.versionStorageSegment(version)}.sig`;
  }

  private async loadEntry(handle: string, name: string): Promise<StoredRegistryEntry | null> {
    const raw = await this.storage.read(this.metaPath(handle, name));
    if (!raw) { return null; }
    const parsed = JSON.parse(raw.toString()) as StoredRegistryEntry;
    return this.reconcileEntryWithPromotionMarkers(parsed, handle, name);
  }

  /**
   * Reconcile `meta.json` against immutable per-revision promotion markers
   * (`promotions/<channel>/rev-<N>.json`). Because `IStorage` exposes no
   * conditional write / CAS primitive, a stalled writer can finish overwriting
   * `meta.json` after its lease expires; treating committed markers as
   * authoritative ensures reads and recovery never observe a stale promotion
   * pointer or conflicting `committedPromotions` record.
   */
  private async reconcileEntryWithPromotionMarkers(
    entry: StoredRegistryEntry,
    handle: string = entry.authorHandle,
    name: string = entry.name,
    prelistedMarkerPaths?: readonly string[],
  ): Promise<StoredRegistryEntry> {
    const highestByChannel = new Map<RegistryChannel, PromotionMarker>();
    const markersByKey = new Map<string, PromotionMarker>();

    const recordMarker = (marker: PromotionMarker): void => {
      if (
        !VALID_CHANNELS.has(marker.channel) ||
        typeof marker.revision !== 'number' ||
        !Number.isInteger(marker.revision) ||
        marker.revision < 1 ||
        typeof marker.version !== 'string' ||
        typeof marker.integrity !== 'string'
      ) {
        return;
      }
      markersByKey.set(`${marker.channel}:${marker.revision}`, marker);
      const prev = highestByChannel.get(marker.channel);
      if (!prev || marker.revision > prev.revision) {
        highestByChannel.set(marker.channel, marker);
      }
    };

    if (prelistedMarkerPaths) {
      if (prelistedMarkerPaths.length === 0) {
        return entry;
      }
      for (const markerPath of prelistedMarkerPaths) {
        const match = PROMOTION_MARKER_PATH_RE.exec(markerPath);
        if (!match) { continue; }
        const raw = await this.storage.read(markerPath);
        if (!raw) { continue; }
        recordMarker(JSON.parse(raw.toString('utf8')) as PromotionMarker);
      }
    } else {
      // Probe contiguous promotion markers via O(1) point reads so loadEntry()
      // avoids directory listings on hot paths while still detecting committed
      // markers at or ahead of the revision recorded in meta.json.
      const readMarker = async (channel: RegistryChannel, revision: number): Promise<PromotionMarker | null> => {
        if (revision < 1) { return null; }
        const key = `${channel}:${revision}`;
        const cached = markersByKey.get(key);
        if (cached) { return cached; }
        const raw = await this.storage.read(this.promotionMarkerPath(handle, name, channel, revision));
        if (!raw) { return null; }
        const marker = JSON.parse(raw.toString('utf8')) as PromotionMarker;
        recordMarker(marker);
        return marker;
      };

      for (const channel of VALID_CHANNELS) {
        const baseRev = entry.channels?.[channel]?.revision ?? 0;
        if (baseRev >= 1) {
          await readMarker(channel, baseRev);
        }
        let nextRev = baseRev + 1;
        while (await readMarker(channel, nextRev)) {
          nextRev += 1;
        }
      }

      if (entry.committedPromotions) {
        for (const item of entry.committedPromotions) {
          await readMarker(item.channel, item.revision);
        }
      }
    }

    if (highestByChannel.size === 0) {
      return entry;
    }

    let changed = false;
    const nextChannels: Partial<Record<RegistryChannel, RegistryChannelPointer>> = {
      ...(entry.channels ?? {}),
    };
    let nextMeta = entry.meta;
    let nextVisibility = entry.visibility;
    let nextPrimaryKind = entry.primaryKind;
    let nextWriteFenceToken = entry._writeFenceToken ?? 0;

    for (const [channel, marker] of highestByChannel) {
      const currentPointer = nextChannels[channel];
      const pointerBehindOrConflicting =
        !currentPointer ||
        marker.revision > currentPointer.revision ||
        (marker.revision === currentPointer.revision &&
          (currentPointer.version !== marker.version ||
            currentPointer.updatedAt !== marker.updatedAt ||
            currentPointer.updatedBy !== marker.updatedBy));

      if (pointerBehindOrConflicting) {
        nextChannels[channel] = {
          channel: marker.channel,
          version: marker.version,
          revision: marker.revision,
          updatedAt: marker.updatedAt,
          updatedBy: marker.updatedBy,
        };
        if (channel === 'stable') {
          const targetVersion = entry.versions.find(v => v.version === marker.version);
          if (targetVersion) {
            nextMeta = targetVersion.meta ?? nextMeta;
            nextVisibility = targetVersion.visibility ?? nextVisibility;
            nextPrimaryKind = targetVersion.primaryKind ?? nextPrimaryKind;
          }
        }
        changed = true;
      }

      if ((marker.writeFenceToken ?? 0) > nextWriteFenceToken) {
        nextWriteFenceToken = marker.writeFenceToken!;
        changed = true;
      }
    }

    // Replace any conflicting committedPromotions entries with the authoritative
    // immutable marker for the same (channel, revision), and ensure each highest
    // committed marker is represented for outbox reconciliation.
    let nextCommitted = entry.committedPromotions ? [...entry.committedPromotions] : undefined;
    if (nextCommitted) {
      for (let i = 0; i < nextCommitted.length; i += 1) {
        const item = nextCommitted[i]!;
        const marker = markersByKey.get(`${item.channel}:${item.revision}`);
        if (
          marker &&
          (item.version !== marker.version ||
            item.integrity !== marker.integrity ||
            item.updatedBy !== marker.updatedBy ||
            item.updatedAt !== marker.updatedAt)
        ) {
          nextCommitted[i] = {
            channel: marker.channel,
            revision: marker.revision,
            version: marker.version,
            integrity: marker.integrity,
            updatedBy: marker.updatedBy,
            updatedAt: marker.updatedAt,
          };
          changed = true;
        }
      }
    }

    for (const marker of highestByChannel.values()) {
      const hasMatch = nextCommitted?.some(
        item =>
          item.channel === marker.channel &&
          item.revision === marker.revision &&
          item.version === marker.version &&
          item.integrity === marker.integrity &&
          item.updatedBy === marker.updatedBy &&
          item.updatedAt === marker.updatedAt,
      );
      if (!hasMatch) {
        nextCommitted = appendCommittedPromotion(nextCommitted, {
          channel: marker.channel,
          revision: marker.revision,
          version: marker.version,
          integrity: marker.integrity,
          updatedBy: marker.updatedBy,
          updatedAt: marker.updatedAt,
        });
        changed = true;
      }
    }

    if (!changed) {
      return entry;
    }

    return {
      ...entry,
      channels: nextChannels,
      meta: nextMeta,
      visibility: nextVisibility,
      primaryKind: nextPrimaryKind,
      ...(nextCommitted !== undefined ? { committedPromotions: nextCommitted } : {}),
      _writeFenceToken: nextWriteFenceToken,
    };
  }

  private async saveEntry(
    handle: string,
    name: string,
    entry: StoredRegistryEntry,
    fence?: SaveEntryFence,
  ): Promise<void> {
    if (fence) {
      await this.assertWriteLockHeld(fence.writeLock.lockKey, fence.writeLock.owner);

      const latest = await this.loadEntry(handle, name);
      if (fence.expectedChannelRevision) {
        const { channel, revision: expectedRevision } = fence.expectedChannelRevision;
        const actualRevision = latest?.channels?.[channel]?.revision ?? 0;
        if (actualRevision !== expectedRevision) {
          throw Object.assign(
            new Error(
              `Channel ${channel} revision mismatch before commit: expected ${expectedRevision}, actual ${actualRevision}`,
            ),
            {
              code: 'CHANNEL_REVISION_CONFLICT',
              statusCode: 409,
              hint: `Re-read the current ${channel} channel pointer and retry with expectedRevision ${actualRevision}.`,
            },
          );
        }
      }

      if (fence.expectedWriteFenceToken !== undefined) {
        const actualFenceToken = latest?._writeFenceToken ?? 0;
        if (actualFenceToken !== fence.expectedWriteFenceToken) {
          throw Object.assign(
            new Error(
              `Write fence token conflict for ${handle}/${name}: expected ${fence.expectedWriteFenceToken}, actual ${actualFenceToken}`,
            ),
            {
              code: 'REGISTRY_WRITE_LOCK_LOST',
              statusCode: 409,
              hint: 'Retry the operation because another writer modified the package concurrently.',
            },
          );
        }
      }

      if (fence.promotionMarker) {
        const markerPath = this.promotionMarkerPath(
          handle,
          name,
          fence.promotionMarker.channel,
          fence.promotionMarker.nextRevision,
        );
        if (await this.storage.exists(markerPath)) {
          throw Object.assign(
            new Error(
              `Channel ${fence.promotionMarker.channel} revision ${fence.promotionMarker.nextRevision} already committed`,
            ),
            {
              code: 'CHANNEL_REVISION_CONFLICT',
              statusCode: 409,
              hint: `Re-read the current ${fence.promotionMarker.channel} channel pointer and retry with the latest expectedRevision.`,
            },
          );
        }
      }

      // Re-verify write lock right before writing marker/meta.json in case storage reads stalled.
      await this.assertWriteLockHeld(fence.writeLock.lockKey, fence.writeLock.owner);
    }

    if (fence?.promotionMarker) {
      if (typeof this.storage.writeIfNotExists !== 'function') {
        throw createChannelCasUnsupportedError();
      }
      const markerPath = this.promotionMarkerPath(
        handle,
        name,
        fence.promotionMarker.channel,
        fence.promotionMarker.nextRevision,
      );
      const marker: PromotionMarker = {
        channel: fence.promotionMarker.channel,
        revision: fence.promotionMarker.nextRevision,
        version: fence.promotionMarker.version,
        integrity: fence.promotionMarker.integrity,
        updatedAt: fence.promotionMarker.updatedAt,
        updatedBy: fence.promotionMarker.updatedBy,
        writeFenceToken: entry._writeFenceToken,
        writerOwner: fence.writeLock.owner,
      };
      const markerContent = Buffer.from(JSON.stringify(marker, null, 2), 'utf8');
      const created = await this.storage.writeIfNotExists(markerPath, markerContent);
      if (!created) {
        const existingMarkerRaw = await this.storage.read(markerPath);
        let existingWriterOwner: string | undefined;
        if (existingMarkerRaw) {
          try {
            const existingMarker = JSON.parse(existingMarkerRaw.toString('utf8')) as Partial<PromotionMarker>;
            existingWriterOwner = existingMarker.writerOwner;
          } catch {
            existingWriterOwner = undefined;
          }
        }
        if (
          !existingMarkerRaw ||
          existingWriterOwner !== fence.writeLock.owner ||
          !existingMarkerRaw.equals(markerContent)
        ) {
          throw Object.assign(
            new Error(
              `Channel ${fence.promotionMarker.channel} revision ${fence.promotionMarker.nextRevision} already committed by another writer`,
            ),
            {
              code: 'CHANNEL_REVISION_CONFLICT',
              statusCode: 409,
              hint: `Re-read the current ${fence.promotionMarker.channel} channel pointer and retry with the latest expectedRevision.`,
            },
          );
        }
      }
    }

    await this.storage.write(this.metaPath(handle, name), Buffer.from(JSON.stringify(entry, null, 2)));

    if (fence) {
      // Fail closed before activating outbox if lock was lost mid-write.
      await this.assertWriteLockHeld(fence.writeLock.lockKey, fence.writeLock.owner);
    }
  }

  private async requireEntry(handle: string, name: string): Promise<StoredRegistryEntry> {
    const entry = await this.loadEntry(handle, name);
    if (!entry) {
      throw Object.assign(new Error(`Package ${handle}/${name} not found`), { code: 'PACKAGE_NOT_FOUND' });
    }
    return entry;
  }

  private async invalidateCaches(handle: string, name: string): Promise<void> {
    await this.cache.delete(`registry:pkg:${handle}/${name}`);
    const generation = await this.cache.get<string>('registry:search:generation') ?? '0';
    await this.cache.delete(`registry:search:${generation}:catalog-index`);
    await this.cache.delete('registry:search:__index');
    await this.cache.set('registry:search:generation', `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  }

  private async rebuildIndex(generation?: string): Promise<RegistryPackageSummary[]> {
    const cacheGeneration = generation ?? (await this.cache.get<string>('registry:search:generation')) ?? '0';
    const paths = await this.storage.list(`${STORAGE_PREFIX}/packages/`);
    const markersByPkg = groupPromotionMarkersByPackage(paths);
    const summaries: RegistryPackageSummary[] = [];

    for (const path of paths.filter(p => p.endsWith('/meta.json'))) {
      const raw = await this.storage.read(path);
      if (!raw) { continue; }
      const parsed = JSON.parse(raw.toString()) as StoredRegistryEntry;
      const pkgMarkers = markersByPkg.get(this.promotionsDir(parsed.authorHandle, parsed.name)) ?? [];
      const entry = await this.reconcileEntryWithPromotionMarkers(parsed, parsed.authorHandle, parsed.name, pkgMarkers);
      if (entry.deprecated) { continue; }

      const publicVersions = entry.versions.filter(v => !v.yanked && (v.visibility ?? 'private') === 'public');
      const latest = selectChannelVersion(entry, publicVersions, 'stable');
      if (!latest) { continue; }
      const publicVersionSet = new Set(publicVersions.map(v => v.version));
      const stableVersion = resolveStableVersion(entry, publicVersions);
      const publicChannels = entry.channels
        ? Object.fromEntries(
          Object.entries(entry.channels).filter(([, pointer]) => pointer && publicVersionSet.has(pointer.version)),
        ) as Partial<Record<RegistryChannel, RegistryChannelPointer>>
        : undefined;

      const stats = await this.getStats(entry.authorHandle, entry.name);
      const meta = latest.meta ?? entry.meta;
      const identity = meta.identity ?? entry.meta.identity;
      summaries.push({
        handle: entry.authorHandle,
        name: entry.name,
        fullName: `${entry.authorHandle}/${entry.name}`,
        ...(identity ? { identity } : {}),
        version: latest.version,
        ...(stableVersion !== undefined ? { stableVersion } : {}),
        ...(publicChannels && Object.keys(publicChannels).length > 0 ? { channels: publicChannels } : {}),
        ...(entry.deprecated ? { deprecated: true } : {}),
        ...(entry.deprecateMessage !== undefined ? { deprecateMessage: entry.deprecateMessage } : {}),
        description: meta.description,
        author: meta.author,
        keywords: meta.keywords,
        primaryKind: latest.primaryKind ?? entry.primaryKind ?? 'plugin',
        featured: entry.featured,
        badges: entry.badges,
        trust: entry.trust,
        installs: stats.installs,
        publishedAt: latest.publishedAt,
      });
    }

    summaries.sort((a, b) => (b.featured ? 1 : 0) - (a.featured ? 1 : 0) || b.installs - a.installs);
    await this.cache.set(`registry:search:${cacheGeneration}:catalog-index`, summaries, CACHE_TTL_SEARCH);

    const indexPath = `${STORAGE_PREFIX}/index.json`;
    await this.storage.write(indexPath, Buffer.from(JSON.stringify(summaries, null, 2)));

    return summaries;
  }

  private signTarball(
    tarball: Buffer,
    integrity: string,
    handle: string,
    name: string,
    version: string,
  ): EntitySignature {
    const payload = Buffer.from(JSON.stringify({ integrity, pkg: `${handle}/${name}@${version}` }));
    // Ed25519 uses its own internal hash — algorithm must be null
    const sig = cryptoSign(null, payload, { key: this.signingPrivateKey!, format: 'pem' });
    return {
      algorithm: 'ed25519',
      value: sig.toString('base64'),
      signer: 'kb-labs-platform',
      signedAt: new Date().toISOString(),
      verifiedChecks: ['integrity'],
    };
  }
}

function groupPromotionMarkersByPackage(paths: readonly string[]): Map<string, string[]> {
  const byPkg = new Map<string, string[]>();
  for (const path of paths) {
    const idx = path.indexOf('/promotions/');
    if (idx === -1) { continue; }
    if (!PROMOTION_MARKER_PATH_RE.test(path)) { continue; }
    const dir = path.slice(0, idx + '/promotions/'.length);
    let list = byPkg.get(dir);
    if (!list) {
      list = [];
      byPkg.set(dir, list);
    }
    list.push(path);
  }
  return byPkg;
}

function shareTokenCacheKey(token: string): string {
  return `registry:sharetoken:sha256:${createHash('sha256').update(token).digest('hex')}`;
}
