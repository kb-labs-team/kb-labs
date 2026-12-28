#!/usr/bin/env node

/**
 * Unified Release Train manifest (`kb.release-train/1`) and rollback receipt
 * (`kb.release-train-rollback/1`) schema validators and canonical digest helpers.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const RELEASE_TRAIN_MANIFEST_SCHEMA = 'kb.release-train/1';
export const RELEASE_TRAIN_ROLLBACK_SCHEMA = 'kb.release-train-rollback/1';
export const EXPECTED_IMAGE_COUNT = 8;

export const VALID_TRAIN_CHANNELS = new Set(['canary', 'stable']);
export const VALID_TRAIN_STATES = new Set([
  'planned',
  'dry-run',
  'approved',
  'building',
  'verifying',
  'staged',
  'promoted',
  'failed',
  'rolled-back',
]);
export const VALID_ROLLBACK_STATUSES = new Set(['completed', 'partial', 'failed']);
export const VALID_TRACK_NAMES = new Set(['platform', 'images', 'native', 'marketplace']);
export const VALID_COMPENSATION_STATUSES = new Set(['restored', 'skipped', 'failed']);
export const VALID_BREAKING_SOURCES = new Set(['explicit', 'commit', 'semver']);
export const VALID_UPGRADE_CLASSES = new Set(['drop-in', 'breaking-migration']);
export const VALID_COMPATIBILITY_STATUSES = new Set(['compatible', 'requires-update', 'incompatible']);

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const FULL_SHA = /^[a-f0-9]{40}$/i;
const SHA256_HEX = /^[a-f0-9]{64}$/i;
const SHA256_SRI = /^sha256-[A-Za-z0-9+/]+={0,2}$/;
const SHA512_SRI = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const SEMVER_EXACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseSemver(version) {
  if (typeof version !== 'string') return null;
  const match = SEMVER_EXACT.exec(version);
  if (!match) return null;
  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease: match[4] ?? null,
    build: match[5] ?? null,
  };
}

function isValidIsoTimestamp(value) {
  if (!isNonEmptyString(value)) return false;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const out = {};
  for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
    if (value[key] !== undefined) {
      out[key] = canonicalize(value[key]);
    }
  }
  return out;
}

export function computeCanonicalSha256(value) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(value)))
    .digest('hex');
}

export function computePlanSha256(plan) {
  if (!isPlainObject(plan)) {
    throw new Error('Plan must be a plain object to compute planSha256');
  }
  return computeCanonicalSha256(plan);
}

function validateMarketplaceEntry(entry, label, channel, errors) {
  if (!isPlainObject(entry)) {
    errors.push(`${label} must be an object`);
    return null;
  }
  const id = entry.package ?? entry.name ?? entry.identity;
  if (!isNonEmptyString(id)) {
    errors.push(`${label} must include a non-empty name, identity, or package field`);
  }
  if (!isNonEmptyString(entry.version) || !parseSemver(entry.version)) {
    errors.push(`${label} has invalid SemVer version: ${String(entry.version)}`);
  } else if (channel === 'stable' && parseSemver(entry.version).prerelease !== null) {
    errors.push(`${label} cannot use prerelease version ${entry.version} on stable channel`);
  }
  const hasDigest =
    (isNonEmptyString(entry.sha256) && SHA256_HEX.test(entry.sha256)) ||
    (isNonEmptyString(entry.integrity) && (SHA256_SRI.test(entry.integrity) || SHA512_SRI.test(entry.integrity)));
  if (!hasDigest) {
    errors.push(`${label} must include a valid sha256 hex digest or SRI integrity`);
  }
  return isNonEmptyString(id) ? id : null;
}

export function resolveBreakingChanges({ explicit = [], detected = [] } = {}) {
  const byTarget = new Map();
  // Auto-detected signals apply first (commit/semver); explicit declarations always win.
  for (const item of detected) {
    if (!isPlainObject(item) || !isNonEmptyString(item.target)) {
      throw new Error('Detected breaking change entry must be an object with a non-empty target');
    }
    const source = item.source === 'commit' || item.source === 'semver' ? item.source : 'commit';
    const existing = byTarget.get(item.target);
    if (!existing || (!existing.breaking && item.breaking)) {
      byTarget.set(item.target, {
        target: item.target,
        breaking: Boolean(item.breaking),
        reason: isNonEmptyString(item.reason) ? item.reason : `${source} signal`,
        ...(isNonEmptyString(item.migrationHint) ? { migrationHint: item.migrationHint } : {}),
        source,
      });
    }
  }
  for (const item of explicit) {
    if (!isPlainObject(item) || !isNonEmptyString(item.target)) {
      throw new Error('Explicit breaking change entry must be an object with a non-empty target');
    }
    byTarget.set(item.target, {
      target: item.target,
      breaking: Boolean(item.breaking),
      reason: isNonEmptyString(item.reason) ? item.reason : 'explicit operator declaration',
      ...(isNonEmptyString(item.migrationHint) ? { migrationHint: item.migrationHint } : {}),
      source: 'explicit',
    });
  }
  return [...byTarget.values()].sort((a, b) => a.target.localeCompare(b.target));
}

export function generateCompatibilityMatrix({
  platformVersion,
  sdkVersion,
  artifacts = [],
  breakingChanges = [],
  detectedBreakingChanges = [],
  explicitBreakingChanges = [],
} = {}) {
  if (!isNonEmptyString(platformVersion) || !parseSemver(platformVersion)) {
    throw new Error(`platformVersion must be exact SemVer, got ${JSON.stringify(platformVersion)}`);
  }
  if (sdkVersion !== undefined && (!isNonEmptyString(sdkVersion) || !parseSemver(sdkVersion))) {
    throw new Error(`sdkVersion must be exact SemVer when provided, got ${JSON.stringify(sdkVersion)}`);
  }

  // Merge breaking changes so explicit always overrides auto-detected (commit/semver).
  const detected = [
    ...detectedBreakingChanges,
    ...breakingChanges.filter((item) => item?.source !== 'explicit'),
  ];
  const explicit = [
    ...explicitBreakingChanges,
    ...breakingChanges.filter((item) => item?.source === 'explicit'),
  ];
  const resolved = resolveBreakingChanges({ explicit, detected });
  const breakingMap = new Map(resolved.map((item) => [item.target, item]));

  const defaultPlatformRange = `>=${platformVersion}`;
  const defaultSdkRange = sdkVersion ? `>=${sdkVersion}` : undefined;

  const entries = artifacts
    .map((artifact) => {
      if (!isPlainObject(artifact) || !isNonEmptyString(artifact.target)) {
        throw new Error('Compatibility matrix artifact entry must include a non-empty target');
      }
      if (!isNonEmptyString(artifact.kind)) {
        throw new Error(`Compatibility matrix artifact ${artifact.target} must include a non-empty kind`);
      }
      if (!isNonEmptyString(artifact.version) || !parseSemver(artifact.version)) {
        throw new Error(`Compatibility matrix artifact ${artifact.target} has invalid version: ${String(artifact.version)}`);
      }
      const change = breakingMap.get(artifact.target);
      const isBreaking = Boolean(change?.breaking ?? artifact.breaking ?? false);
      const status = artifact.status ?? (isBreaking ? 'requires-update' : 'compatible');
      if (!VALID_COMPATIBILITY_STATUSES.has(status)) {
        throw new Error(`Invalid compatibility status for ${artifact.target}: ${String(status)}`);
      }
      const migrationHint = change?.migrationHint ?? artifact.migrationHint;
      const sdkRange = artifact.sdkRange ?? defaultSdkRange;
      return {
        target: artifact.target,
        kind: artifact.kind,
        version: artifact.version,
        platformRange: isNonEmptyString(artifact.platformRange) ? artifact.platformRange : defaultPlatformRange,
        ...(isNonEmptyString(sdkRange) ? { sdkRange } : {}),
        status,
        breaking: isBreaking,
        ...(isNonEmptyString(migrationHint) ? { migrationHint } : {}),
      };
    })
    .sort((a, b) => a.target.localeCompare(b.target));

  const hasBreaking =
    entries.some((entry) => entry.breaking || entry.status === 'incompatible') ||
    resolved.some((change) => change.breaking);

  return {
    platformVersion,
    ...(sdkVersion !== undefined ? { sdkVersion } : {}),
    upgradeClass: hasBreaking ? 'breaking-migration' : 'drop-in',
    entries,
  };
}

function escapeMarkdownCell(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function renderCompatibilityMatrixMarkdown(matrix) {
  if (!isPlainObject(matrix)) {
    throw new Error('Compatibility matrix must be a plain object');
  }
  const header = [
    `### Compatibility Matrix (\`${matrix.upgradeClass}\`)`,
    '',
    `- Platform: \`${matrix.platformVersion}\``,
    ...(matrix.sdkVersion ? [`- SDK: \`${matrix.sdkVersion}\``] : []),
    '',
    '| Target | Kind | Version | Platform Range | SDK Range | Status | Breaking | Migration |',
    '|---|---|---|---|---|---|---|---|',
  ];
  const rows = (matrix.entries ?? []).map((entry) => {
    const sdkRange = entry.sdkRange ?? '—';
    const migration = entry.migrationHint ?? '—';
    return `| ${escapeMarkdownCell(entry.target)} | ${escapeMarkdownCell(entry.kind)} | ${escapeMarkdownCell(entry.version)} | ${escapeMarkdownCell(entry.platformRange)} | ${escapeMarkdownCell(sdkRange)} | ${escapeMarkdownCell(entry.status)} | ${entry.breaking ? 'yes' : 'no'} | ${escapeMarkdownCell(migration)} |`;
  });
  return `${[...header, ...rows].join('\n')}\n`;
}

function validateBreakingChanges(breakingChanges, errors) {
  if (!Array.isArray(breakingChanges)) {
    errors.push('breakingChanges must be an array');
    return;
  }
  const seen = new Set();
  breakingChanges.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      errors.push(`breakingChanges[${index}] must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.target)) {
      errors.push(`breakingChanges[${index}].target must be a non-empty string`);
    } else if (seen.has(entry.target)) {
      errors.push(`duplicate target ${entry.target} in breakingChanges`);
    } else {
      seen.add(entry.target);
    }
    if (typeof entry.breaking !== 'boolean') {
      errors.push(`breakingChanges[${index}].breaking must be a boolean`);
    }
    if (!isNonEmptyString(entry.reason)) {
      errors.push(`breakingChanges[${index}].reason must be a non-empty string`);
    }
    if (entry.migrationHint !== undefined && !isNonEmptyString(entry.migrationHint)) {
      errors.push(`breakingChanges[${index}].migrationHint must be a non-empty string when provided`);
    }
    if (!VALID_BREAKING_SOURCES.has(entry.source)) {
      errors.push(`breakingChanges[${index}].source must be one of explicit, commit, semver`);
    }
  });
}

function validateCompatibilityMatrix(matrix, errors) {
  if (!isPlainObject(matrix)) {
    errors.push('compatibilityMatrix must be an object');
    return;
  }
  if (!isNonEmptyString(matrix.platformVersion) || !parseSemver(matrix.platformVersion)) {
    errors.push(`compatibilityMatrix.platformVersion must be exact SemVer, got ${JSON.stringify(matrix.platformVersion)}`);
  }
  if (matrix.sdkVersion !== undefined && (!isNonEmptyString(matrix.sdkVersion) || !parseSemver(matrix.sdkVersion))) {
    errors.push(`compatibilityMatrix.sdkVersion must be exact SemVer when provided, got ${JSON.stringify(matrix.sdkVersion)}`);
  }
  if (!VALID_UPGRADE_CLASSES.has(matrix.upgradeClass)) {
    errors.push(`compatibilityMatrix.upgradeClass must be "drop-in" or "breaking-migration", got ${JSON.stringify(matrix.upgradeClass)}`);
  }
  if (!Array.isArray(matrix.entries)) {
    errors.push('compatibilityMatrix.entries must be an array');
    return;
  }
  const seen = new Set();
  let hasBreakingEntry = false;
  matrix.entries.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      errors.push(`compatibilityMatrix.entries[${index}] must be an object`);
      return;
    }
    if (!isNonEmptyString(entry.target)) {
      errors.push(`compatibilityMatrix.entries[${index}].target must be a non-empty string`);
    } else if (seen.has(entry.target)) {
      errors.push(`duplicate target ${entry.target} in compatibilityMatrix.entries`);
    } else {
      seen.add(entry.target);
    }
    if (!isNonEmptyString(entry.kind)) {
      errors.push(`compatibilityMatrix.entries[${index}].kind must be a non-empty string`);
    }
    if (!isNonEmptyString(entry.version) || !parseSemver(entry.version)) {
      errors.push(`compatibilityMatrix.entries[${index}].version must be exact SemVer`);
    }
    if (!isNonEmptyString(entry.platformRange)) {
      errors.push(`compatibilityMatrix.entries[${index}].platformRange must be a non-empty string`);
    }
    if (entry.sdkRange !== undefined && !isNonEmptyString(entry.sdkRange)) {
      errors.push(`compatibilityMatrix.entries[${index}].sdkRange must be a non-empty string when provided`);
    }
    if (!VALID_COMPATIBILITY_STATUSES.has(entry.status)) {
      errors.push(`compatibilityMatrix.entries[${index}].status must be one of compatible, requires-update, incompatible`);
    }
    if (typeof entry.breaking !== 'boolean') {
      errors.push(`compatibilityMatrix.entries[${index}].breaking must be a boolean`);
    }
    if (entry.migrationHint !== undefined && !isNonEmptyString(entry.migrationHint)) {
      errors.push(`compatibilityMatrix.entries[${index}].migrationHint must be a non-empty string when provided`);
    }
    if (entry.breaking === true || entry.status === 'incompatible') {
      hasBreakingEntry = true;
    }
  });
  if (matrix.upgradeClass === 'drop-in' && hasBreakingEntry) {
    errors.push('compatibilityMatrix.upgradeClass cannot be "drop-in" when an entry is breaking or incompatible');
  }
}

export function validateReleaseTrainManifest(manifest) {
  const errors = [];

  if (!isPlainObject(manifest)) {
    return { valid: false, errors: ['manifest must be a plain object'] };
  }

  if (manifest.schema !== RELEASE_TRAIN_MANIFEST_SCHEMA) {
    errors.push(`schema must be "${RELEASE_TRAIN_MANIFEST_SCHEMA}", got ${JSON.stringify(manifest.schema)}`);
  }
  if (!isNonEmptyString(manifest.trainId) || !SAFE_ID.test(manifest.trainId)) {
    errors.push(`trainId must match ${SAFE_ID}, got ${JSON.stringify(manifest.trainId)}`);
  }
  const channel = manifest.channel;
  if (!VALID_TRAIN_CHANNELS.has(channel)) {
    errors.push(`channel must be "canary" or "stable", got ${JSON.stringify(channel)}`);
  }
  const parsedVersion = parseSemver(manifest.version);
  if (!parsedVersion) {
    errors.push(`version must be exact SemVer, got ${JSON.stringify(manifest.version)}`);
  } else if (channel === 'stable' && parsedVersion.prerelease !== null) {
    errors.push(`stable train cannot use prerelease version ${manifest.version}`);
  }
  if (!isNonEmptyString(manifest.commit) || !FULL_SHA.test(manifest.commit)) {
    errors.push(`commit must be a full 40-character hex SHA, got ${JSON.stringify(manifest.commit)}`);
  }
  if (!isNonEmptyString(manifest.planSha256) || !SHA256_HEX.test(manifest.planSha256)) {
    errors.push(`planSha256 must be a 64-character hex SHA-256 digest, got ${JSON.stringify(manifest.planSha256)}`);
  }
  if (
    manifest.previousTrainId !== undefined &&
    manifest.previousTrainId !== null &&
    (!isNonEmptyString(manifest.previousTrainId) || !SAFE_ID.test(manifest.previousTrainId))
  ) {
    errors.push(`previousTrainId must be null or match ${SAFE_ID}, got ${JSON.stringify(manifest.previousTrainId)}`);
  }

  // platform track
  if (!isPlainObject(manifest.platform)) {
    errors.push('platform must be an object');
  } else {
    if (!isNonEmptyString(manifest.platform.candidateId)) {
      errors.push('platform.candidateId must be a non-empty string');
    } else if (manifest.state !== 'dry-run' && manifest.platform.candidateId === 'unverified-manual') {
      errors.push('platform.candidateId cannot be "unverified-manual" outside dry-run state');
    }
    if (!isNonEmptyString(manifest.platform.runId)) {
      errors.push('platform.runId must be a non-empty string');
    }
    if (!isNonEmptyString(manifest.platform.bundleSha256) || !SHA256_HEX.test(manifest.platform.bundleSha256)) {
      errors.push('platform.bundleSha256 must be a 64-character hex SHA-256 digest');
    }
    if (
      !isNonEmptyString(manifest.platform.releaseIndexSha256) ||
      !SHA256_HEX.test(manifest.platform.releaseIndexSha256)
    ) {
      errors.push('platform.releaseIndexSha256 must be a 64-character hex SHA-256 digest');
    } else if (
      manifest.state !== 'dry-run' &&
      isNonEmptyString(manifest.planSha256) &&
      manifest.platform.releaseIndexSha256.toLowerCase() === manifest.planSha256.toLowerCase()
    ) {
      errors.push('platform.releaseIndexSha256 must hash release-index.json bytes and must not equal planSha256');
    }
  }

  // images track (must be exactly 8 GHCR images)
  if (!isPlainObject(manifest.images)) {
    errors.push('images must be an object');
  } else {
    if (!isNonEmptyString(manifest.images.manifest)) {
      errors.push('images.manifest must be a non-empty string');
    }
    if (!isNonEmptyString(manifest.images.sha256) || !SHA256_HEX.test(manifest.images.sha256)) {
      errors.push('images.sha256 must be a 64-character hex SHA-256 digest');
    }
    if (manifest.images.count !== EXPECTED_IMAGE_COUNT) {
      errors.push(`images.count must be ${EXPECTED_IMAGE_COUNT}, got ${JSON.stringify(manifest.images.count)}`);
    }
  }

  // native track
  if (!isPlainObject(manifest.native)) {
    errors.push('native must be an object');
  } else {
    if (!isNonEmptyString(manifest.native.manifest)) {
      errors.push('native.manifest must be a non-empty string');
    }
    if (!isNonEmptyString(manifest.native.sha256) || !SHA256_HEX.test(manifest.native.sha256)) {
      errors.push('native.sha256 must be a 64-character hex SHA-256 digest');
    }
  }

  // marketplace track
  if (!isPlainObject(manifest.marketplace)) {
    errors.push('marketplace must be an object');
  } else {
    const mp = manifest.marketplace;
    if (!Array.isArray(mp.published)) {
      errors.push('marketplace.published must be an array');
    }
    if (!Array.isArray(mp.reused)) {
      errors.push('marketplace.reused must be an array');
    }
    if (!Array.isArray(mp.defaultPins)) {
      errors.push('marketplace.defaultPins must be an array');
    }

    const publishedIds = new Set();
    const reusedIds = new Set();
    if (Array.isArray(mp.published)) {
      mp.published.forEach((entry, index) => {
        const id = validateMarketplaceEntry(entry, `marketplace.published[${index}]`, channel, errors);
        if (id) {
          if (publishedIds.has(id)) {
            errors.push(`duplicate package ${id} in marketplace.published`);
          }
          publishedIds.add(id);
        }
      });
    }
    if (Array.isArray(mp.reused)) {
      mp.reused.forEach((entry, index) => {
        const id = validateMarketplaceEntry(entry, `marketplace.reused[${index}]`, channel, errors);
        if (id) {
          if (reusedIds.has(id)) {
            errors.push(`duplicate package ${id} in marketplace.reused`);
          }
          if (publishedIds.has(id)) {
            errors.push(`package ${id} cannot appear in both marketplace.published and marketplace.reused`);
          }
          reusedIds.add(id);
        }
      });
    }
    if (Array.isArray(mp.defaultPins)) {
      const pinIds = new Set();
      mp.defaultPins.forEach((entry, index) => {
        const id = validateMarketplaceEntry(entry, `marketplace.defaultPins[${index}]`, channel, errors);
        if (id) {
          if (pinIds.has(id)) {
            errors.push(`duplicate package ${id} in marketplace.defaultPins`);
          }
          pinIds.add(id);
        }
        if (isPlainObject(entry) && !isPlainObject(entry.source)) {
          errors.push(`marketplace.defaultPins[${index}].source must be an object`);
        }
      });
    }

    const hasPublished = Array.isArray(mp.published) && mp.published.length > 0;
    if (hasPublished) {
      if (!isNonEmptyString(mp.releaseId) || !SAFE_ID.test(mp.releaseId)) {
        errors.push('marketplace.releaseId is required when marketplace.published is non-empty');
      }
      if (!isNonEmptyString(mp.manifestSha256) || !SHA256_HEX.test(mp.manifestSha256)) {
        errors.push('marketplace.manifestSha256 must be a 64-character hex SHA-256 digest when marketplace.published is non-empty');
      }
    } else {
      if (mp.releaseId !== undefined && mp.releaseId !== null && (!isNonEmptyString(mp.releaseId) || !SAFE_ID.test(mp.releaseId))) {
        errors.push('marketplace.releaseId must be null or a valid identifier');
      }
      if (mp.manifestSha256 !== undefined && mp.manifestSha256 !== null && !SHA256_HEX.test(mp.manifestSha256)) {
        errors.push('marketplace.manifestSha256 must be null or a 64-character hex SHA-256 digest');
      }
    }
  }

  // changelog
  if (!isPlainObject(manifest.changelog)) {
    errors.push('changelog must be an object');
  } else {
    if (!isNonEmptyString(manifest.changelog.from) || !FULL_SHA.test(manifest.changelog.from)) {
      errors.push('changelog.from must be a full 40-character hex SHA');
    }
    if (!isNonEmptyString(manifest.changelog.to) || !FULL_SHA.test(manifest.changelog.to)) {
      errors.push('changelog.to must be a full 40-character hex SHA');
    }
    if (!isNonEmptyString(manifest.changelog.sha256) || !SHA256_HEX.test(manifest.changelog.sha256)) {
      errors.push('changelog.sha256 must be a 64-character hex SHA-256 digest');
    }
  }

  // evidence
  if (!Array.isArray(manifest.evidence)) {
    errors.push('evidence must be an array');
  } else {
    manifest.evidence.forEach((item, index) => {
      if (isNonEmptyString(item)) return;
      if (!isPlainObject(item) || !isNonEmptyString(item.name ?? item.kind)) {
        errors.push(`evidence[${index}] must be a non-empty string or object with name/kind`);
        return;
      }
      if (item.sha256 !== undefined && (!isNonEmptyString(item.sha256) || !SHA256_HEX.test(item.sha256))) {
        errors.push(`evidence[${index}].sha256 must be a 64-character hex SHA-256 digest`);
      }
    });
  }

  // previousPointers
  if (!isPlainObject(manifest.previousPointers)) {
    errors.push('previousPointers must be a plain object');
  }

  // state
  if (!VALID_TRAIN_STATES.has(manifest.state)) {
    errors.push(`state must be one of ${[...VALID_TRAIN_STATES].join(', ')}, got ${JSON.stringify(manifest.state)}`);
  }

  // optional breakingChanges and compatibilityMatrix declarations
  if (manifest.breakingChanges !== undefined) {
    validateBreakingChanges(manifest.breakingChanges, errors);
  }
  if (manifest.compatibilityMatrix !== undefined) {
    validateCompatibilityMatrix(manifest.compatibilityMatrix, errors);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function assertValidReleaseTrainManifest(manifest) {
  const result = validateReleaseTrainManifest(manifest);
  if (!result.valid) {
    const err = new Error(`Invalid ${RELEASE_TRAIN_MANIFEST_SCHEMA} manifest:\n- ${result.errors.join('\n- ')}`);
    err.code = 'INVALID_RELEASE_TRAIN_MANIFEST';
    err.errors = result.errors;
    throw err;
  }
  return manifest;
}

export function validateRollbackReceipt(receipt) {
  const errors = [];

  if (!isPlainObject(receipt)) {
    return { valid: false, errors: ['rollback receipt must be a plain object'] };
  }

  if (receipt.schema !== RELEASE_TRAIN_ROLLBACK_SCHEMA) {
    errors.push(`schema must be "${RELEASE_TRAIN_ROLLBACK_SCHEMA}", got ${JSON.stringify(receipt.schema)}`);
  }
  if (!isNonEmptyString(receipt.receiptId) || !SAFE_ID.test(receipt.receiptId)) {
    errors.push(`receiptId must match ${SAFE_ID}, got ${JSON.stringify(receipt.receiptId)}`);
  }
  if (!isNonEmptyString(receipt.trainId) || !SAFE_ID.test(receipt.trainId)) {
    errors.push(`trainId must match ${SAFE_ID}, got ${JSON.stringify(receipt.trainId)}`);
  }
  if (
    receipt.targetTrainId !== undefined &&
    receipt.targetTrainId !== null &&
    (!isNonEmptyString(receipt.targetTrainId) || !SAFE_ID.test(receipt.targetTrainId))
  ) {
    errors.push(`targetTrainId must be null or match ${SAFE_ID}, got ${JSON.stringify(receipt.targetTrainId)}`);
  }
  if (!VALID_TRAIN_CHANNELS.has(receipt.channel)) {
    errors.push(`channel must be "canary" or "stable", got ${JSON.stringify(receipt.channel)}`);
  }
  if (!VALID_ROLLBACK_STATUSES.has(receipt.status)) {
    errors.push(`status must be one of ${[...VALID_ROLLBACK_STATUSES].join(', ')}, got ${JSON.stringify(receipt.status)}`);
  }
  if (!isValidIsoTimestamp(receipt.executedAt)) {
    errors.push(`executedAt must be a valid ISO-8601 timestamp, got ${JSON.stringify(receipt.executedAt)}`);
  }
  if (!isNonEmptyString(receipt.reason)) {
    errors.push('reason must be a non-empty string');
  }
  if (!isPlainObject(receipt.restoredPointers)) {
    errors.push('restoredPointers must be a plain object');
  }
  if (receipt.retainedImmutableArtifacts !== true) {
    errors.push('retainedImmutableArtifacts must be true (immutable published versions are never deleted or overwritten)');
  }
  if (!Array.isArray(receipt.compensatedTracks) || receipt.compensatedTracks.length === 0) {
    errors.push('compensatedTracks must be a non-empty array');
  } else {
    receipt.compensatedTracks.forEach((entry, index) => {
      if (!isPlainObject(entry)) {
        errors.push(`compensatedTracks[${index}] must be an object`);
        return;
      }
      if (!VALID_TRACK_NAMES.has(entry.track)) {
        errors.push(`compensatedTracks[${index}].track must be one of platform, images, native, marketplace`);
      }
      if (!isNonEmptyString(entry.action)) {
        errors.push(`compensatedTracks[${index}].action must be a non-empty string`);
      }
      if (!VALID_COMPENSATION_STATUSES.has(entry.status)) {
        errors.push(`compensatedTracks[${index}].status must be one of restored, skipped, failed`);
      }
    });
  }
  if (receipt.errors !== undefined && (!Array.isArray(receipt.errors) || receipt.errors.some((e) => !isNonEmptyString(e)))) {
    errors.push('errors must be an array of non-empty strings when provided');
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

export function assertValidRollbackReceipt(receipt) {
  const result = validateRollbackReceipt(receipt);
  if (!result.valid) {
    const err = new Error(`Invalid ${RELEASE_TRAIN_ROLLBACK_SCHEMA} receipt:\n- ${result.errors.join('\n- ')}`);
    err.code = 'INVALID_ROLLBACK_RECEIPT';
    err.errors = result.errors;
    throw err;
  }
  return receipt;
}

function parseCliArgs(argv) {
  const command = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      flags[key] = 'true';
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return { command, flags };
}

async function runCli(argv) {
  const { command, flags } = parseCliArgs(argv);
  if (!command || command === '--help' || command === 'help') {
    process.stdout.write(
      'Usage: release-train-manifest.mjs <validate-manifest|validate-rollback> --file <path>\n',
    );
    return;
  }
  if (!flags.file) {
    throw new Error('--file <path> is required');
  }
  const payload = JSON.parse(readFileSync(resolve(flags.file), 'utf8'));
  if (command === 'validate-manifest') {
    const result = validateReleaseTrainManifest(payload);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.valid) process.exitCode = 1;
    return;
  }
  if (command === 'validate-rollback') {
    const result = validateRollbackReceipt(payload);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.valid) process.exitCode = 1;
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  runCli(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
