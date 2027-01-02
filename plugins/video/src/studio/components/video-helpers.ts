import * as React from 'react';
import {
  useNavigation,
  type LocaleTranslateParams,
} from '@kb-labs/sdk/studio';
import {
  DEFAULT_VIDEO_PLUGIN_SETTINGS,
  computeTimeline,
  generateSrt,
  inspectFrames,
  type AspectRatio,
  type ComputedTimeline,
  type ExportRecord,
  type FrameLintReport,
  type ReelProject,
} from '../../contracts/index.js';

export {
  buildVideoApiPath,
  createClientFallbackPin,
  createOrFallbackPin,
  downloadExportMp4,
  downloadSrtFile,
  extractVideoSettingsDraft,
  normalizeHostSettingsDoc,
  slugifyReelTitle,
  type HostSettingsWireDoc,
  type NormalizedHostSettingsDoc,
} from './video-io';

export type TranslateFn = (
  key: string,
  params?: LocaleTranslateParams,
  fallback?: string,
) => string;

export type VideoCatalogTab = 'reels' | 'exports' | 'templates';
export type VideoStatusFilter = 'all' | 'ready' | 'draft' | 'attention';
export type ReelLifecycleStatus = 'ready' | 'rendering' | 'draft' | 'attention' | 'failed';

export interface VideoUrlParams {
  tab: VideoCatalogTab;
  reel: string | null;
  rev: number | null;
  aspect: AspectRatio | null;
  status: VideoStatusFilter;
  q: string;
  view: 'settings' | null;
}

const VALID_TABS = new Set<VideoCatalogTab>(['reels', 'exports', 'templates']);
const VALID_STATUS = new Set<VideoStatusFilter>(['all', 'ready', 'draft', 'attention']);
const VALID_ASPECTS = new Set<AspectRatio>(['16:9', '9:16', '1:1']);

export interface VideoTemplateDescriptor {
  id: string;
  name: string;
  description: string;
  fields: readonly string[];
}

export const BUILTIN_SCENE_TEMPLATES: readonly VideoTemplateDescriptor[] = [
  {
    id: 'title-hook',
    name: 'Title Hook',
    description: 'High-contrast opening headline, release badge, and optional CLI command hint.',
    fields: ['badge', 'eyebrow', 'headline', 'subheadline', 'commandHint'],
  },
  {
    id: 'browser-spotlight',
    name: 'Browser Spotlight (AgentDesk)',
    description: 'Window chrome with spring camera zoom to focusRect and collision-safe callout.',
    fields: ['assetId', 'windowTitle', 'urlHint', 'focusRect', 'zoomScale', 'calloutTitle', 'calloutBody'],
  },
  {
    id: 'terminal-typing',
    name: 'Terminal Typing',
    description: 'Deterministic CLI command typing animation with highlighted verification output.',
    fields: ['title', 'promptSymbol', 'command', 'outputLines', 'highlightLine'],
  },
  {
    id: 'code-diff',
    name: 'Code Diff Spotlight',
    description: 'Monospace diff view highlighting added and removed configuration or code lines.',
    fields: ['filePath', 'lines', 'callout'],
  },
  {
    id: 'feature-bento',
    name: 'Feature Bento Grid',
    description: '2-4 capability or metric cards that stack cleanly in 9:16 portrait format.',
    fields: ['heading', 'subheading', 'items'],
  },
  {
    id: 'outro-cta',
    name: 'Outro & CTA',
    description: 'Closing release call-to-action with destination URL and install command.',
    fields: ['headline', 'subheadline', 'url', 'installCommand'],
  },
  {
    id: 'composed-primitives',
    name: 'Composed Primitives',
    description: 'Declarative stack or grid of badges, cards, metrics, code blocks, and verified assets.',
    fields: ['heading', 'layout', 'nodes'],
  },
];

