/**
 * Pure, browser-safe helpers for the human-first Release Manager Studio UI.
 *
 * IMPORTANT: Never import Node builtins or `src/core/*` runtime code here —
 * this module is bundled into the Studio Module Federation remote.
 */

import type {
  ChannelPointerRecord,
  GitRcObservation,
  GitTimelineResponse,
  PublishedVersionChannel,
  PublishedVersionRecord,
  ReleaseChannel,
  ReleaseHistoryItem,
  StatusResponse,
  TrainStatusResponse,
} from '../../contracts/index.js';

export type ReleasePageTab = 'overview' | 'versions' | 'reliability' | 'prepare' | 'settings';
export type TimelineChannelFilter = 'all' | 'stable' | 'canary' | 'rc' | 'candidate' | 'other';
export type ReleaseCompatibility = 'compatible' | 'breaking-migration' | 'unknown';

export type ChannelHealthTone = 'success' | 'warning' | 'error' | 'info' | 'default';

export interface ChannelSlot {
  key: 'production' | 'canary' | 'preparing';
  version: string | null;
  timestamp: string | null;
  tone: ChannelHealthTone;
  statusKey:
    | 'live'
    | 'smokePassed'
    | 'smokeFailed'
    | 'pending'
    | 'failed'
    | 'unknown'
    | 'draft'
    | 'rcObserved'
    | 'unreleased'
    | 'notPublished'
    | 'idle';
  meta: string | null;
  metaKey?:
    | 'artifacts'
    | 'packagesReady'
    | 'unreleasedChanges'
    | 'gitOnly'
    | 'awaitingApproval'
    | 'noReleases'
    | 'idleHint';
  metaCount?: number;
  artifacts: string[];
  commitSha?: string;
  npmDistTag?: string;
  workflowRunId?: string;
  workflowRunUrl?: string;
  githubReleaseUrl?: string;
  isLiveSynced: boolean;
}

export interface TimelineEntry extends ReleaseHistoryItem {
  commitSha?: string;
  npmDistTag?: string;
  workflowRunId?: string;
  workflowRunUrl?: string;
  githubReleaseUrl?: string;
  smokeStatus?: PublishedVersionRecord['smokeStatus'];
  smokeRunUrl?: string;
  artifacts: string[];
  matchedVersion?: PublishedVersionRecord;
}

export interface ChangelogGroup {
  kind: 'breaking' | 'new' | 'fixes' | 'other';
  items: string[];
}

export interface ParsedChangelog {
  groups: ChangelogGroup[];
  compatibility: ReleaseCompatibility;
  totalItems: number;
}

export interface PendingWorkflowApproval {
  runId: string;
  jobId: string;
  stepId: string;
  stepName: string;
  context?: Record<string, unknown>;
  waitingSince?: string;
}

export interface PendingApprovalBannerData {
  source: 'workflow' | 'train' | 'plan';
  version: string | null;
  channel: string | null;
  compatibility: ReleaseCompatibility;
  runId?: string;
  jobId?: string;
  stepId?: string;
  trainId?: string;
  packagesCount?: number;
  stepName?: string;
  waitingSince?: string;
}

export function resolveReleaseTab(tabParam: string | null | undefined): ReleasePageTab {
  if (tabParam === 'versions') {
    return 'versions';
  }
  if (tabParam === 'reliability') {
    return 'reliability';
  }
  if (tabParam === 'prepare' || tabParam === 'flow') {
    return 'prepare';
  }
  if (tabParam === 'settings') {
    return 'settings';
  }
  return 'overview';
}

export function resolveLatestChannelRecord(
  versions: readonly PublishedVersionRecord[] | undefined,
  channels: readonly ChannelPointerRecord[] | undefined,
  channel: 'stable' | 'canary',
): PublishedVersionRecord | undefined {
  const list = versions ?? [];
  const pointer = (channels ?? []).find((c) => c.channel === channel);
  if (pointer) {
    const matched = list.find(
      (v) => normalizeVersionKey(v.version) === normalizeVersionKey(pointer.currentVersion),
    );
    if (matched) {
      return matched;
    }
  }
  const byChannel = list.filter((v) => v.channel === channel);
  if (byChannel.length === 0) {
    return undefined;
  }
  return [...byChannel].sort((a, b) => {
    const ta = Date.parse(a.publishedAt || '') || 0;
    const tb = Date.parse(b.publishedAt || '') || 0;
    return tb - ta;
  })[0];
}

