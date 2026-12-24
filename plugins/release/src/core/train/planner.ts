/**
 * Unified Release Train Planner.
 *
 * Produces a sealed 4-track `kb.release-train/1` plan covering:
 *  1. `platform`    — sealed platform candidate bundle & npm dist-tag
 *  2. `images`      — 8 GHCR platform images (NEVER `latest` on canary)
 *  3. `native`      — macOS Studio native assets
 *  4. `marketplace` — changed-only allowlisted packages reusing unchanged exact pins
 *
 * Also computes:
 *  - `breakingChanges`: auto-detected from commits (`!:` / `BREAKING CHANGE:`)
 *    and SemVer major bumps, with explicit overrides (`source: 'explicit'`) always
 *    winning and sealed into `planSha256`.
 *  - `compatibilityMatrix`: machine-readable compatibility matrix derived from
 *    resolved breaking changes and target versions/ranges.
 */

import semver from 'semver';
import {
  DEFAULT_GHCR_IMAGES,
  DEFAULT_STUDIO_NATIVE_ASSETS,
  TRAIN_MANIFEST_SCHEMA,
  type BreakingChangeEntry,
  type BreakingChangeOverride,
  type CompatibilityClassification,
  type CompatibilityMatrix,
  type CompatibilityMatrixEntry,
  type MarketplaceDefaultPin,
  type MarketplacePackageSelection,
  type ReleaseTrainManifest,
} from '../../contracts/schema/train.schema.js';
import { assertNoCredentialFields, sealTrainManifest, sha256Hex } from './manifest.js';
import { findLatestPromotedTrain, saveTrainManifest } from './store.js';
import {
  ReleaseTrainError,
  type CommitSummaryInput,
  type PlanReleaseTrainInput,
} from './types.js';

const CONVENTIONAL_BREAKING_HEADER_RE = /^[a-z]+(?:\([^)]+\))?!:/i;
const BREAKING_FOOTER_RE = /(?:^|\n)BREAKING[ -]CHANGE:/i;

/**
 * Parse repeatable CLI `--breaking <target[:reason]>` flag.
 * Handles scoped npm package names like `@kb-labs/mind:removed legacy API`.
 */
export function parseBreakingFlag(raw: string): BreakingChangeOverride {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ReleaseTrainError('TRAIN_INVALID_FLAG', '--breaking value must not be empty.');
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return { target: trimmed, breaking: true };
  }
  const target = trimmed.slice(0, colonIdx).trim();
  const reason = trimmed.slice(colonIdx + 1).trim();
  if (!target) {
    throw new ReleaseTrainError('TRAIN_INVALID_FLAG', `Invalid --breaking flag "${raw}": missing target.`);
  }
  return {
    target,
    breaking: true,
    ...(reason ? { reason } : {}),
  };
}

export function isBreakingCommit(commit: CommitSummaryInput): boolean {
  if (commit.breaking && commit.breaking.length > 0) {
    return true;
  }
  if (commit.header && CONVENTIONAL_BREAKING_HEADER_RE.test(commit.header.trim())) {
    return true;
  }
  if (CONVENTIONAL_BREAKING_HEADER_RE.test(commit.subject.trim())) {
    return true;
  }
  if (commit.body && BREAKING_FOOTER_RE.test(commit.body)) {
    return true;
  }
  return false;
}

export interface ResolveBreakingChangesInput {
  commits?: CommitSummaryInput[];
  semverBumps?: Array<{ target: string; bump: 'patch' | 'minor' | 'major' | 'none'; reason?: string }>;
  overrides?: BreakingChangeOverride[];
}

/**
 * Resolve effective breaking-change entries deterministically.
 * Priority: explicit override (`source: 'explicit'`) > auto-detected commit > semver major.
 */