export interface ReelCatalogRow {
  id: string;
  title: string;
  brief: string;
  revision: number;
  revisionCount: number;
  sceneCount: number;
  durationMs: number;
  defaultAspect: AspectRatio;
  targets: AspectRatio[];
  status: ReelLifecycleStatus;
  issueCount: number;
  errorCount: number;
  warningCount: number;
  readyExportCount: number;
  failedExportCount: number;
  updatedAt: string;
  project?: ReelProject;
}

export interface NormalizedVideoOverview {
  engine: {
    reachable: boolean;
    engineUrl: string;
    version?: string;
    authenticated?: boolean;
  };
  reels: ReelCatalogRow[];
  exports: ExportRecord[];
  templates: readonly VideoTemplateDescriptor[];
  metrics: {
    totalReels: number;
    readyExports: number;
    frameIssues: number;
    engineReachable: boolean;
  };
  hasPartialExportFailure: boolean;
}

export interface ReelDetailBundle {
  reel: ReelProject;
  revisions: number[];
  timeline: ComputedTimeline;
  lint: FrameLintReport;
  exports: ExportRecord[];
  srt: string;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isReelProject(val: unknown): val is ReelProject {
  return (
    isPlainObject(val) &&
    typeof val.id === 'string' &&
    typeof val.title === 'string' &&
    Array.isArray(val.scenes)
  );
}

export function parseVideoSearch(rawSearch: string): VideoUrlParams {
  const sp = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  const rawTab = sp.get('tab') as VideoCatalogTab | null;
  const rawStatus = sp.get('status') as VideoStatusFilter | null;
  const rawAspect = sp.get('aspect') as AspectRatio | null;
  const rawRev = sp.get('rev');
  const parsedRev = rawRev ? Number.parseInt(rawRev, 10) : Number.NaN;
  const reel = sp.get('reel')?.trim() || null;

  return {
    tab: rawTab && VALID_TABS.has(rawTab) ? rawTab : 'reels',
    reel,
    rev: Number.isFinite(parsedRev) && parsedRev > 0 ? parsedRev : null,
    aspect: rawAspect && VALID_ASPECTS.has(rawAspect) ? rawAspect : null,
    status: rawStatus && VALID_STATUS.has(rawStatus) ? rawStatus : 'all',
    q: sp.get('q')?.trim() ?? '',
    view: sp.get('view') === 'settings' ? 'settings' : null,
  };
}

export function buildVideoSearch(
  currentRawSearch: string,
  patch: Partial<Record<keyof VideoUrlParams, string | number | null | undefined>>,
): string {
  const sp = new URLSearchParams(
    currentRawSearch.startsWith('?') ? currentRawSearch.slice(1) : currentRawSearch,
  );
  for (const [key, val] of Object.entries(patch)) {
    if (val === null || val === undefined || val === '') {
      sp.delete(key);
    } else if (key === 'tab' && val === 'reels') {
      sp.delete('tab');
    } else if (key === 'status' && val === 'all') {
      sp.delete('status');
    } else {
      sp.set(key, String(val));
    }
  }
  const str = sp.toString();
  return str ? `?${str}` : '';
}

export function useVideoUrlState(initialSearch?: string) {
  const { navigate, currentPath } = useNavigation();
  const hasWindow = typeof window !== 'undefined' && typeof window.location?.search === 'string';
  const useLiveBrowserLocation = hasWindow && initialSearch === undefined;

  const [, bumpLocationTick] = React.useReducer((c: number) => c + 1, 0);
  const [controlledSearch, setControlledSearch] = React.useState<string>(() => initialSearch ?? '');

  React.useEffect(() => {
    if (initialSearch !== undefined) {
      setControlledSearch(initialSearch);
    }
  }, [initialSearch]);

  React.useEffect(() => {
    if (!useLiveBrowserLocation) {
      return;
    }
    const onPopState = () => bumpLocationTick();
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [useLiveBrowserLocation]);

  const rawSearch = useLiveBrowserLocation ? window.location.search : controlledSearch;
  const searchRef = React.useRef(rawSearch);
  searchRef.current = rawSearch;

  const params = React.useMemo(() => parseVideoSearch(rawSearch), [rawSearch]);
  const basePath = currentPath && currentPath.trim().length > 0 ? currentPath : '/p/video';

  const updateParams = React.useCallback(
    (patch: Partial<Record<keyof VideoUrlParams, string | number | null | undefined>>) => {
      const current = useLiveBrowserLocation ? window.location.search : searchRef.current;
      const nextSearch = buildVideoSearch(current, patch);
      searchRef.current = nextSearch;
      if (!useLiveBrowserLocation) {
        setControlledSearch(nextSearch);
      }
      navigate(`${basePath}${nextSearch}`);
    },
    [basePath, navigate, useLiveBrowserLocation],
  );

  return {
    params,
    rawSearch,
    currentPath: basePath,
    updateParams,
  };
}

function deriveReelLifecycleStatus(
  explicitStatus: unknown,
  issueCount: number,
  exportsForReel: readonly ExportRecord[],
  readyCount: number,
  failedCount: number,
): ReelLifecycleStatus {
  if (
    explicitStatus === 'ready' ||
    explicitStatus === 'rendering' ||
    explicitStatus === 'draft' ||
    explicitStatus === 'attention' ||
    explicitStatus === 'failed'
  ) {
    return explicitStatus;
  }
  if (exportsForReel.some((e) => e.status === 'queued' || e.status === 'running')) {
    return 'rendering';
  }
  if (issueCount > 0) {
    return 'attention';
  }
  if (failedCount > 0 && readyCount === 0) {
    return 'failed';
  }
  if (readyCount > 0) {
    return 'ready';
  }
  return 'draft';
}

function extractProjectCandidate(item: Record<string, unknown>): ReelProject | undefined {
  if (isReelProject(item.reel)) {
    return item.reel;
  }
  if (isReelProject(item.project)) {
    return item.project;
  }
  return isReelProject(item) ? item : undefined;
}

function resolveValidTargets(
  rawTargets: unknown,
  fallbackAspect: AspectRatio,
): AspectRatio[] {
  if (!Array.isArray(rawTargets)) {
    return [fallbackAspect];
  }
  const filtered = (rawTargets as AspectRatio[]).filter((a) => VALID_ASPECTS.has(a));
  return filtered.length > 0 ? filtered : ['16:9'];
}

function resolveReelCounts(
  item: Record<string, unknown>,
  rawSummary: Record<string, unknown>,
  lint: FrameLintReport | undefined,
  itemExports: readonly ExportRecord[],
) {
  const errorCount = Number(item.errorCount ?? rawSummary.lintErrors ?? lint?.errorCount ?? 0);
  const warningCount = Number(
    item.warningCount ?? rawSummary.lintWarnings ?? lint?.warningCount ?? 0,
  );
  const issueCount = Number(item.issueCount ?? errorCount + warningCount);
  const readyExportCount = Number(
    item.readyExportCount ??
      rawSummary.readyExports ??
      itemExports.filter((e) => e.status === 'ready').length,
  );
  const failedExportCount = Number(
    item.failedExportCount ?? itemExports.filter((e) => e.status === 'failed').length,
  );
  return { errorCount, warningCount, issueCount, readyExportCount, failedExportCount };
}

function resolveReelStructureMeta(
  item: Record<string, unknown>,
  rawSummary: Record<string, unknown>,
  project: ReelProject | undefined,
  timeline: ComputedTimeline | undefined,
) {
  const revision = Number(project?.revision ?? item.revision ?? 1);
  const revisionCount = Math.max(
    1,
    Number(
      item.revisionCount ??
        (Array.isArray(item.revisions) ? item.revisions.length : revision),
    ),
  );
  const sceneCount = Number(
    project?.scenes.length ?? rawSummary.sceneCount ?? item.sceneCount ?? item.scenesCount ?? 0,
  );
  const durationMs = Number(
    timeline?.totalDurationMs ?? rawSummary.totalDurationMs ?? item.durationMs ?? 0,
  );
  return { revision, revisionCount, sceneCount, durationMs };
}

function normalizeOverviewReelItem(
  item: Record<string, unknown>,
  topExports: readonly ExportRecord[],
  exportMap: Map<string, ExportRecord>,
): ReelCatalogRow | null {
  const project = extractProjectCandidate(item);
  const id = String(project?.id ?? item.id ?? '');
  if (!id) {
    return null;
  }

  const itemExports: ExportRecord[] = Array.isArray(item.exports)
    ? (item.exports.filter(isPlainObject) as unknown as ExportRecord[])
    : topExports.filter((e) => e.reelId === id);

  for (const exp of itemExports) {
    if (typeof exp.id === 'string' && !exportMap.has(exp.id)) {
      exportMap.set(exp.id, exp);
    }
  }

  const timeline = isPlainObject(item.timeline)
    ? (item.timeline as unknown as ComputedTimeline)
    : project
      ? computeTimeline(project)
      : undefined;
  const lint = isPlainObject(item.lint)
    ? (item.lint as unknown as FrameLintReport)
    : project
      ? inspectFrames(project)
      : undefined;

  const rawSummary = isPlainObject(item.summary) ? item.summary : {};
  const counts = resolveReelCounts(item, rawSummary, lint, itemExports);
  const meta = resolveReelStructureMeta(item, rawSummary, project, timeline);
  const itemAspect = item.defaultAspect as AspectRatio;
  const defaultAspect: AspectRatio =
    project?.defaultAspect ?? (VALID_ASPECTS.has(itemAspect) ? itemAspect : '16:9');
  const targets = resolveValidTargets(project?.targets ?? item.targets, defaultAspect);

  return {
    id,
    title: String(project?.title ?? item.title ?? id),
    brief: String(project?.brief ?? item.brief ?? ''),
    ...meta,
    defaultAspect,
    targets,
    status: deriveReelLifecycleStatus(
      item.status,
      counts.issueCount,
      itemExports,
      counts.readyExportCount,
      counts.failedExportCount,
    ),
    ...counts,
    updatedAt: String(project?.updatedAt ?? item.updatedAt ?? new Date().toISOString()),
    ...(project ? { project } : {}),
  };
}

function resolveEngineBlock(obj: Record<string, unknown>): Record<string, unknown> {
  if (isPlainObject(obj.engine)) {
    return obj.engine;
  }
  return isPlainObject(obj.engineStatus) ? obj.engineStatus : {};
}

function collectReelsAndExports(obj: Record<string, unknown>): {
  reels: ReelCatalogRow[];
  allExports: ExportRecord[];
} {
  const topExports: ExportRecord[] = Array.isArray(obj.exports)
    ? (obj.exports.filter(isPlainObject) as unknown as ExportRecord[])
    : [];
  const exportMap = new Map<string, ExportRecord>();
  for (const exp of topExports) {
    if (typeof exp.id === 'string') {
      exportMap.set(exp.id, exp);
    }
  }

  const rawReels = Array.isArray(obj.reels) ? obj.reels : [];
  const reels: ReelCatalogRow[] = [];
  for (const item of rawReels) {
    if (isPlainObject(item)) {
      const row = normalizeOverviewReelItem(item, topExports, exportMap);
      if (row) {
        reels.push(row);
      }
    }
  }

  const allExports = [...exportMap.values()].sort((a, b) =>
    String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')),
  );
  return { reels, allExports };
}

function summarizeOverviewExports(
  reels: readonly ReelCatalogRow[],
  allExports: readonly ExportRecord[],
): { derivedReady: number; derivedFailed: number } {
  if (allExports.length > 0) {
    return {
      derivedReady: allExports.filter((e) => e.status === 'ready').length,
      derivedFailed: allExports.filter((e) => e.status === 'failed').length,
    };
  }
  return {
    derivedReady: reels.reduce((sum, r) => sum + r.readyExportCount, 0),
    derivedFailed: reels.reduce((sum, r) => sum + r.failedExportCount, 0),
  };
}

export function normalizeOverviewPayload(raw: unknown): NormalizedVideoOverview {
  const obj = isPlainObject(raw) ? raw : {};
  const rawEngine = resolveEngineBlock(obj);
  const rawMetrics = isPlainObject(obj.metrics) ? obj.metrics : {};

  const engineReachable = Boolean(
    rawEngine.reachable ?? rawMetrics.engineReachable ?? false,
  );
  const engineUrl =
    typeof rawEngine.engineUrl === 'string' && rawEngine.engineUrl.trim()
      ? rawEngine.engineUrl.trim()
      : DEFAULT_VIDEO_PLUGIN_SETTINGS.engineUrl;

  const { reels, allExports } = collectReelsAndExports(obj);
  const { derivedReady, derivedFailed } = summarizeOverviewExports(reels, allExports);

  const readyExportsTotal = Number(
    rawMetrics.readyExports ?? rawMetrics.readyExportsCount ?? derivedReady,
  );
  const frameIssuesTotal = Number(
    rawMetrics.lintIssues ??
      rawMetrics.frameIssues ??
      rawMetrics.lintIssueCount ??
      reels.reduce((sum, r) => sum + r.issueCount, 0),
  );

  const templates: readonly VideoTemplateDescriptor[] =
    Array.isArray(obj.templates) && obj.templates.length > 0
      ? (obj.templates as VideoTemplateDescriptor[])
      : BUILTIN_SCENE_TEMPLATES;

  const hasPartialExportFailure =
    Boolean(obj.hasPartialFailure) ||
    (readyExportsTotal > 0 && derivedFailed > 0) ||
    reels.some((r) => r.readyExportCount > 0 && r.failedExportCount > 0);

  return {
    engine: {
      reachable: engineReachable,
      engineUrl,
      ...(typeof rawEngine.version === 'string' ? { version: rawEngine.version } : {}),
      ...(typeof rawEngine.authenticated === 'boolean'
        ? { authenticated: rawEngine.authenticated }
        : {}),
    },
    reels,
    exports: allExports,
    templates,
    metrics: {
      totalReels: Number(rawMetrics.totalReels ?? rawMetrics.reelCount ?? reels.length),
      readyExports: readyExportsTotal,
      frameIssues: frameIssuesTotal,
      engineReachable,
    },
    hasPartialExportFailure,
  };
}

export function normalizeReelBundle(raw: unknown): ReelDetailBundle | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const reel = isReelProject(obj.reel)
    ? obj.reel
    : isReelProject(obj.project)
      ? obj.project
      : isReelProject(raw)
        ? raw
        : null;
  if (!reel) {
    return null;
  }

  const revisions =
    Array.isArray(obj.revisions) && obj.revisions.length > 0
      ? obj.revisions
          .map(Number)
          .filter((n) => Number.isFinite(n) && n > 0)
          .sort((a, b) => b - a)
      : [reel.revision];
  const timeline = isPlainObject(obj.timeline)
    ? (obj.timeline as unknown as ComputedTimeline)
    : computeTimeline(reel);
  const lint = isPlainObject(obj.lint)
    ? (obj.lint as unknown as FrameLintReport)
    : inspectFrames(reel);
  const exportsList = Array.isArray(obj.exports)
    ? (obj.exports.filter(isPlainObject) as unknown as ExportRecord[])
    : [];
  const srt = typeof obj.srt === 'string' ? obj.srt : generateSrt(reel);

  return {
    reel,
    revisions,
    timeline,
    lint,
    exports: exportsList,
    srt,
  };
}