export function formatHistoryRowLabel(
  entry: Pick<ReleaseHistoryItem, 'id' | 'version' | 'stage'>,
  unversionedFallback: string,
): string {
  if (entry.version) {
    return formatVersionDisplay(entry.version);
  }
  const shortId = entry.id
    .replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}-\d{2})-\d{2}Z$/i, '$1 $2')
    .replace(/_/g, ' ')
    .slice(0, 16);
  return shortId ? `${unversionedFallback} · ${shortId}` : unversionedFallback;
}

export function formatArtifactLabels(
  artifacts?: PublishedVersionRecord['artifacts'],
): string[] {
  if (!artifacts) {
    return [];
  }
  const labels: string[] = [];
  if (artifacts.npm) {
    labels.push('npm');
  }
  if (artifacts.binaries) {
    labels.push('CLI');
  }
  if (artifacts.images) {
    labels.push('GHCR');
  }
  if (artifacts.native) {
    labels.push('macOS');
  }
  return labels;
}

export function formatVersionDisplay(version: string | null | undefined): string {
  if (!version) {
    return '—';
  }
  return version.startsWith('v') ? version : `v${version}`;
}

export function normalizeVersionKey(version: string | null | undefined): string {
  if (!version) {
    return '';
  }
  return version.trim().replace(/^v/, '');
}

export function channelSemanticVariant(
  channel: PublishedVersionChannel | ReleaseChannel | string | undefined,
): 'success' | 'info' | 'warning' | 'default' {
  switch (channel) {
    case 'stable':
      return 'success';
    case 'canary':
      return 'info';
    case 'rc':
      return 'warning';
    default:
      return 'default';
  }
}

export function smokeSemanticVariant(
  status: PublishedVersionRecord['smokeStatus'] | undefined,
): 'success' | 'error' | 'warning' | 'default' {
  switch (status) {
    case 'passed':
      return 'success';
    case 'failed':
      return 'error';
    case 'pending':
      return 'warning';
    default:
      return 'default';
  }
}

