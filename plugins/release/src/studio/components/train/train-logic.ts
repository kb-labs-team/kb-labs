/**
 * Pure, browser-safe state and domain helpers for the 6-step Unified Release Train Studio UI.
 *
 * IMPORTANT: Never import Node builtins (`node:crypto`, `node:fs`) or `src/core/train/*` here —
 * this module is bundled into the Studio Module Federation remote.
 */

import type {
  BreakingChangeEntry,
  BreakingChangeOverride,
  CompatibilityMatrix,
  CompatibilityMatrixEntry,
  MarketplaceCandidateInput,
  ReleaseTrainApproval,
  ReleaseTrainManifest,
  TrainChannel,
  TrainTrackKind,
} from '../../../contracts/index.js';

export type TrainStepKey =
  | 'scope'
  | 'plan'
  | 'changelog'
  | 'rehearsal'
  | 'approval'
  | 'execution';

export interface TrainStepDefinition {
  key: TrainStepKey;
  index: number;
  title: string;
  description: string;
}

export const TRAIN_STEPS: readonly TrainStepDefinition[] = [
  { key: 'scope', index: 0, title: 'Scope & channel', description: 'Channel, version, and extensions' },
  { key: 'plan', index: 1, title: 'Artifact plan', description: 'Tracks and compatibility toggles' },
  { key: 'changelog', index: 2, title: 'Changelog & matrix', description: 'Notes and compatibility check' },
  { key: 'rehearsal', index: 3, title: 'Rehearsal', description: 'Safe dry-run with zero mutations' },
  { key: 'approval', index: 4, title: 'Approval', description: 'Confirm and choose execution mode' },
  { key: 'execution', index: 5, title: 'Execution', description: 'Live progress, resume, and rollback' },
] as const;

export const TRAIN_STEP_INDEX: Record<TrainStepKey, number> = {
  scope: 0,
  plan: 1,
  changelog: 2,
  rehearsal: 3,
  approval: 4,
  execution: 5,
};

export const ACTIVE_TRAIN_STORAGE_KEY = 'kb.release.activeTrainId';

export const TRACK_DISPLAY_LABELS: Record<TrainTrackKind, string> = {
  marketplace: 'Extensions',
  images: 'Containers',
  native: 'Desktop / Native',
  platform: 'Core & Packages',
};

export interface VersionSuggestion {
  kind: 'patch' | 'minor' | 'major' | 'canary-patch' | 'canary-minor';
  label: string;
  version: string;
}

const SIMPLE_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