export function resolveBreakingChanges(input: ResolveBreakingChangesInput): BreakingChangeEntry[] {
  const byTarget = new Map<string, BreakingChangeEntry>();

  // 1. SemVer major bumps (auto-detected)
  for (const item of input.semverBumps ?? []) {
    if (item.bump === 'major') {
      byTarget.set(item.target, {
        target: item.target,
        breaking: true,
        source: 'semver',
        reason: item.reason ?? `Major SemVer bump on ${item.target}`,
      });
    }
  }

  // 2. Conventional commit markers (`!:`, `BREAKING CHANGE:`, parsed `breaking[]`)
  for (const commit of input.commits ?? []) {
    if (!isBreakingCommit(commit)) {
      continue;
    }
    const target = commit.target ?? commit.scope ?? 'platform';
    const firstNote = commit.breaking?.[0];
    const reason = firstNote?.summary ?? commit.header ?? commit.subject;
    byTarget.set(target, {
      target,
      breaking: true,
      source: 'commit',
      reason,
      ...(firstNote?.notes ? { migrationHint: firstNote.notes } : {}),
      commitSha: commit.sha,
    });
  }

  // 3. Explicit overrides always win — both promoting to breaking and clearing false positives.
  for (const override of input.overrides ?? []) {
    const existing = byTarget.get(override.target);
    byTarget.set(override.target, {
      target: override.target,
      breaking: override.breaking,
      source: 'explicit',
      reason: override.reason ?? (override.breaking ? existing?.reason ?? `Explicitly marked breaking` : `Explicitly marked non-breaking`),
      ...(override.migrationHint ? { migrationHint: override.migrationHint } : {}),
      ...(existing?.commitSha ? { commitSha: existing.commitSha } : {}),
    });
  }

  return [...byTarget.values()].sort((a, b) => a.target.localeCompare(b.target));
}

export interface BuildCompatibilityMatrixInput {
  platformVersion: string;
  sdkVersion?: string;
  images: string[];
  nativeAssetsVersion: string;
  marketplace: MarketplacePackageSelection[];
  breakingChanges: BreakingChangeEntry[];
}

function defaultPlatformRange(platformVersion: string, breaking: boolean): string {
  const parsed = semver.parse(platformVersion);
  if (!parsed) {
    return `>=${platformVersion}`;
  }
  if (breaking) {
    return `>=${platformVersion} <${parsed.major + 1}.0.0`;
  }
  return `^${parsed.major}.${parsed.minor}.0`;
}

function rangeSatisfiesPlatform(range: string, platformVersion: string): boolean {
  try {
    return semver.satisfies(platformVersion, range, { includePrerelease: true });
  } catch {
    return true;
  }
}