export function deriveChannelSlots(input: {
  versions?: PublishedVersionRecord[];
  channels?: ChannelPointerRecord[];
  history?: ReleaseHistoryItem[];
  status?: StatusResponse;
  gitRc?: GitRcObservation | null;
  timeline?: GitTimelineResponse;
  activeTrain?: TrainStatusResponse | null;
}): ChannelSlot[] {
  const versions = input.versions ?? [];
  const channels = input.channels ?? [];
  const history = input.history ?? [];

  // ── Production (stable) ────────────────────────────────────────────────────
  const stablePointer = channels.find((c) => c.channel === 'stable');
  const stableVersionRecord = resolveLatestChannelRecord(versions, channels, 'stable');
  const stableHistory = history.find((r) => r.channel === 'stable');

  const productionSlot: ChannelSlot = (() => {
    if (stableVersionRecord) {
      const smoke = stableVersionRecord.smokeStatus;
      const tone: ChannelHealthTone =
        smoke === 'passed'
          ? 'success'
          : smoke === 'failed'
            ? 'error'
            : smoke === 'pending'
              ? 'warning'
              : 'success';
      const statusKey: ChannelSlot['statusKey'] =
        smoke === 'passed'
          ? 'smokePassed'
          : smoke === 'failed'
            ? 'smokeFailed'
            : smoke === 'pending'
              ? 'pending'
              : 'live';
      const artifacts = formatArtifactLabels(stableVersionRecord.artifacts);
      return {
        key: 'production',
        version: stableVersionRecord.version,
        timestamp: stableVersionRecord.publishedAt || stablePointer?.updatedAt || null,
        tone,
        statusKey,
        meta: artifacts.length > 0 ? artifacts.join(' · ') : null,
        metaKey: artifacts.length > 0 ? 'artifacts' : undefined,
        artifacts,
        commitSha: stableVersionRecord.commitSha,
        npmDistTag: stableVersionRecord.npmDistTag ?? stablePointer?.npmDistTag,
        workflowRunId: stableVersionRecord.workflowRunId,
        workflowRunUrl: stableVersionRecord.workflowRunUrl,
        githubReleaseUrl: stableVersionRecord.githubReleaseUrl,
        isLiveSynced: true,
      };
    }

    if (stablePointer) {
      return {
        key: 'production',
        version: stablePointer.currentVersion,
        timestamp: stablePointer.updatedAt,
        tone: 'default',
        statusKey: 'unknown',
        meta: null,
        artifacts: [],
        npmDistTag: stablePointer.npmDistTag,
        isLiveSynced: true,
      };
    }

    if (stableHistory) {
      return {
        key: 'production',
        version: stableHistory.version ?? null,
        timestamp: stableHistory.timestamp,
        tone: stableHistory.success ? 'success' : 'error',
        statusKey: stableHistory.success ? 'live' : 'failed',
        meta: null,
        metaCount: stableHistory.packages.length,
        artifacts: [],
        isLiveSynced: false,
      };
    }

    return {
      key: 'production',
      version: null,
      timestamp: null,
      tone: 'default',
      statusKey: 'notPublished',
      meta: null,
      metaKey: 'noReleases',
      artifacts: [],
      isLiveSynced: false,
    };
  })();

  // ── Canary ─────────────────────────────────────────────────────────────────
  const canaryPointer = channels.find((c) => c.channel === 'canary');
  const canaryVersionRecord = resolveLatestChannelRecord(versions, channels, 'canary');
  const canaryHistory = history.find((r) => r.channel === 'canary');

  const canarySlot: ChannelSlot = (() => {
    if (canaryVersionRecord) {
      const smoke = canaryVersionRecord.smokeStatus;
      const tone: ChannelHealthTone =
        smoke === 'passed'
          ? 'success'
          : smoke === 'failed'
            ? 'error'
            : smoke === 'pending'
              ? 'warning'
              : 'info';
      const statusKey: ChannelSlot['statusKey'] =
        smoke === 'passed'
          ? 'smokePassed'
          : smoke === 'failed'
            ? 'smokeFailed'
            : smoke === 'pending'
              ? 'pending'
              : 'unknown';
      const artifacts = formatArtifactLabels(canaryVersionRecord.artifacts);
      return {
        key: 'canary',
        version: canaryVersionRecord.version,
        timestamp: canaryVersionRecord.publishedAt || canaryPointer?.updatedAt || null,
        tone,
        statusKey,
        meta: artifacts.length > 0 ? artifacts.join(' · ') : null,
        metaKey: artifacts.length > 0 ? 'artifacts' : undefined,
        artifacts,
        commitSha: canaryVersionRecord.commitSha,
        npmDistTag: canaryVersionRecord.npmDistTag ?? canaryPointer?.npmDistTag,
        workflowRunId: canaryVersionRecord.workflowRunId,
        workflowRunUrl: canaryVersionRecord.workflowRunUrl,
        githubReleaseUrl: canaryVersionRecord.githubReleaseUrl,
        isLiveSynced: true,
      };
    }

    if (canaryPointer) {
      return {
        key: 'canary',
        version: canaryPointer.currentVersion,
        timestamp: canaryPointer.updatedAt,
        tone: 'info',
        statusKey: 'unknown',
        meta: null,
        artifacts: [],
        npmDistTag: canaryPointer.npmDistTag,
        isLiveSynced: true,
      };
    }

    if (canaryHistory) {
      return {
        key: 'canary',
        version: canaryHistory.version ?? null,
        timestamp: canaryHistory.timestamp,
        tone: canaryHistory.success ? 'info' : 'error',
        statusKey: canaryHistory.success ? 'live' : 'failed',
        meta: null,
        metaCount: canaryHistory.packages.length,
        artifacts: [],
        isLiveSynced: false,
      };
    }

    return {
      key: 'canary',
      version: null,
      timestamp: null,
      tone: 'default',
      statusKey: 'notPublished',
      meta: null,
      metaKey: 'noReleases',
      artifacts: [],
      isLiveSynced: false,
    };
  })();

  // ── Preparing ──────────────────────────────────────────────────────────────
  const preparingSlot: ChannelSlot = (() => {
    const train = input.activeTrain;
    if (train && (train.state === 'planned' || train.state === 'running' || train.state === 'failed')) {
      const tone: ChannelHealthTone =
        train.state === 'failed'
          ? 'error'
          : train.state === 'running'
            ? 'info'
            : 'warning';
      return {
        key: 'preparing',
        version: train.version,
        timestamp: train.updatedAt,
        tone,
        statusKey: train.state === 'failed' ? 'failed' : train.state === 'running' ? 'pending' : 'draft',
        meta: train.channel,
        metaKey: train.state === 'planned' ? 'awaitingApproval' : undefined,
        artifacts: [],
        isLiveSynced: true,
      };
    }

    if (input.status?.hasPlan && input.status.planStatus === 'ready') {
      return {
        key: 'preparing',
        version: input.timeline?.suggestedVersion ?? null,
        timestamp: null,
        tone: 'warning',
        statusKey: 'draft',
        meta: null,
        metaKey: 'packagesReady',
        metaCount: input.status.packagesInPlan,
        artifacts: [],
        isLiveSynced: false,
      };
    }

    if (input.gitRc) {
      return {
        key: 'preparing',
        version: input.gitRc.tag,
        timestamp: null,
        tone: 'default',
        statusKey: 'rcObserved',
        meta: null,
        metaKey: 'gitOnly',
        artifacts: [],
        commitSha: input.gitRc.commit ?? undefined,
        isLiveSynced: false,
      };
    }

    if (input.timeline?.hasUnreleasedChanges && input.timeline.unreleased > 0) {
      return {
        key: 'preparing',
        version: input.timeline.suggestedVersion ?? null,
        timestamp: input.timeline.commits[0]?.date ?? null,
        tone: 'info',
        statusKey: 'unreleased',
        meta: null,
        metaKey: 'unreleasedChanges',
        metaCount: input.timeline.unreleased,
        artifacts: [],
        isLiveSynced: false,
      };
    }

    return {
      key: 'preparing',
      version: null,
      timestamp: null,
      tone: 'default',
      statusKey: 'idle',
      meta: null,
      metaKey: 'idleHint',
      artifacts: [],
      isLiveSynced: false,
    };
  })();

  return [productionSlot, canarySlot, preparingSlot];
}