export function suggestNextVersions(
  currentVersion: string | undefined,
  channel: TrainChannel,
): VersionSuggestion[] {
  const match = currentVersion ? SIMPLE_SEMVER_RE.exec(currentVersion.trim()) : null;
  if (!match) {
    if (channel === 'canary') {
      return [
        { kind: 'canary-patch', label: 'Canary', version: '0.1.0-canary.1' },
        { kind: 'canary-minor', label: '1.0 canary', version: '1.0.0-canary.1' },
      ];
    }
    return [
      { kind: 'patch', label: '0.1.0', version: '0.1.0' },
      { kind: 'major', label: '1.0.0', version: '1.0.0' },
    ];
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (channel === 'canary') {
    return [
      { kind: 'canary-patch', label: 'Patch canary', version: `${major}.${minor}.${patch + 1}-canary.1` },
      { kind: 'canary-minor', label: 'Minor canary', version: `${major}.${minor + 1}.0-canary.1` },
    ];
  }
  return [
    { kind: 'patch', label: 'Patch', version: `${major}.${minor}.${patch + 1}` },
    { kind: 'minor', label: 'Minor', version: `${major}.${minor + 1}.0` },
    { kind: 'major', label: 'Major', version: `${major + 1}.0.0` },
  ];
}

export const TRACK_ORDER: readonly TrainTrackKind[] = [
  'platform',
  'images',
  'native',
  'marketplace',
] as const;

export interface StorageLike {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

function defaultSessionStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function resolveTrainStepIndex(stepParam: string | null | undefined): number {
  if (!stepParam) {
    return 0;
  }
  if (Object.prototype.hasOwnProperty.call(TRAIN_STEP_INDEX, stepParam)) {
    return TRAIN_STEP_INDEX[stepParam as TrainStepKey];
  }
  return 0;
}

export function readPersistedTrainId(
  searchParams: { get: (key: string) => string | null },
  storage: StorageLike | null = defaultSessionStorage(),
): string {
  const fromUrl = searchParams.get('trainId')?.trim();
  if (fromUrl) {
    return fromUrl;
  }
  if (!storage) {
    return '';
  }
  try {
    return storage.getItem(ACTIVE_TRAIN_STORAGE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function writePersistedTrainId(
  trainId: string,
  storage: StorageLike | null = defaultSessionStorage(),
): void {
  if (!storage) {
    return;
  }
  try {
    const trimmed = trainId.trim();
    if (trimmed) {
      storage.setItem(ACTIVE_TRAIN_STORAGE_KEY, trimmed);
    } else {
      storage.removeItem(ACTIVE_TRAIN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota or private-mode access errors.
  }
}

// ── Scope & version validation ──────────────────────────────────────────────

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

function parseSemver(version: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    ...(match[4] ? { prerelease: match[4] } : {}),
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) { return a.major - b.major; }
  if (a.minor !== b.minor) { return a.minor - b.minor; }
  if (a.patch !== b.patch) { return a.patch - b.patch; }
  if (a.prerelease && !b.prerelease) { return -1; }
  if (!a.prerelease && b.prerelease) { return 1; }
  if (a.prerelease && b.prerelease) {
    return a.prerelease.localeCompare(b.prerelease);
  }
  return 0;
}

export function validateScopeInput(input: {
  channel: TrainChannel;
  version: string;
  commit?: string;
}): string | null {
  const version = input.version.trim();
  if (!version) {
    return 'Target version is required.';
  }
  const parsed = parseSemver(version);
  if (!parsed) {
    return 'Enter a valid SemVer version (e.g. 1.8.0 or 1.8.0-canary.1).';
  }
  if (input.channel === 'canary' && !parsed.prerelease) {
    return 'Canary channel requires a prerelease version (e.g. 1.8.0-canary.1).';
  }
  if (input.channel === 'stable' && parsed.prerelease) {
    return 'Stable channel cannot use a prerelease version.';
  }
  const commit = input.commit?.trim();
  if (commit && (commit.length < 7 || commit.length > 64)) {
    return 'Commit / ref SHA must be between 7 and 64 characters.';
  }
  return null;
}

export function parseMarketplaceSelectionJson(raw: string): {
  candidates: MarketplaceCandidateInput[];
  error: string | null;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { candidates: [], error: null };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      return { candidates: [], error: 'Marketplace selection must be a JSON array of candidates.' };
    }
    return { candidates: parsed as MarketplaceCandidateInput[], error: null };
  } catch (err) {
    return {
      candidates: [],
      error: `Invalid JSON: ${err instanceof Error ? err.message : 'Unable to parse Marketplace selection.'}`,
    };
  }
}

// ── Canonical JSON & Web Crypto SHA-256 (wire-compatible with core/train/manifest.ts) ──

export function canonicalizeJson(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null';
  }
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(String(value));
}

export async function sha256HexBrowser(content: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('Web Crypto API (crypto.subtle) is required to compute approval digests.');
  }
  const bytes = new TextEncoder().encode(content);
  const digest = await subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(digest);
  return Array.from(view, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function extractCanonicalVersions(manifest: ReleaseTrainManifest): Record<string, string> {
  const versions: Record<string, string> = {
    platform: manifest.platform.version,
    native: manifest.native.version,
  };
  for (const pkg of [...manifest.marketplace.published, ...manifest.marketplace.reused]) {
    versions[pkg.package] = pkg.version;
  }
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(versions).sort()) {
    sorted[key] = versions[key]!;
  }
  return sorted;
}

export interface ApprovalBindingTuple {
  planSha256: string;
  commit: string;
  channel: TrainChannel;
  versions: Record<string, string>;
}

export async function computeApprovalDigest(tuple: ApprovalBindingTuple): Promise<string> {
  const sortedVersions: Record<string, string> = {};
  for (const key of Object.keys(tuple.versions).sort()) {
    sortedVersions[key] = tuple.versions[key]!;
  }
  return sha256HexBrowser(
    canonicalizeJson({
      planSha256: tuple.planSha256,
      commit: tuple.commit,
      channel: tuple.channel,
      versions: sortedVersions,
    }),
  );
}

export async function createBrowserApprovalBinding(
  manifest: ReleaseTrainManifest,
  approvedBy: string,
  now: Date = new Date(),
): Promise<ReleaseTrainApproval> {
  const trimmedBy = approvedBy.trim();
  const versions = extractCanonicalVersions(manifest);
  const digest = await computeApprovalDigest({
    planSha256: manifest.planSha256,
    commit: manifest.commit,
    channel: manifest.channel,
    versions,
  });
  return {
    approvedBy: trimmedBy,
    approvedAt: now.toISOString(),
    planSha256: manifest.planSha256,
    commit: manifest.commit,
    channel: manifest.channel,
    versions,
    digest,
  };
}

// ── Breaking-change overrides & live Compatibility Matrix computation ────────

export function applyBreakingOverride(
  overrides: readonly BreakingChangeOverride[],
  update: BreakingChangeOverride,
): BreakingChangeOverride[] {
  const next = overrides.filter((item) => item.target !== update.target);
  next.push({
    target: update.target,
    breaking: update.breaking,
    ...(update.reason?.trim() ? { reason: update.reason.trim() } : {}),
    ...(update.migrationHint?.trim() ? { migrationHint: update.migrationHint.trim() } : {}),
  });
  return next.sort((a, b) => a.target.localeCompare(b.target));
}

export function resolveEffectiveBreakingChanges(
  baseEntries: readonly BreakingChangeEntry[],
  overrides: readonly BreakingChangeOverride[],
): BreakingChangeEntry[] {
  const byTarget = new Map<string, BreakingChangeEntry>();
  for (const entry of baseEntries) {
    byTarget.set(entry.target, entry);
  }
  for (const override of overrides) {
    const existing = byTarget.get(override.target);
    byTarget.set(override.target, {
      target: override.target,
      breaking: override.breaking,
      source: 'explicit',
      reason:
        override.reason ??
        (override.breaking
          ? existing?.reason ?? 'Explicitly marked breaking'
          : 'Explicitly marked non-breaking'),
      ...(override.migrationHint ? { migrationHint: override.migrationHint } : {}),
      ...(existing?.commitSha ? { commitSha: existing.commitSha } : {}),
    });
  }
  return [...byTarget.values()].sort((a, b) => a.target.localeCompare(b.target));
}

function defaultPlatformRange(platformVersion: string, breaking: boolean): string {
  const parsed = parseSemver(platformVersion);
  if (!parsed) {
    return `>=${platformVersion}`;
  }
  if (breaking) {
    return `>=${platformVersion} <${parsed.major + 1}.0.0`;
  }
  return `^${parsed.major}.${parsed.minor}.0`;
}

function rangeSatisfiesPlatform(range: string, platformVersion: string): boolean {
  const target = parseSemver(platformVersion);
  if (!target) {
    return true;
  }
  const trimmed = range.trim();
  const caretMatch = /^\^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(trimmed);
  if (caretMatch) {
    const base = parseSemver(caretMatch[1]!);
    if (!base) { return true; }
    if (base.major === 0) {
      return target.major === 0 && target.minor === base.minor && compareSemver(target, base) >= 0;
    }
    return target.major === base.major && compareSemver(target, base) >= 0;
  }
  const gteMatch = /^>=(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+<(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?))?$/.exec(trimmed);
  if (gteMatch) {
    const min = parseSemver(gteMatch[1]!);
    const max = gteMatch[2] ? parseSemver(gteMatch[2]) : null;
    if (min && compareSemver(target, min) < 0) {
      return false;
    }
    if (max && compareSemver(target, max) >= 0) {
      return false;
    }
    return true;
  }
  return true;
}

export interface LiveCompatibilityState {
  breakingChanges: BreakingChangeEntry[];
  compatibilityMatrix: CompatibilityMatrix;
  hasPendingOverrides: boolean;
  overridesSignature: string;
}

export function computeLiveCompatibility(
  manifest: ReleaseTrainManifest,
  overrides: readonly BreakingChangeOverride[],
): LiveCompatibilityState {
  const breakingChanges = resolveEffectiveBreakingChanges(manifest.breakingChanges, overrides);
  const breakingMap = new Map<string, BreakingChangeEntry>();
  for (const entry of breakingChanges) {
    breakingMap.set(entry.target, entry);
  }

  const platformVersion = manifest.platform.version;
  const sdkVersion = manifest.compatibilityMatrix.sdkVersion;
  const platformBreakingEntry = breakingMap.get('platform');
  const hasAnyBreaking = breakingChanges.some((entry) => entry.breaking);
  const platformIsBreaking = platformBreakingEntry?.breaking === true;
  const upgradeClass: CompatibilityMatrix['upgradeClass'] = hasAnyBreaking
    ? 'breaking-migration'
    : 'drop-in';

  const entries: CompatibilityMatrixEntry[] = [];

  // Platform row
  entries.push({
    target: 'platform',
    kind: 'platform',
    version: platformVersion,
    platformRange: defaultPlatformRange(platformVersion, platformIsBreaking),
    ...(sdkVersion ? { sdkRange: `^${sdkVersion}` } : {}),
    status: platformIsBreaking ? 'requires-update' : 'compatible',
    breaking: platformIsBreaking,
    ...(platformBreakingEntry?.migrationHint || (platformIsBreaking && platformBreakingEntry?.reason)
      ? { migrationHint: platformBreakingEntry.migrationHint ?? platformBreakingEntry.reason }
      : {}),
  });

  // 8 GHCR image rows
  for (const image of manifest.images.images) {
    const imgBreak = breakingMap.get(image);
    const isBreaking = imgBreak?.breaking ?? platformIsBreaking;
    const hint = imgBreak?.migrationHint ?? platformBreakingEntry?.migrationHint;
    entries.push({
      target: image,
      kind: 'image',
      version: platformVersion,
      platformRange: defaultPlatformRange(platformVersion, isBreaking),
      status: isBreaking ? 'requires-update' : 'compatible',
      breaking: isBreaking,
      ...(hint ? { migrationHint: hint } : {}),
    });
  }

  // Native Studio row
  const nativeBreak = breakingMap.get('native') ?? breakingMap.get('studio-native-macos');
  const nativeIsBreaking = nativeBreak?.breaking ?? platformIsBreaking;
  const nativeHint = nativeBreak?.migrationHint ?? platformBreakingEntry?.migrationHint;
  entries.push({
    target: 'studio-native-macos',
    kind: 'native',
    version: manifest.native.version,
    platformRange: defaultPlatformRange(platformVersion, nativeIsBreaking),
    status: nativeIsBreaking ? 'requires-update' : 'compatible',
    breaking: nativeIsBreaking,
    ...(nativeHint ? { migrationHint: nativeHint } : {}),
  });

  // Marketplace rows (published + reused, deterministic order)
  const marketplaceItems = [
    ...manifest.marketplace.published,
    ...manifest.marketplace.reused,
  ].sort((a, b) => a.package.localeCompare(b.package));

  for (const pkg of marketplaceItems) {
    const pkgBreak = breakingMap.get(pkg.package);
    const isBreaking = pkgBreak?.breaking === true;
    const declaredRange = pkg.platformRange ?? defaultPlatformRange(platformVersion, isBreaking);
    const effectiveRange = isBreaking ? `>=${platformVersion}` : declaredRange;

    let status: CompatibilityMatrixEntry['status'] = 'compatible';
    if (isBreaking) {
      status = 'requires-update';
    } else if (
      platformIsBreaking &&
      pkg.platformRange &&
      !rangeSatisfiesPlatform(pkg.platformRange, platformVersion)
    ) {
      status = 'incompatible';
    } else if (platformIsBreaking) {
      status = 'requires-update';
    }

    const migrationHint =
      pkgBreak?.migrationHint ??
      (isBreaking
        ? pkgBreak?.reason ?? `Update ${pkg.package} to ${pkg.version}`
        : status === 'incompatible'
          ? `Upgrade ${pkg.package} to match platform ${platformVersion}`
          : undefined);

    entries.push({
      target: pkg.package,
      kind: pkg.kind,
      version: pkg.version,
      platformRange: effectiveRange,
      ...(pkg.sdkRange ? { sdkRange: pkg.sdkRange } : sdkVersion ? { sdkRange: `^${sdkVersion}` } : {}),
      status,
      breaking: isBreaking,
      ...(migrationHint ? { migrationHint } : {}),
    });
  }

  const baseSig = canonicalizeJson(manifest.breakingChanges);
  const nextSig = canonicalizeJson(breakingChanges);

  return {
    breakingChanges,
    compatibilityMatrix: {
      platformVersion,
      ...(sdkVersion ? { sdkVersion } : {}),
      upgradeClass,
      entries,
    },
    hasPendingOverrides: overrides.length > 0 && baseSig !== nextSig,
    overridesSignature: nextSig,
  };
}

export function buildChangelogQueryString(options: {
  overrides: readonly BreakingChangeOverride[];
  from?: string;
  to?: string;
  locale?: 'en' | 'ru';
  useLlm?: boolean;
}): string {
  const params = new URLSearchParams();
  if (options.from?.trim()) {
    params.set('from', options.from.trim());
  }
  if (options.to?.trim()) {
    params.set('to', options.to.trim());
  }
  if (options.locale) {
    params.set('locale', options.locale);
  }
  if (options.useLlm) {
    params.set('useLlm', 'true');
  }
  for (const override of options.overrides) {
    if (override.breaking) {
      const value = override.reason?.trim()
        ? `${override.target}:${override.reason.trim()}`
        : override.target;
      params.append('breaking', value);
    } else {
      params.append('nonBreaking', override.target);
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : '';
}

// ── Approval gate helpers ───────────────────────────────────────────────────

export interface ApprovalGateState {
  plan: ReleaseTrainManifest | null;
  hasPendingOverrides: boolean;
  approvedBy: string;
  confirmedPlanSha256: string | null;
}

export function isApprovalReady(state: ApprovalGateState): boolean {
  if (!state.plan) {
    return false;
  }
  if (state.hasPendingOverrides) {
    return false;
  }
  if (!state.approvedBy.trim()) {
    return false;
  }
  return state.confirmedPlanSha256 === state.plan.planSha256;
}

export function getApprovalBlockerReason(state: ApprovalGateState): string | null {
  if (!state.plan) {
    return 'Create or load a release train plan first.';
  }
  if (state.hasPendingOverrides) {
    return 'Breaking-change overrides were modified. Re-seal the plan in Step 2 before approving.';
  }
  if (!state.approvedBy.trim()) {
    return 'Enter your operator identity (approvedBy).';
  }
  if (state.confirmedPlanSha256 !== state.plan.planSha256) {
    return 'Confirm the exact sealed planSha256 digest before executing.';
  }
  return null;
}

// ── Rollback preview helper ─────────────────────────────────────────────────

export interface RollbackPointerPreviewRow {
  pointer: string;
  restoreTo: string;
  currentVersion: string;
}

export interface ImmutableVersionRow {
  key: string;
  track: TrainTrackKind;
  target: string;
  version: string;
  reason: string;
}

export interface RollbackPreview {
  pointers: RollbackPointerPreviewRow[];
  preservedVersions: ImmutableVersionRow[];
}

export function buildRollbackPreview(manifest: ReleaseTrainManifest): RollbackPreview {
  const pointers: RollbackPointerPreviewRow[] = Object.entries(manifest.previousPointers)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([pointer, restoreTo]) => ({
      pointer,
      restoreTo,
      currentVersion: pointer.startsWith('native')
        ? manifest.native.version
        : manifest.platform.version,
    }));

  const preservedVersions: ImmutableVersionRow[] = [
    {
      key: `platform:${manifest.platform.version}`,
      track: 'platform',
      target: 'platform',
      version: manifest.platform.version,
      reason: 'Published npm tarballs remain immutable; rollback only restores channel dist-tags.',
    },
    {
      key: `images:${manifest.version}`,
      track: 'images',
      target: `${manifest.images.count} container images`,
      version: manifest.images.tags.join(', '),
      reason: 'Pushed container digests remain immutable; rollback only restores moving tags.',
    },
    {
      key: `native:${manifest.native.version}`,
      track: 'native',
      target: 'native-assets',
      version: manifest.native.version,
      reason: 'Published native assets remain available for audit and direct download.',
    },
    ...manifest.marketplace.published.map((pkg) => ({
      key: `marketplace:${pkg.package}@${pkg.version}`,
      track: 'marketplace' as const,
      target: pkg.package,
      version: pkg.version,
      reason: 'Published Marketplace versions are immutable; pins revert to the prior release.',
    })),
  ];

  return { pointers, preservedVersions };
}