export function buildCompatibilityMatrix(input: BuildCompatibilityMatrixInput): CompatibilityMatrix {
  const breakingMap = new Map<string, BreakingChangeEntry>();
  for (const entry of input.breakingChanges) {
    breakingMap.set(entry.target, entry);
  }

  const platformBreakingEntry = breakingMap.get('platform');
  const hasAnyBreaking = input.breakingChanges.some((entry) => entry.breaking);
  const platformIsBreaking = platformBreakingEntry?.breaking === true;
  const upgradeClass = hasAnyBreaking ? 'breaking-migration' : 'drop-in';
  const classification: CompatibilityClassification = hasAnyBreaking ? 'breaking-migration' : 'compatible';

  const entries: CompatibilityMatrixEntry[] = [];

  // Platform row
  entries.push({
    target: 'platform',
    kind: 'platform',
    version: input.platformVersion,
    platformRange: defaultPlatformRange(input.platformVersion, platformIsBreaking),
    ...(input.sdkVersion ? { sdkRange: `^${input.sdkVersion}` } : {}),
    status: platformIsBreaking ? 'requires-update' : 'compatible',
    breaking: platformIsBreaking,
    ...(platformBreakingEntry?.migrationHint || (platformIsBreaking && platformBreakingEntry?.reason)
      ? { migrationHint: platformBreakingEntry.migrationHint ?? platformBreakingEntry.reason }
      : {}),
  });

  // Image rows (all 8)
  for (const image of input.images) {
    const imgBreak = breakingMap.get(image);
    const isBreaking = imgBreak?.breaking ?? platformIsBreaking;
    entries.push({
      target: image,
      kind: 'image',
      version: input.platformVersion,
      platformRange: defaultPlatformRange(input.platformVersion, isBreaking),
      status: isBreaking ? 'requires-update' : 'compatible',
      breaking: isBreaking,
      ...(imgBreak?.migrationHint ?? platformBreakingEntry?.migrationHint
        ? { migrationHint: imgBreak?.migrationHint ?? platformBreakingEntry?.migrationHint }
        : {}),
    });
  }

  // Native row
  const nativeBreak = breakingMap.get('native') ?? breakingMap.get('studio-native-macos');
  const nativeIsBreaking = nativeBreak?.breaking ?? platformIsBreaking;
  entries.push({
    target: 'studio-native-macos',
    kind: 'native',
    version: input.nativeAssetsVersion,
    platformRange: defaultPlatformRange(input.platformVersion, nativeIsBreaking),
    status: nativeIsBreaking ? 'requires-update' : 'compatible',
    breaking: nativeIsBreaking,
    ...(nativeBreak?.migrationHint ?? platformBreakingEntry?.migrationHint
      ? { migrationHint: nativeBreak?.migrationHint ?? platformBreakingEntry?.migrationHint }
      : {}),
  });

  // Marketplace package rows (plugins & adapters)
  for (const pkg of input.marketplace) {
    const pkgBreak = breakingMap.get(pkg.package);
    const isBreaking = pkgBreak?.breaking === true;
    const declaredRange = pkg.platformRange ?? defaultPlatformRange(input.platformVersion, isBreaking);
    const effectiveRange = isBreaking
      ? `>=${input.platformVersion}`
      : declaredRange;

    let status: CompatibilityMatrixEntry['status'] = 'compatible';
    if (isBreaking) {
      status = 'requires-update';
    } else if (platformIsBreaking && pkg.platformRange && !rangeSatisfiesPlatform(pkg.platformRange, input.platformVersion)) {
      status = 'incompatible';
    } else if (platformIsBreaking) {
      status = 'requires-update';
    }

    const migrationHint =
      pkgBreak?.migrationHint ??
      (isBreaking
        ? pkgBreak?.reason ?? `Update ${pkg.package} to ${pkg.version}`
        : status === 'incompatible'
          ? `Current range ${pkg.platformRange} does not satisfy ${input.platformVersion}`
          : undefined);

    entries.push({
      target: pkg.package,
      kind: pkg.kind,
      version: pkg.version,
      platformRange: effectiveRange,
      ...(pkg.sdkRange ? { sdkRange: pkg.sdkRange } : {}),
      status,
      breaking: isBreaking,
      ...(migrationHint ? { migrationHint } : {}),
    });
  }

  return {
    platformVersion: input.platformVersion,
    ...(input.sdkVersion ? { sdkVersion: input.sdkVersion } : {}),
    upgradeClass,
    classification,
    entries,
  };
}

/**
 * Classify a CompatibilityMatrix as `compatible` (no breaking targets) or
 * `breaking-migration` (at least one breaking target), supporting older
 * serialized matrices that only contain `upgradeClass` / `entries`.
 */
export function classifyCompatibilityMatrix(matrix: CompatibilityMatrix): CompatibilityClassification {
  if (matrix.classification === 'compatible' || matrix.classification === 'breaking-migration') {
    return matrix.classification;
  }
  if (matrix.upgradeClass === 'breaking-migration' || matrix.entries.some((entry) => entry.breaking)) {
    return 'breaking-migration';
  }
  return 'compatible';
}

function validateChannelVersion(channel: 'canary' | 'stable', version: string): void {
  const parsed = semver.valid(version);
  if (!parsed) {
    throw new ReleaseTrainError(
      'TRAIN_INVALID_VERSION',
      `Version "${version}" is not valid SemVer.`,
    );
  }
  const pre = semver.prerelease(version);
  if (channel === 'canary' && (!pre || pre.length === 0)) {
    throw new ReleaseTrainError(
      'TRAIN_CANARY_REQUIRES_PRERELEASE',
      `Canary train version "${version}" must be a prerelease version (e.g. 1.8.0-canary.42).`,
    );
  }
  if (channel === 'stable' && pre && pre.length > 0) {
    throw new ReleaseTrainError(
      'TRAIN_STABLE_REJECTS_PRERELEASE',
      `Stable train version "${version}" must not be a prerelease version.`,
    );
  }
}