export function mergeTimelineEntries(
  history: ReleaseHistoryItem[],
  versions: PublishedVersionRecord[],
): TimelineEntry[] {
  const byVersion = new Map<string, PublishedVersionRecord>();
  for (const v of versions) {
    const key = normalizeVersionKey(v.version);
    if (key && !byVersion.has(key)) {
      byVersion.set(key, v);
    }
  }

  const matchedKeys = new Set<string>();
  const fromHistory: TimelineEntry[] = history.map((entry) => {
    const key = entry.version ? normalizeVersionKey(entry.version) : '';
    const matched = key ? byVersion.get(key) : undefined;
    if (matched && key) {
      matchedKeys.add(key);
    }
    return {
      ...entry,
      commitSha: matched?.commitSha,
      npmDistTag: matched?.npmDistTag,
      workflowRunId: matched?.workflowRunId,
      workflowRunUrl: matched?.workflowRunUrl,
      githubReleaseUrl: matched?.githubReleaseUrl,
      smokeStatus: matched?.smokeStatus,
      smokeRunUrl: matched?.smokeRunUrl,
      artifacts: formatArtifactLabels(matched?.artifacts),
      matchedVersion: matched,
    };
  });

  const fromVersionsOnly: TimelineEntry[] = [];
  for (const v of versions) {
    const key = normalizeVersionKey(v.version);
    if (!key || matchedKeys.has(key)) {
      continue;
    }
    matchedKeys.add(key);
    fromVersionsOnly.push({
      id: `version-${v.version}`,
      timestamp: v.publishedAt,
      scope: v.scope || 'root',
      version: v.version,
      packages: [],
      success: v.smokeStatus !== 'failed',
      stage: 'completed',
      channel: v.channel === 'rc' || v.channel === 'candidate' ? v.channel : v.channel,
      commitSha: v.commitSha,
      npmDistTag: v.npmDistTag,
      workflowRunId: v.workflowRunId,
      workflowRunUrl: v.workflowRunUrl,
      githubReleaseUrl: v.githubReleaseUrl,
      smokeStatus: v.smokeStatus,
      smokeRunUrl: v.smokeRunUrl,
      artifacts: formatArtifactLabels(v.artifacts),
      matchedVersion: v,
    } as TimelineEntry);
  }

  return [...fromHistory, ...fromVersionsOnly].sort((a, b) => {
    const ta = Date.parse(a.timestamp || '') || 0;
    const tb = Date.parse(b.timestamp || '') || 0;
    return tb - ta;
  });
}

export function filterTimelineEntries(
  entries: TimelineEntry[],
  filter: TimelineChannelFilter,
): TimelineEntry[] {
  if (filter === 'all') {
    return entries;
  }
  if (filter === 'other') {
    return entries.filter(
      (e) =>
        e.channel !== 'stable' &&
        e.channel !== 'canary' &&
        e.channel !== 'rc' &&
        e.channel !== 'candidate',
    );
  }
  return entries.filter((e) => e.channel === filter);
}

const BREAKING_HEADING_RE = /breaking|major|migration|важн|критич|несовместим|ломающ/i;
const NEW_HEADING_RE = /feat|feature|added|new\b|что нового|новое|добавлен|возможност/i;
const FIX_HEADING_RE = /fix|bug|patch|security|исправлен|ошибк|безопасн/i;
const BREAKING_LINE_RE = /^(?:BREAKING(?:\s+CHANGE)?S?:|[a-z]+(?:\([^)]+\))?!:)/i;
const BULLET_RE = /^\s*[-*+]\s+(.*)$/;
const HEADING_RE = /^#{1,4}\s+(.*)$/;

function cleanBullet(raw: string): string {
  return raw
    .replace(/\s*\([a-f0-9]{7,40}\)\s*$/i, '')
    .replace(/^\*\*([^:*]+):\*\*\s*/, '$1: ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseChangelogGroups(markdown: string | null | undefined): ParsedChangelog {
  if (!markdown || !markdown.trim()) {
    return { groups: [], compatibility: 'unknown', totalItems: 0 };
  }

  const breaking: string[] = [];
  const features: string[] = [];
  const fixes: string[] = [];
  const other: string[] = [];

  let currentSection: 'breaking' | 'new' | 'fixes' | 'other' = 'other';

  const lines = markdown.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const heading = headingMatch[1] ?? '';
      if (BREAKING_HEADING_RE.test(heading)) {
        currentSection = 'breaking';
      } else if (NEW_HEADING_RE.test(heading)) {
        currentSection = 'new';
      } else if (FIX_HEADING_RE.test(heading)) {
        currentSection = 'fixes';
      } else {
        currentSection = 'other';
      }
      continue;
    }

    // Ignore markdown tables and horizontal rules in summary highlights
    if (line.startsWith('|') || /^---+$/.test(line) || line.startsWith('```')) {
      continue;
    }

    const bulletMatch = BULLET_RE.exec(rawLine);
    if (!bulletMatch) {
      continue;
    }

    const content = cleanBullet(bulletMatch[1] ?? '');
    if (!content) {
      continue;
    }

    if (BREAKING_LINE_RE.test(content) || currentSection === 'breaking') {
      breaking.push(content);
    } else if (currentSection === 'new' || /^feat(?:\([^)]+\))?:/i.test(content)) {
      features.push(content);
    } else if (currentSection === 'fixes' || /^fix(?:\([^)]+\))?:/i.test(content)) {
      fixes.push(content);
    } else {
      other.push(content);
    }
  }

  const groups: ChangelogGroup[] = [];
  if (breaking.length > 0) {
    groups.push({ kind: 'breaking', items: breaking });
  }
  if (features.length > 0) {
    groups.push({ kind: 'new', items: features });
  }
  if (fixes.length > 0) {
    groups.push({ kind: 'fixes', items: fixes });
  }
  if (other.length > 0) {
    groups.push({ kind: 'other', items: other });
  }

  const totalItems = breaking.length + features.length + fixes.length + other.length;
  const compatibility: ReleaseCompatibility =
    breaking.length > 0
      ? 'breaking-migration'
      : totalItems > 0 || markdown.trim().length > 0
        ? 'compatible'
        : 'unknown';

  return { groups, compatibility, totalItems };
}