export function planReleaseTrain(input: PlanReleaseTrainInput): ReleaseTrainManifest {
  assertNoCredentialFields(input);

  const now = input.now ?? new Date();
  const timestamp = now.toISOString();
  const { channel, version, commit } = input;

  validateChannelVersion(channel, version);

  if (!/^[a-f0-9]{7,64}$/i.test(commit)) {
    throw new ReleaseTrainError(
      'TRAIN_INVALID_COMMIT',
      `Commit "${commit}" must be a valid hex SHA (7-64 chars).`,
    );
  }

  const normalizedCommit = commit.toLowerCase();
  const shortSha = normalizedCommit.slice(0, 7);
  const buildNumber = input.buildNumber ?? 1;
  const trainId = `platform-${version}-${shortSha}`;

  // Images track: strictly 8 images; NEVER `:latest` on canary.
  const images = input.images ? [...input.images] : [...DEFAULT_GHCR_IMAGES];
  if (images.length !== 8) {
    throw new ReleaseTrainError(
      'TRAIN_INVALID_IMAGE_COUNT',
      `Release train requires exactly 8 GHCR images; received ${images.length}.`,
    );
  }
  const includeLatest = channel === 'stable';
  const tags = includeLatest ? [version, 'latest'] : [version];

  // Native track
  const nativeAssets = input.nativeAssets ? [...input.nativeAssets] : [...DEFAULT_STUDIO_NATIVE_ASSETS];
  const nativePrerelease = channel === 'canary';

  // Marketplace track: changed-only selection reusing unchanged exact pins.
  const published: MarketplacePackageSelection[] = [];
  const reused: MarketplacePackageSelection[] = [];
  const defaultPins: MarketplaceDefaultPin[] = [];
  const semverBumps: Array<{ target: string; bump: 'patch' | 'minor' | 'major' | 'none'; reason?: string }> = [];

  for (const candidate of input.marketplace ?? []) {
    const unchanged =
      Boolean(candidate.previousFingerprint) &&
      candidate.previousFingerprint === candidate.fingerprint &&
      Boolean(candidate.previousVersion) &&
      Boolean(candidate.previousSha256) &&
      Boolean(candidate.previousIntegrity);

    if (unchanged) {
      const reusedEntry: MarketplacePackageSelection = {
        package: candidate.package,
        kind: candidate.kind,
        version: candidate.previousVersion!,
        previousVersion: candidate.previousVersion,
        source: candidate.source,
        sha256: candidate.previousSha256!,
        integrity: candidate.previousIntegrity!,
        fingerprint: candidate.fingerprint,
        action: 'reuse',
        ...(candidate.platformRange ? { platformRange: candidate.platformRange } : {}),
        ...(candidate.sdkRange ? { sdkRange: candidate.sdkRange } : {}),
      };
      reused.push(reusedEntry);
      defaultPins.push({
        id: candidate.package,
        package: candidate.package,
        version: reusedEntry.version,
        source: reusedEntry.source,
        sha256: reusedEntry.sha256,
        integrity: reusedEntry.integrity,
      });
      continue;
    }

    let resolvedVersion: string;
    if (channel === 'canary') {
      resolvedVersion = candidate.explicitVersion ?? `${candidate.baseVersion}-canary.${buildNumber}.g${shortSha}`;
      if (!semver.prerelease(resolvedVersion)) {
        throw new ReleaseTrainError(
          'TRAIN_CANARY_REQUIRES_PRERELEASE',
          `Canary Marketplace package "${candidate.package}" must use a prerelease version (got "${resolvedVersion}").`,
        );
      }
    } else {
      resolvedVersion = candidate.explicitVersion ?? candidate.baseVersion;
      if (!semver.valid(resolvedVersion)) {
        throw new ReleaseTrainError(
          'TRAIN_INVALID_VERSION',
          `Stable Marketplace package "${candidate.package}" has invalid version "${resolvedVersion}".`,
        );
      }
      if (semver.prerelease(resolvedVersion)) {
        throw new ReleaseTrainError(
          'TRAIN_PRERELEASE_IN_STABLE',
          `Stable train must never promote prerelease Marketplace version "${candidate.package}@${resolvedVersion}".`,
        );
      }
    }

    const publishedEntry: MarketplacePackageSelection = {
      package: candidate.package,
      kind: candidate.kind,
      version: resolvedVersion,
      ...(candidate.previousVersion ? { previousVersion: candidate.previousVersion } : {}),
      source: candidate.source,
      sha256: candidate.sha256,
      integrity: candidate.integrity,
      fingerprint: candidate.fingerprint,
      action: 'publish',
      ...(candidate.platformRange ? { platformRange: candidate.platformRange } : {}),
      ...(candidate.sdkRange ? { sdkRange: candidate.sdkRange } : {}),
    };
    published.push(publishedEntry);
    defaultPins.push({
      id: candidate.package,
      package: candidate.package,
      version: publishedEntry.version,
      source: publishedEntry.source,
      sha256: publishedEntry.sha256,
      integrity: publishedEntry.integrity,
    });

    if (candidate.semverBump) {
      semverBumps.push({ target: candidate.package, bump: candidate.semverBump });
    }
  }

  // Sort marketplace lists deterministically so planSha256 never depends on input order.
  published.sort((a, b) => a.package.localeCompare(b.package));
  reused.sort((a, b) => a.package.localeCompare(b.package));
  defaultPins.sort((a, b) => a.package.localeCompare(b.package));

  // Previous successful train lookup (if repoRoot provided and not overridden).
  const previousTrain =
    input.repoRoot && (!input.previousTrainId || !input.previousCommit)
      ? findLatestPromotedTrain(input.repoRoot, channel)
      : null;

  const previousTrainId = input.previousTrainId ?? previousTrain?.trainId;
  const previousCommit = input.previousCommit ?? previousTrain?.commit;

  // Platform-level semver major bump auto-detection
  if (previousTrain && semver.valid(previousTrain.version) && semver.valid(version)) {
    const diff = semver.diff(previousTrain.version, version);
    if (diff === 'major' || diff === 'premajor') {
      semverBumps.push({
        target: 'platform',
        bump: 'major',
        reason: `Major bump from ${previousTrain.version} to ${version}`,
      });
    }
  }

  // Resolve breaking changes (commits + semver + explicit overrides winning!)
  const breakingChanges = resolveBreakingChanges({
    commits: input.commits,
    semverBumps,
    overrides: input.breakingChanges,
  });

  // Compute compatibility matrix from resolved breaking changes and all 4 tracks
  const compatibilityMatrix = buildCompatibilityMatrix({
    platformVersion: version,
    sdkVersion: input.sdkVersion,
    images,
    nativeAssetsVersion: version,
    marketplace: [...published, ...reused],
    breakingChanges,
  });

  const candidateId = `cand-${sha256Hex(`${trainId}:${normalizedCommit}`).slice(0, 12)}`;
  const marketplaceReleaseId = published.length > 0 ? `mkt-${shortSha}-${buildNumber}` : undefined;

  const unsealed: Omit<ReleaseTrainManifest, 'planSha256'> = {
    schema: TRAIN_MANIFEST_SCHEMA,
    trainId,
    channel,
    version,
    commit: normalizedCommit,
    ...(previousTrainId ? { previousTrainId } : {}),
    ...(previousCommit ? { previousCommit } : {}),
    platform: {
      candidateId,
      version,
      distTag: channel === 'canary' ? 'canary' : 'latest',
      ...(input.registry ? { registry: input.registry } : {}),
    },
    images: {
      manifest: 'platform-images.json',
      count: 8,
      images,
      tags,
      includeLatest,
    },
    native: {
      manifest: 'studio-native-macos.json',
      version,
      prerelease: nativePrerelease,
      assets: nativeAssets,
    },
    marketplace: {
      ...(marketplaceReleaseId ? { releaseId: marketplaceReleaseId } : {}),
      published,
      reused,
      defaultPins,
    },
    changelog: {
      from: previousCommit ?? `${shortSha}~1`,
      to: normalizedCommit,
    },
    breakingChanges,
    compatibilityMatrix,
    evidence: [],
    previousPointers: { ...(input.previousPointers ?? {}) },
    state: 'planned',
    createdAt: timestamp,
    updatedAt: timestamp,
  };

  const manifest = sealTrainManifest(unsealed);

  if (input.repoRoot) {
    saveTrainManifest(input.repoRoot, manifest);
  }

  return manifest;
}