export function extractPendingApprovalBanner(input: {
  workflowApproval?: PendingWorkflowApproval | null;
  activeTrain?: TrainStatusResponse | null;
  status?: StatusResponse;
  timeline?: GitTimelineResponse;
}): PendingApprovalBannerData | null {
  if (input.workflowApproval) {
    const ctx = input.workflowApproval.context ?? {};
    const version =
      typeof ctx.version === 'string' && ctx.version.trim()
        ? ctx.version.trim()
        : typeof ctx.targetVersion === 'string' && ctx.targetVersion.trim()
          ? ctx.targetVersion.trim()
          : null;
    const channel =
      typeof ctx.channel === 'string' && ctx.channel.trim()
        ? ctx.channel.trim()
        : null;
    const upgradeClass =
      typeof ctx.upgradeClass === 'string' ? ctx.upgradeClass : undefined;
    const hasBreaking =
      ctx.hasBreakingChanges === true || upgradeClass === 'breaking-migration';
    const compatibility: ReleaseCompatibility = hasBreaking
      ? 'breaking-migration'
      : upgradeClass === 'drop-in' || ctx.hasBreakingChanges === false
        ? 'compatible'
        : 'unknown';

    return {
      source: 'workflow',
      version,
      channel,
      compatibility,
      runId: input.workflowApproval.runId,
      jobId: input.workflowApproval.jobId,
      stepId: input.workflowApproval.stepId,
      stepName: input.workflowApproval.stepName,
      waitingSince: input.workflowApproval.waitingSince,
    };
  }

  if (input.activeTrain && input.activeTrain.state === 'planned') {
    return {
      source: 'train',
      version: input.activeTrain.version,
      channel: input.activeTrain.channel,
      compatibility:
        input.activeTrain.upgradeClass === 'breaking-migration'
          ? 'breaking-migration'
          : 'compatible',
      trainId: input.activeTrain.trainId,
      waitingSince: input.activeTrain.updatedAt,
    };
  }

  if (input.status?.hasPlan && input.status.planStatus === 'ready') {
    const suggestedBump = input.timeline?.suggestedBump;
    return {
      source: 'plan',
      version: input.timeline?.suggestedVersion ?? null,
      channel: null,
      compatibility:
        suggestedBump === 'major'
          ? 'breaking-migration'
          : suggestedBump && suggestedBump !== 'none'
            ? 'compatible'
            : 'unknown',
      packagesCount: input.status.packagesInPlan,
    };
  }

  return null;
}

export function buildInspectCliCommand(entry: Pick<TimelineEntry, 'scope' | 'id' | 'version'>): string {
  const safeScope = entry.scope || 'root';
  const safeId = entry.id;
  return `kb release report show --scope ${safeScope} --id ${safeId}`;
}

export function formatReleaseDuration(ms: number | null | undefined, locale?: string): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return '—';
  }
  const isRu = Boolean(locale && locale.toLowerCase().startsWith('ru'));
  if (ms < 1000) {
    return isRu ? `${Math.round(ms)} мс` : `${Math.round(ms)}ms`;
  }
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) {
    return isRu ? `${totalSeconds} с` : `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    if (isRu) {
      return seconds > 0 ? `${totalMinutes} мин ${seconds} с` : `${totalMinutes} мин`;
    }
    return seconds > 0 ? `${totalMinutes}m ${seconds}s` : `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (isRu) {
    return minutes > 0 ? `${hours} ч ${minutes} мин` : `${hours} ч`;
  }
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

export function resolveDisplayCurrentVersion(input: {
  scopeVersion?: string | null;
  scopeType?: string;
  versions?: PublishedVersionRecord[];
  channels?: ChannelPointerRecord[];
}): string | undefined {
  const raw = input.scopeVersion ? normalizeVersionKey(input.scopeVersion) : '';
  const isPlaceholder =
    !raw || raw === '0.0.0' || (input.scopeType === 'root' && raw === '0.0.1');
  if (!isPlaceholder) {
    return raw;
  }

  const stablePointer = input.channels?.find((c) => c.channel === 'stable');
  if (stablePointer?.currentVersion) {
    const v = normalizeVersionKey(stablePointer.currentVersion);
    if (v && v !== '0.0.0' && v !== '0.0.1') {
      return v;
    }
  }

  const canaryPointer = input.channels?.find((c) => c.channel === 'canary');
  if (canaryPointer?.currentVersion) {
    const v = normalizeVersionKey(canaryPointer.currentVersion);
    if (v && v !== '0.0.0' && v !== '0.0.1') {
      return v;
    }
  }

  const latestPublished = input.versions?.find((item) => {
    const v = normalizeVersionKey(item.version);
    return Boolean(v && v !== '0.0.0' && v !== '0.0.1');
  });
  return latestPublished ? normalizeVersionKey(latestPublished.version) : undefined;
}
