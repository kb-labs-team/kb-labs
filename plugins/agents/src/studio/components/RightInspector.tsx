import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import {
  UIButton,
  UIDrawer,
  UIIcon,
  UIInput,
  UIInspectorPanel,
  UISegmented,
  UISkeleton,
  UISkeletonDetail,
  UISurfaceSlot,
  UITabs,
  UITag,
  UITypographyLink,
  UITypographyParagraph,
  UITypographyText,
  useData,
  useMutateData,
  usePluginI18n,
  useUIMessage,
  useUITheme,
  type StudioSurfaceAttention,
  type StudioSurfaceDescriptor,
  type StudioSurfaceLifecycleState,
  type StudioSurfacePinnedContext,
} from '@kb-labs/sdk/studio';
import type { DiffLineTarget } from '@kb-labs/sdk/studio-code';
import type { InspectorTab } from '../hooks/useAgentInspector';
import {
  fileTabId,
  isCoreTabId,
  surfaceTabId,
  type AgentTabSnapshot,
  type CoreInspectorTabId,
  type WorkspaceTab,
} from '../hooks/useWorkspaceTabs';
import type { SessionNetDiffResponse } from '../../rest/handlers/session-net-diff-handler.js';
import type { SessionFileResponse, SessionGitDiffResponse } from '../../rest/handlers/session-workspace-files-handler.js';
import type { FileLineRange } from '../workspace-link';
import { LazyCodeDiffViewer, LazyFileViewer } from './LazyCodeViewer';
import { useWorkspaceFileOpener } from './WorkspaceMarkdown';
import type {
  ModelSettings,
  RunTreeNode,
  SessionRunDetailResponse,
  SessionRunsResponse,
  TaskPlan,
} from '../../contracts/index.js';
import type { ToolAccess } from './WorkspaceControls';
import { ContextBreakdown, ContextTimeline, type ContextSnapshot, type ContextSource } from './ContextBreakdown';
import { WorkspaceMarkdown } from './WorkspaceMarkdown';
import { isSafeStudioRelativePath } from '../../mcp/client/surface-guard.js';
import { formatDockDuration } from './ComposerDock';
import { LimitsSummary } from './LimitsSummary';
import type { AgentLimitsResponse } from '../hooks/useAgentLimits';
import styles from './RightInspector.module.css';

interface RightInspectorProps {
  sessionId: string;
  activeTab: InspectorTab;
  onSelectTab: (tab: InspectorTab) => void;
  onClose: () => void;
  // Unified browser-tab mode (optional for backwards compatibility with standalone tests)
  tabs?: WorkspaceTab[];
  activeTabId?: string | null;
  onSelectTabId?: (tabId: string) => void;
  onCloseTabId?: (tabId: string) => void;
  onOpenCoreTab?: (tab: CoreInspectorTabId) => void;
  onOpenAgentTab?: (agent: AgentTabSnapshot) => void;
  onOpenSurfaceTab?: (surface: StudioSurfaceDescriptor) => void;
  availableAgents?: AgentTabSnapshot[];
  availableSurfaces?: StudioSurfaceDescriptor[];
  // Domain props
  isWorktree?: boolean;
  supportsCompaction?: boolean;
  runnerLabel?: string;
  fallbackWindowTokens?: number;
  limits?: AgentLimitsResponse | null;
  limitsRefreshing?: boolean;
  onRefreshLimits?: () => void;
  selectedRunId?: string | null;
  onSelectRunId?: (runId: string | null) => void;
  planDisabled?: boolean;
  toolAccess?: ToolAccess;
  modelSettings?: ModelSettings;
  onPlanRunStarted?: (runId: string) => void;
  surfaces?: StudioSurfaceDescriptor[];
  activeSurfaceId?: string | null;
  surfaceAttention?: Record<string, StudioSurfaceAttention>;
  surfaceLifecycle?: Record<string, StudioSurfaceLifecycleState>;
  onSelectSurface?: (instanceId: string) => void;
  onCloseSurface?: (instanceId: string) => void;
  onSurfaceAttentionChange?: (instanceId: string, state: StudioSurfaceAttention) => void;
  onSurfaceLifecycleChange?: (instanceId: string, state: StudioSurfaceLifecycleState) => void;
  onPinSurfaceContext?: (descriptor: StudioSurfaceDescriptor, item: StudioSurfacePinnedContext) => void;
  onOpenFile?: (path: string, highlightLines?: FileLineRange) => void;
  fileRefreshNonce?: number;
  onInsertDraft?: (text: string) => void;
}

interface ReviewCommentItem {
  id: string;
  filePath: string;
  line: number;
  side: DiffLineTarget['side'];
  lineContent: string;
  note: string;
}

interface DraftReviewTarget {
  filePath: string;
  target: DiffLineTarget;
}

type ChangesSource = 'session' | 'working-tree';

function basenameFromPath(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function formatReviewBatchMarkdown(comments: readonly ReviewCommentItem[]): string {
  const lines = ['Please address these inline review comments:', ''];
  for (const comment of comments) {
    const sideLabel = comment.side === 'old' ? ' (old)' : '';
    lines.push(`- **${comment.filePath}:${comment.line}${sideLabel}**`);
    if (comment.lineContent.trim()) {
      lines.push(`  > ${comment.lineContent.trim()}`);
    }
    lines.push(`  ${comment.note.trim()}`);
  }
  return lines.join('\n');
}

function formatChangesMarkdown(
  source: ChangesSource,
  files: ReadonlyArray<{ filePath: string; added: number; removed: number; binary: boolean; status?: string }>,
): string {
  const heading = source === 'working-tree' ? 'Working tree changes' : 'Session changes';
  const lines = [`## ${heading}`, ''];
  for (const f of files) {
    if (f.binary) {
      lines.push(`- \`${f.filePath}\` (binary)`);
    } else {
      lines.push(`- \`${f.filePath}\` (+${f.added} -${f.removed})`);
    }
  }
  return lines.join('\n');
}

function RunToolTimeline({
  events,
  onOpenFile,
}: {
  events: SessionRunDetailResponse['events'];
  onOpenFile?: (path: string, highlightLines?: FileLineRange) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const items = useMemo(() => {
    const byId = new Map<string, { id: string; toolName: string; filePath?: string; success?: boolean; durationMs?: number; status: 'running' | 'done' | 'error' }>();
    const order: string[] = [];
    events.forEach((ev, idx) => {
      if (ev.type === 'tool:start') {
        const data = asRecord(ev.data);
        const toolName = String(data?.toolName ?? 'tool');
        const id = ev.toolCallId ?? `tool-${idx}-${toolName}`;
        const input = asRecord(data?.input);
        const rawPath = typeof input?.path === 'string' ? input.path : (typeof input?.filePath === 'string' ? input.filePath : undefined);
        if (!byId.has(id)) { order.push(id); }
        byId.set(id, { id, toolName, filePath: rawPath, status: 'running' });
      } else if (ev.type === 'tool:end') {
        const data = asRecord(ev.data);
        const toolName = String(data?.toolName ?? 'tool');
        const id = ev.toolCallId ?? `tool-${idx}-${toolName}`;
        const existing = byId.get(id);
        const meta = asRecord(data?.metadata);
        const metaPath = typeof meta?.filePath === 'string' ? meta.filePath : existing?.filePath;
        const success = typeof data?.success === 'boolean' ? data.success : true;
        const durationMs = typeof data?.durationMs === 'number' ? data.durationMs : undefined;
        if (!byId.has(id)) { order.push(id); }
        byId.set(id, {
          id,
          toolName: existing?.toolName ?? toolName,
          filePath: metaPath,
          success,
          durationMs,
          status: success ? 'done' : 'error',
        });
      }
    });
    return order.map((id) => byId.get(id)!);
  }, [events]);

  if (items.length === 0) { return null; }

  return (
    <section aria-label={t('runActivity.toolTimeline', undefined, 'Tool timeline')} className={styles.toolTimeline}>
      <UITypographyText strong>{t('runActivity.toolTimeline', undefined, 'Tool timeline')}</UITypographyText>
      {items.map((item) => (
        <div key={item.id} className={styles.toolTimelineRow}>
          <div className={styles.toolTimelineLeft}>
            <UIIcon
              name={item.status === 'error' ? 'x-circle' : item.status === 'running' ? 'loader' : 'check-circle'}
              size="xs"
              color={item.status === 'error' ? 'error' : item.status === 'running' ? 'warning' : 'success'}
              spin={item.status === 'running'}
            />
            <UITypographyText>{item.toolName}</UITypographyText>
            {item.filePath && onOpenFile ? (
              <button
                type="button"
                className={styles.toolTimelineFileBtn}
                title={item.filePath}
                onClick={() => onOpenFile(item.filePath!)}
              >
                {basenameFromPath(item.filePath)}
              </button>
            ) : item.filePath ? (
              <span className={styles.statsText} title={item.filePath}>{basenameFromPath(item.filePath)}</span>
            ) : null}
          </div>
          {item.durationMs !== undefined && (
            <span className={styles.statsText}>{Math.round(item.durationMs)}ms</span>
          )}
        </div>
      ))}
    </section>
  );
}

interface Usage {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  costUsd: number | null;
}

interface ContextReportDto {
  sources: ContextSource[];
  totalTokens: number | null;
  modelWindowTokens: number | null;
  cache?: { status: 'reported' | 'unknown'; inputTokens?: number; cachedTokens?: number };
  timeline?: ContextSnapshot[];
  proposal?: { proposalId: string; summary: string; beforeTokens: number; afterTokens: number };
}

interface ContextSettingsDto {
  autoCompaction: boolean;
  threshold: number;
}

type SwarmFilter = 'all' | 'running' | 'failed';

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function countTreeNodes(nodes: RunTreeNode[] | undefined): number {
  if (!Array.isArray(nodes)) { return 0; }
  return nodes.reduce((sum, node) => sum + 1 + countTreeNodes(node.children), 0);
}

function filterRunTree(nodes: RunTreeNode[] | undefined, filter: SwarmFilter): RunTreeNode[] {
  if (!Array.isArray(nodes)) { return []; }
  if (filter === 'all') { return nodes; }
  const match = (status: RunTreeNode['status']) =>
    filter === 'running' ? status === 'running' : (status === 'failed' || status === 'interrupted');
  return nodes.flatMap((node) => {
    const filteredChildren = filterRunTree(node.children, filter);
    if (match(node.status) || filteredChildren.length > 0) {
      return [{ ...node, children: filteredChildren }];
    }
    return [];
  });
}

function parseDurationMs(startedAt: string, completedAt?: string): number | undefined {
  if (!completedAt) { return undefined; }
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}

function statusIconInfo(status: AgentTabSnapshot['status']) {
  if (status === 'failed') { return { name: 'x-circle' as const, color: 'error' as const, spin: false }; }
  if (status === 'running') { return { name: 'loader' as const, color: 'warning' as const, spin: true }; }
  if (status === 'interrupted') { return { name: 'alert-circle' as const, color: 'warning' as const, spin: false }; }
  return { name: 'check-circle' as const, color: 'success' as const, spin: false };
}

function RunEvidence({ events }: { events: SessionRunDetailResponse['events'] }) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const policies = events.flatMap((event) => {
    const policy = asRecord(event.metadata?.toolPolicy);
    return policy ? [policy] : [];
  });
  const instructions = events.flatMap((event) => {
    const info = asRecord(event.metadata?.projectInstructions);
    return info ? [info] : [];
  });
  return (
    <>
      {instructions.map((info, index) => (
        <section key={`instructions-${index}`} className={styles.evidenceBlock}>
          <UITypographyText strong>{t('runActivity.projectInstructions', undefined, 'Project instructions')}</UITypographyText>
          {Array.isArray(info.paths) && info.paths.length > 0 && (
            <ul className={styles.evidenceList}>
              {info.paths.filter((p): p is string => typeof p === 'string').map((p, i) => <li key={i}>{p}</li>)}
            </ul>
          )}
          <UITypographyText strong>{t('runActivity.projectSkills', undefined, 'Project skills')}</UITypographyText>
          {Array.isArray(info.skills) && info.skills.length > 0 && (
            <ul className={styles.evidenceList}>
              {info.skills.filter((s): s is string => typeof s === 'string').map((s, i) => <li key={i}>{s}</li>)}
            </ul>
          )}
        </section>
      ))}
      {policies.length > 0 && (
        <section className={styles.evidenceBlock}>
          <UITypographyText strong>{t('runActivity.toolDecisions', undefined, 'Tool decisions')}</UITypographyText>
          <ul className={styles.evidenceList}>
            {policies.map((policy, index) => {
              const assessment = asRecord(policy.assessment);
              const risk = String(assessment?.risk ?? t('common.unknown', undefined, 'Unknown'));
              const tokens = assessment?.tokens == null
                ? t('runActivity.unknownTokens', undefined, 'Unknown tokens')
                : t('common.tokens', { count: Number(assessment.tokens) }, '{count, plural, one {# token} other {# tokens}}');
              const cost = assessment?.costUsd == null
                ? t('runActivity.unknownCost', undefined, 'Unknown cost')
                : t('common.costUsd', { value: String(assessment.costUsd) }, `${String(assessment.costUsd)} USD`);
              return (
                <li key={index}>
                  {policy.allowed ? t('runActivity.allowed', undefined, 'Allowed') : t('runActivity.blocked', undefined, 'Blocked')}
                  {' · '}
                  {typeof policy.reason === 'string' ? policy.reason : t('runActivity.reasonUnavailable', undefined, 'Reason unavailable')}
                  {assessment && (
                    <UITypographyText type="secondary">
                      {' · '}
                      {t('runActivity.safetyAssessment', { risk, tokens, cost }, `Safety assessment · ${risk} · ${tokens} · ${cost}`)}
                    </UITypographyText>
                  )}
                </li>
              );
            })}
          </ul>
          <UITypographyLink href="/p/activity">
            {t('runActivity.openActivityPending', undefined, 'Open Activity for pending confirmations')}
          </UITypographyLink>
        </section>
      )}
    </>
  );
}

function useIsDesktopInspector(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') { return true; }
    // Use max-width query so unconfigured jsdom matchMedia mocks (always returning false) default to desktop split pane.
    return !window.matchMedia('(max-width: 1279px)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') { return; }
    const mql = window.matchMedia('(max-width: 1279px)');
    const onChange = (event: MediaQueryListEvent) => setIsDesktop(!event.matches);
    setIsDesktop(!mql.matches);
    mql.addEventListener?.('change', onChange);
    return () => mql.removeEventListener?.('change', onChange);
  }, []);

  return isDesktop;
}

/**
 * Canonical Studio session inspector built on `UIInspectorPanel` (desktop drag-resize split pane)
 * and `UIDrawer` (`< 1280px` slide-over / mobile bottom sheet with detents and gestures).
 *
 * - Always keeps the 4 core session tabs (`Changes`, `Plan`, `Runs`, `Context`) visible in 1 click.
 * - Subagents open via clean drill-down inside `Runs` (`← Runs`) instead of flooding the tab strip.
 * - Live plugin surfaces (e.g. Agent Desk) appear as closeable dynamic tabs alongside the core tabs.
 */
export function RightInspector({
  sessionId,
  activeTab,
  onSelectTab,
  onClose,
  tabs: controlledTabs,
  activeTabId: controlledActiveTabId,
  onSelectTabId,
  onCloseTabId,
  onOpenCoreTab,
  onOpenAgentTab,
  availableAgents = [],
  isWorktree,
  supportsCompaction = true,
  runnerLabel,
  fallbackWindowTokens,
  limits,
  limitsRefreshing,
  onRefreshLimits,
  selectedRunId = null,
  onSelectRunId,
  planDisabled = false,
  toolAccess = 'ask',
  modelSettings = { tier: 'auto', effort: 'default' },
  onPlanRunStarted,
  surfaces = [],
  activeSurfaceId = null,
  surfaceAttention = {},
  surfaceLifecycle = {},
  onSelectSurface,
  onCloseSurface,
  onSurfaceAttentionChange,
  onSurfaceLifecycleChange,
  onPinSurfaceContext,
  onOpenFile: onOpenFileProp,
  fileRefreshNonce = 0,
  onInsertDraft,
}: RightInspectorProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const [messageApi, holder] = useUIMessage();
  const isDesktop = useIsDesktopInspector();
  const inRouter = useInRouterContext();
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const contextFileOpener = useWorkspaceFileOpener();
  const onOpenFile = onOpenFileProp ?? contextFileOpener ?? undefined;

  const browserTabMode = Array.isArray(controlledTabs);

  const [inspectorWidth, setInspectorWidth] = useState<number>(460);
  const [changesSource, setChangesSource] = useState<ChangesSource | null>(null);
  const [reviewComments, setReviewComments] = useState<ReviewCommentItem[]>([]);
  const [draftReview, setDraftReview] = useState<DraftReviewTarget | null>(null);
  const [draftReviewNote, setDraftReviewNote] = useState('');

  const [internalRunId, setInternalRunId] = useState<string | null>(selectedRunId);
  const effectiveSelectedRunId = onSelectRunId ? selectedRunId : internalRunId;
  const setSelectedRun = (id: string | null) => {
    if (onSelectRunId) { onSelectRunId(id); } else { setInternalRunId(id); }
    setRunDiffOpen(false);
  };

  const [swarmFilter, setSwarmFilter] = useState<SwarmFilter>('all');
  const [runDiffOpen, setRunDiffOpen] = useState(false);
  const [approvedRevision, setApprovedRevision] = useState<string | null>(null);
  const [cacheOpen, setCacheOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const [surfaceReloadNonce, setSurfaceReloadNonce] = useState<Record<string, number>>({});

  const coreLabels: Record<CoreInspectorTabId, string> = {
    changes: t('inspector.tabChanges', undefined, 'Changes'),
    plan: t('inspector.tabPlan', undefined, 'Plan'),
    runs: t('inspector.tabRuns', undefined, 'Runs'),
    context: t('inspector.tabContext', undefined, 'Context'),
  };

  // Row 1: always keep the 4 pinned core tabs. Row 2: dynamic closeable file/surface tabs.
  const coreTabs: WorkspaceTab[] = useMemo(() => [
    { id: 'changes', kind: 'changes' },
    { id: 'plan', kind: 'plan' },
    { id: 'runs', kind: 'runs' },
    { id: 'context', kind: 'context' },
  ], []);

  const dynamicTabs: WorkspaceTab[] = useMemo(() => {
    const sourceTabs = browserTabMode
      ? controlledTabs!.filter((tab) => tab.kind === 'surface' || tab.kind === 'file')
      : surfaces.map((s) => ({
          id: surfaceTabId(s.instanceId),
          kind: 'surface' as const,
          instanceId: s.instanceId,
          descriptor: s,
        }));
    const seen = new Set<string>();
    return sourceTabs.filter((tab) => {
      if (seen.has(tab.id)) { return false; }
      seen.add(tab.id);
      return true;
    });
  }, [browserTabMode, controlledTabs, surfaces]);

  const effectiveTabs: WorkspaceTab[] = useMemo(
    () => [...coreTabs, ...dynamicTabs],
    [coreTabs, dynamicTabs],
  );

  const effectiveActiveTabId = useMemo(() => {
    if (activeSurfaceId && effectiveTabs.some((tab) => tab.id === surfaceTabId(activeSurfaceId))) {
      return surfaceTabId(activeSurfaceId);
    }
    if (browserTabMode) {
      if (controlledActiveTabId && (controlledActiveTabId.startsWith('surface:') || controlledActiveTabId.startsWith('file:')) && effectiveTabs.some((tab) => tab.id === controlledActiveTabId)) {
        return controlledActiveTabId;
      }
      if (controlledActiveTabId && isCoreTabId(controlledActiveTabId)) {
        return controlledActiveTabId;
      }
      if (controlledActiveTabId && controlledActiveTabId.startsWith('agent:')) {
        return 'runs';
      }
      return activeTab;
    }
    return activeTab;
  }, [browserTabMode, controlledActiveTabId, effectiveTabs, activeSurfaceId, activeTab]);

  const activeTabObj = useMemo(
    () => effectiveTabs.find((tab) => tab.id === effectiveActiveTabId) ?? effectiveTabs[0] ?? null,
    [effectiveTabs, effectiveActiveTabId],
  );

  const activeCoreTab: CoreInspectorTabId | null =
    activeTabObj && isCoreTabId(activeTabObj.id) ? activeTabObj.id : null;
  const activeAgentFromSelection = useMemo(
    () => (activeCoreTab === 'runs' && effectiveSelectedRunId
      ? availableAgents.find((a) => a.runId === effectiveSelectedRunId) ?? null
      : null),
    [activeCoreTab, effectiveSelectedRunId, availableAgents],
  );
  const activeSurface = activeTabObj?.kind === 'surface' ? activeTabObj.descriptor : null;
  const showingSurface = activeSurface !== null;
  const activeFileTab = activeTabObj?.kind === 'file' ? activeTabObj : null;
  const activeSurfaceKey = activeSurface?.instanceId ?? null;
  const queriedRunId = activeCoreTab === 'runs' ? effectiveSelectedRunId : null;

  const netDiff = useData<SessionNetDiffResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/net-diff`,
    { enabled: activeCoreTab === 'changes', staleTime: 0 },
  );
  const gitDiff = useData<SessionGitDiffResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/git-diff`,
    { enabled: activeCoreTab === 'changes', staleTime: 0 },
  );
  const activeFileQuery = useData<SessionFileResponse>(
    activeFileTab ? `/v1/plugins/agents/sessions/${sessionId}/file?path=${encodeURIComponent(activeFileTab.path)}` : '',
    { enabled: activeFileTab !== null, staleTime: 0, retry: false },
  );
  const planQuery = useData<{ plan: TaskPlan | null; revision?: string; specMarkdown?: string }>(
    `/v1/plugins/agents/sessions/${sessionId}/plan`,
    { enabled: activeCoreTab === 'plan', staleTime: 0 },
  );
  const runsQuery = useData<SessionRunsResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/runs`,
    { enabled: activeCoreTab === 'runs', staleTime: 0 },
  );
  const runDetailQuery = useData<SessionRunDetailResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/runs/${queriedRunId ?? ''}`,
    { enabled: activeCoreTab === 'runs' && !!queriedRunId, retry: false },
  );
  const runDiffTargetId = runDetailQuery.data?.run.runId ?? activeAgentFromSelection?.runId ?? queriedRunId ?? '';
  const runDiffQuery = useData<{ available?: boolean; workspaceId: string | null; baseCommit: string | null; changedFiles: string[]; diff: string }>(
    `/v1/plugins/agents/run/${runDiffTargetId}/diff`,
    { enabled: activeCoreTab === 'runs' && runDiffOpen && !!runDiffTargetId },
  );
  const contextQuery = useData<ContextReportDto>(
    `/v1/plugins/agents/sessions/${sessionId}/context`,
    { enabled: activeCoreTab === 'context', staleTime: 0 },
  );
  const contextSettingsQuery = useData<{ contextSettings: ContextSettingsDto }>(
    `/v1/plugins/agents/sessions/${sessionId}/context-settings`,
    { enabled: activeCoreTab === 'context', staleTime: 0 },
  );
  const usageQuery = useData<{ categories: Record<'main' | 'child' | 'safety' | 'compaction', Usage>; totals: Usage }>(
    `/v1/plugins/agents/sessions/${sessionId}/usage`,
    { enabled: activeCoreTab === 'context' && usageOpen },
  );

  const applyWorktree = useMutateData<void, { applied: boolean; changedFiles: string[] }>(
    `/v1/plugins/agents/sessions/${sessionId}/worktree/apply`,
    'POST',
  );
  const discardWorktree = useMutateData<void, { discarded: boolean }>(
    `/v1/plugins/agents/sessions/${sessionId}/worktree`,
    'DELETE',
  );
  const saveContextSettings = useMutateData<ContextSettingsDto, { contextSettings: ContextSettingsDto }>(
    `/v1/plugins/agents/sessions/${sessionId}/context-settings`,
    'PATCH',
  );
  const proposeCompaction = useMutateData<{ instructions?: string }, { proposalId: string; summary: string; beforeTokens: number; afterTokens: number }>(
    `/v1/plugins/agents/sessions/${sessionId}/compaction`,
    'POST',
  );
  const decideCompaction = useMutateData<{ id: string; apply: boolean }, { applied: boolean }>(
    (input) => `/v1/plugins/agents/sessions/${sessionId}/compaction/${input.id}`,
    { method: 'POST', mapBody: (input) => ({ apply: input.apply }) },
  );
  const approvePlan = useMutateData<{ revision: string }, unknown>(
    `/v1/plugins/agents/sessions/${sessionId}/plan/approve`,
    'POST',
  );
  const declinePlan = useMutateData<{ revision: string }, unknown>(
    `/v1/plugins/agents/sessions/${sessionId}/plan/decline`,
    'POST',
  );
  const executePlan = useMutateData<{
    revision: string;
    toolPolicy: { mode: ToolAccess };
    tier: ModelSettings['tier'];
    effort: ModelSettings['effort'];
  }, { runId: string }>(
    `/v1/plugins/agents/sessions/${sessionId}/plan/execute`,
    'POST',
  );

  const [thresholdInput, setThresholdInput] = useState('');
  const [thresholdError, setThresholdError] = useState('');
  const [compactInstructions, setCompactInstructions] = useState('');
  const [proposal, setProposal] = useState<{ proposalId: string; summary: string; beforeTokens: number; afterTokens: number } | null>(null);

  useEffect(() => {
    setProposal(null);
    setThresholdError('');
    setCompactInstructions('');
    setApprovedRevision(null);
    setSwarmFilter('all');
    setRunDiffOpen(false);
    setCacheOpen(false);
    setUsageOpen(false);
    setChangesSource(null);
    setReviewComments([]);
    setDraftReview(null);
    setDraftReviewNote('');
    setSurfaceReloadNonce({});
  }, [sessionId]);

  useEffect(() => {
    if (fileRefreshNonce <= 0) { return; }
    if (activeFileTab) { void activeFileQuery.refetch(); }
    if (activeCoreTab === 'changes') {
      void netDiff.refetch();
      void gitDiff.refetch();
    }
  }, [fileRefreshNonce]);

  useEffect(() => {
    setRunDiffOpen(false);
  }, [effectiveActiveTabId]);

  const currentPlanRevision = planQuery.data?.revision;
  useEffect(() => {
    if (approvedRevision && currentPlanRevision !== approvedRevision) {
      setApprovedRevision(null);
    }
  }, [currentPlanRevision, approvedRevision]);

  useEffect(() => {
    const val = contextSettingsQuery.data?.contextSettings?.threshold;
    if (typeof val === 'number') {
      setThresholdInput(String(val));
    }
  }, [contextSettingsQuery.data]);

  useEffect(() => {
    if (contextQuery.data?.proposal) {
      setProposal(contextQuery.data.proposal);
    }
  }, [contextQuery.data?.proposal]);

  useEffect(() => {
    if (!activeSurfaceKey || !onSurfaceAttentionChange) { return; }
    return () => {
      onSurfaceAttentionChange(activeSurfaceKey, 'idle');
    };
  }, [activeSurfaceKey, onSurfaceAttentionChange]);

  const handleActiveAttentionChange = React.useCallback(
    (state: StudioSurfaceAttention) => {
      if (!activeSurfaceKey || !onSurfaceAttentionChange) { return; }
      if (state !== 'idle' && state !== 'needs_input' && state !== 'needs_approval') { return; }
      onSurfaceAttentionChange(activeSurfaceKey, state);
    },
    [activeSurfaceKey, onSurfaceAttentionChange],
  );

  const handleActiveLifecycleChange = React.useCallback(
    (state: StudioSurfaceLifecycleState) => {
      if (!activeSurfaceKey || !onSurfaceLifecycleChange) { return; }
      if (state !== 'active' && state !== 'reconnecting' && state !== 'ended' && state !== 'error') { return; }
      onSurfaceLifecycleChange(activeSurfaceKey, state);
    },
    [activeSurfaceKey, onSurfaceLifecycleChange],
  );

  const handleActivePinContext = React.useCallback(
    (item: StudioSurfacePinnedContext) => {
      if (!activeSurface || !onPinSurfaceContext) { return; }
      onPinSurfaceContext(activeSurface, item);
    },
    [activeSurface, onPinSurfaceContext],
  );

  // Merge availableAgents fallback when `/runs` returns empty so swarm turns are never shown as "No runs recorded".
  const allRuns: RunTreeNode[] = useMemo(() => {
    const apiRuns = runsQuery.data?.runs ?? [];
    if (apiRuns.length > 0) { return apiRuns; }
    if (availableAgents.length === 0) { return []; }
    return availableAgents.map((agent) => ({
      id: agent.runId,
      task: agent.title,
      status: agent.status ?? 'completed',
      summary: agent.summary ?? agent.task,
      startedAt: '',
      children: [],
    }));
  }, [runsQuery.data?.runs, availableAgents]);

  const totalRunNodes = useMemo(() => countTreeNodes(allRuns), [allRuns]);
  const filteredRuns = useMemo(() => filterRunTree(allRuns, swarmFilter), [allRuns, swarmFilter]);
  const effectiveChangesSource: ChangesSource = useMemo(() => {
    if (changesSource) { return changesSource; }
    const sessionCount = netDiff.data?.files.length ?? 0;
    const gitCount = gitDiff.data?.available ? gitDiff.data.files.length : 0;
    if (sessionCount === 0 && gitCount > 0) {
      return 'working-tree';
    }
    return 'session';
  }, [changesSource, netDiff.data?.files.length, gitDiff.data?.available, gitDiff.data?.files.length]);

  const activeChangeFiles = useMemo(() => {
    if (effectiveChangesSource === 'working-tree' && gitDiff.data?.available) {
      return gitDiff.data.files.map((f) => ({
        filePath: f.filePath,
        added: f.added,
        removed: f.removed,
        binary: f.binary,
        conflict: false,
        untracked: f.untracked,
        diff: f.diff,
      }));
    }
    return (netDiff.data?.files ?? []).map((f) => ({
      filePath: f.filePath,
      added: f.added,
      removed: f.removed,
      binary: f.binary,
      conflict: f.conflict,
      untracked: false,
      diff: f.diff,
    }));
  }, [effectiveChangesSource, gitDiff.data, netDiff.data]);

  const activeDiffStats = useMemo(() => {
    if (effectiveChangesSource === 'working-tree' && gitDiff.data?.available) {
      return gitDiff.data.diffStats;
    }
    return netDiff.data?.diffStats ?? { files: 0, added: 0, removed: 0 };
  }, [effectiveChangesSource, gitDiff.data, netDiff.data]);

  const changedFilesCount = Math.max(
    netDiff.data?.diffStats.files ?? 0,
    gitDiff.data?.available ? gitDiff.data.diffStats.files : 0,
  );
  const runsTabStatus: 'failed' | 'running' | undefined = useMemo(() => {
    const check = (nodes: RunTreeNode[]): 'failed' | 'running' | undefined => {
      let running = false;
      for (const n of nodes) {
        if (n.status === 'failed' || n.status === 'interrupted') { return 'failed'; }
        if (n.status === 'running') { running = true; }
        const child = check(n.children ?? []);
        if (child === 'failed') { return 'failed'; }
        if (child === 'running') { running = true; }
      }
      return running ? 'running' : undefined;
    };
    return check(allRuns);
  }, [allRuns]);

  const handleTabClick = (tab: WorkspaceTab) => {
    if (browserTabMode) {
      if (isCoreTabId(tab.id)) {
        if (tab.id !== 'runs') { setSelectedRun(null); }
        if (onOpenCoreTab) { onOpenCoreTab(tab.id); return; }
        onSelectTab(tab.id);
        return;
      }
      onSelectTabId?.(tab.id);
      return;
    }
    if (tab.kind === 'surface') {
      onSelectSurface?.(tab.instanceId);
    } else if (isCoreTabId(tab.id)) {
      if (tab.id !== 'runs') { setSelectedRun(null); }
      onSelectTab(tab.id);
    }
  };

  const handleTabClose = (tab: WorkspaceTab) => {
    if (tab.kind === 'file') {
      onCloseTabId?.(tab.id);
      return;
    }
    if (tab.kind !== 'surface') { return; }
    onSurfaceAttentionChange?.(tab.instanceId, 'idle');
    onSurfaceLifecycleChange?.(tab.instanceId, 'active');
    if (browserTabMode) {
      onCloseTabId?.(tab.id);
      return;
    }
    onCloseSurface?.(tab.instanceId);
  };

  const canCloseTab = (tab: WorkspaceTab) => {
    if (tab.kind === 'file') { return Boolean(onCloseTabId); }
    if (tab.kind !== 'surface') { return false; }
    return browserTabMode ? Boolean(onCloseTabId) : Boolean(onCloseSurface);
  };

  const handleOpenFileInternal = (filePath: string, highlightLines?: FileLineRange) => {
    if (onOpenFile) {
      onOpenFile(filePath, highlightLines);
    } else if (browserTabMode && onSelectTabId) {
      onSelectTabId(fileTabId(filePath));
    }
  };

  const handleAddReviewComment = () => {
    if (!draftReview || !draftReviewNote.trim()) { return; }
    const line = draftReview.target.side === 'old'
      ? (draftReview.target.oldLineNumber ?? draftReview.target.newLineNumber ?? 1)
      : (draftReview.target.newLineNumber ?? draftReview.target.oldLineNumber ?? 1);
    setReviewComments((prev) => [
      ...prev,
      {
        id: `${draftReview.filePath}:${line}:${Date.now()}`,
        filePath: draftReview.filePath,
        line,
        side: draftReview.target.side,
        lineContent: draftReview.target.content,
        note: draftReviewNote.trim(),
      },
    ]);
    setDraftReview(null);
    setDraftReviewNote('');
  };

  const handleSendReviewBatch = () => {
    if (reviewComments.length === 0 || !onInsertDraft) { return; }
    onInsertDraft(formatReviewBatchMarkdown(reviewComments));
    setReviewComments([]);
    messageApi.success(t('inspector.reviewSentToDraft', undefined, 'Review comments added to composer'));
  };

  const handleCopyChangesMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(formatChangesMarkdown(effectiveChangesSource, activeChangeFiles));
      messageApi.success(t('conversation.copied', undefined, 'Copied'));
    } catch {
      messageApi.error(t('conversation.copyFailed', undefined, 'Could not copy'));
    }
  };

  const handleCommitChangesDraft = () => {
    if (!onInsertDraft) { return; }
    const summary = formatChangesMarkdown(effectiveChangesSource, activeChangeFiles);
    onInsertDraft(`Please commit these changes with a clear conventional commit message:\n\n${summary}`);
  };

  const handleInspectTreeNode = (node: RunTreeNode) => {
    setSelectedRun(node.id);
    if (onOpenAgentTab) {
      const fromAvailable = availableAgents.find((a) => a.runId === node.id);
      onOpenAgentTab(fromAvailable ?? {
        runId: node.id,
        title: node.task,
        task: node.task,
        status: node.status,
        summary: node.summary,
        error: node.status === 'failed' ? node.summary : undefined,
        durationMs: parseDurationMs(node.startedAt, node.completedAt),
      });
    }
  };

  const handleCopyError = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      messageApi.success(t('conversation.copied', undefined, 'Copied'));
    } catch {
      messageApi.error(t('conversation.copyFailed', undefined, 'Could not copy'));
    }
  };

  const handleApplyWorktree = async () => {
    try {
      await applyWorktree.mutateAsync(undefined);
      messageApi.success(t('inspector.applySuccess', undefined, 'Worktree changes applied to branch'));
      void netDiff.refetch();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('common.requestFailed', undefined, 'Request failed'));
    }
  };

  const handleDiscardWorktree = async () => {
    try {
      await discardWorktree.mutateAsync(undefined);
      messageApi.success(t('inspector.discardSuccess', undefined, 'Worktree discarded'));
      void netDiff.refetch();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('common.requestFailed', undefined, 'Request failed'));
    }
  };

  const handleThresholdSave = async () => {
    const parsed = Number(thresholdInput);
    if (!Number.isSafeInteger(parsed) || parsed < 1000 || parsed > 1_000_000) {
      setThresholdError(t('context.thresholdRangeError', undefined, 'Threshold must be between 1,000 and 1,000,000 tokens'));
      return;
    }
    setThresholdError('');
    try {
      const currentAuto = contextSettingsQuery.data?.contextSettings?.autoCompaction ?? true;
      await saveContextSettings.mutateAsync({ autoCompaction: currentAuto, threshold: parsed });
      void contextSettingsQuery.refetch();
      void contextQuery.refetch();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('common.requestFailed', undefined, 'Request failed'));
    }
  };

  const handleProposeCompact = async () => {
    try {
      const result = await proposeCompaction.mutateAsync({
        instructions: compactInstructions.trim() || undefined,
      });
      setProposal(result);
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('context.proposeError', undefined, 'Could not propose compaction'));
    }
  };

  const handleDecideCompact = async (apply: boolean) => {
    if (!proposal) { return; }
    try {
      await decideCompaction.mutateAsync({ id: proposal.proposalId, apply });
      setProposal(null);
      void contextQuery.refetch();
    } catch (error) {
      messageApi.error(error instanceof Error ? error.message : t('context.updateError', undefined, 'Could not update compaction'));
    }
  };

  const handleApprovePlan = async () => {
    if (!currentPlanRevision) { return; }
    try {
      await approvePlan.mutateAsync({ revision: currentPlanRevision });
      setApprovedRevision(currentPlanRevision);
      void planQuery.refetch();
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : t('plan.approveError', undefined, 'Plan approval failed'));
      void planQuery.refetch();
    }
  };

  const handleDeclinePlan = async () => {
    if (!currentPlanRevision) { return; }
    try {
      await declinePlan.mutateAsync({ revision: currentPlanRevision });
      setApprovedRevision(null);
      onClose();
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : t('plan.declineError', undefined, 'Could not decline plan'));
      void planQuery.refetch();
    }
  };

  const handleExecutePlan = async () => {
    if (!currentPlanRevision || approvedRevision !== currentPlanRevision) { return; }
    try {
      const result = await executePlan.mutateAsync({
        revision: currentPlanRevision,
        tier: modelSettings.tier,
        effort: modelSettings.effort,
        toolPolicy: { mode: toolAccess },
      });
      setApprovedRevision(null);
      onPlanRunStarted?.(result.runId);
      onClose();
    } catch (error) {
      setApprovedRevision(null);
      messageApi.error(error instanceof Error ? error.message : t('plan.executeError', undefined, 'Plan execution failed'));
      void planQuery.refetch();
    }
  };

  const formatNum = (n: number) => n.toLocaleString(locale);
  const tokenText = (count: number) => t('common.tokens', { count }, '{count, plural, one {# token} other {# tokens}}');
  const usageFormat = (value: number | null) => (value === null ? '—' : formatNum(value));
  const usageLabels = {
    main: t('context.usageMain', undefined, 'Main execution'),
    child: t('context.usageChild', undefined, 'Child tasks'),
    safety: t('context.usageSafety', undefined, 'Safety checks'),
    compaction: t('context.usageCompaction', undefined, 'Compaction'),
  };

  const statusText = (status: RunTreeNode['status']) =>
    status === 'running'
      ? t('conversation.subagentStatus.running', undefined, 'Running')
      : status === 'completed'
        ? t('conversation.subagentStatus.completed', undefined, 'Completed')
        : status === 'interrupted'
          ? t('conversation.subagentStatus.interrupted', undefined, 'Interrupted')
          : t('conversation.subagentStatus.failed', undefined, 'Failed');

  const getTabMeta = (tab: WorkspaceTab) => {
    switch (tab.kind) {
      case 'changes':
        return { title: coreLabels.changes, icon: 'BranchesOutlined' as const, color: 'secondary' as const, spin: false, attention: undefined };
      case 'plan':
        return { title: coreLabels.plan, icon: 'FileTextOutlined' as const, color: 'secondary' as const, spin: false, attention: undefined };
      case 'runs':
        return { title: coreLabels.runs, icon: 'git-fork' as const, color: 'secondary' as const, spin: false, attention: undefined };
      case 'context':
        return { title: coreLabels.context, icon: 'InfoCircleOutlined' as const, color: 'secondary' as const, spin: false, attention: undefined };
      case 'agent': {
        const info = statusIconInfo(tab.agent.status);
        return { title: tab.agent.title, icon: info.name, color: info.color, spin: info.spin, attention: undefined };
      }
      case 'file':
        return {
          title: basenameFromPath(tab.path),
          icon: 'FileTextOutlined' as const,
          color: 'secondary' as const,
          spin: false,
          attention: undefined,
          fullPath: tab.path,
        };
      case 'surface': {
        const attention = surfaceAttention[tab.instanceId] ?? 'idle';
        const lifecycle = surfaceLifecycle[tab.instanceId] ?? 'active';
        return {
          title: tab.descriptor.fallback?.title || tab.descriptor.surfaceId,
          icon: 'AppstoreOutlined' as const,
          color: 'secondary' as const,
          spin: false,
          attention: attention === 'idle' ? undefined : attention,
          lifecycle: lifecycle === 'active' ? undefined : lifecycle,
        };
      }
    }
  };

  const renderRunNode = (node: RunTreeNode) => {
    const info = statusIconInfo(node.status);
    const dur = formatDockDuration(parseDurationMs(node.startedAt, node.completedAt), locale);
    const showStatusTag = node.status !== 'completed';
    const metaParts = [dur, node.summary && node.summary !== node.task ? node.summary : undefined].filter(Boolean);
    return (
      <div key={node.id} className={styles.runTreeBranch}>
        <UIButton
          variant="text"
          className={styles.runNodeRow}
          aria-label={t('runActivity.inspectAria', { task: node.task }, `Inspect ${node.task}`)}
          onClick={() => handleInspectTreeNode(node)}
        >
          <UIIcon name={info.name} size="xs" color={info.color} spin={info.spin} className={styles.runNodeIcon} />
          <div className={styles.runNodeBody}>
            <div className={styles.runNodeHeader}>
              <span className={styles.runNodeTitle}>{node.task}</span>
              {showStatusTag ? (
                <span className={styles.runNodeStatus} data-status={node.status}>{statusText(node.status)}</span>
              ) : dur ? (
                <span className={styles.runNodeDuration}>{dur}</span>
              ) : null}
            </div>
            {(showStatusTag ? metaParts.length > 0 : Boolean(node.summary && node.summary !== node.task)) && (
              <div className={styles.runNodeMeta}>
                {showStatusTag ? metaParts.join(' · ') : node.summary}
              </div>
            )}
          </div>
        </UIButton>
        {(node.children?.length ?? 0) > 0 && (
          <div className={styles.runTreeChildren}>
            {node.children.map(renderRunNode)}
          </div>
        )}
      </div>
    );
  };

  const renderRunDetail = (snapshot?: AgentTabSnapshot, showBackToRuns = false) => {
    const liveRun = runDetailQuery.data?.run;
    const displayStatus = liveRun?.status ?? snapshot?.status ?? 'completed';
    const displayTitle = snapshot?.title ?? liveRun?.task ?? '';
    const displayTask = snapshot?.task && snapshot.task !== displayTitle ? snapshot.task : (liveRun?.task && liveRun.task !== displayTitle ? liveRun.task : undefined);
    const displaySummary = liveRun?.summary ?? snapshot?.summary;
    const displayError = snapshot?.error ?? (displayStatus === 'failed' ? displaySummary : undefined);
    const displayDuration = formatDockDuration(
      (liveRun?.startedAt ? parseDurationMs(liveRun.startedAt, liveRun.completedAt) : undefined) ?? snapshot?.durationMs,
      locale,
    );
    const icon = statusIconInfo(displayStatus);
    const runIdForLinks = liveRun?.runId ?? snapshot?.runId;

    return (
      <section aria-label={t('runActivity.detailsAria', undefined, 'Run details')} className={styles.section}>
        {showBackToRuns && (
          <div className={styles.detailNav}>
            <UIButton size="small" variant="text" onClick={() => setSelectedRun(null)}>
              ← {t('runActivity.backToRuns', undefined, 'Back to runs')}
            </UIButton>
          </div>
        )}

        {runDetailQuery.isLoading && !snapshot && <UISkeletonDetail variant="drawer" />}
        {runDetailQuery.isError && !snapshot && (
          <UIButton size="small" className={styles.compactAction} onClick={() => void runDetailQuery.refetch()}>
            {t('runActivity.retryDetails', undefined, 'Retry run details')}
          </UIButton>
        )}

        {(liveRun || snapshot) && (
          <div className={styles.section}>
            <div className={styles.summaryRow}>
              <div className={styles.agentTitleGroup}>
                <UIIcon name={icon.name} size="xs" color={icon.color} spin={icon.spin} />
                <UITypographyText strong>{displayTitle}</UITypographyText>
              </div>
              <div className={styles.agentStatusMeta}>
                {displayDuration && <span className={styles.statsText}>{displayDuration}</span>}
                <span className={styles.runNodeStatus} data-status={displayStatus}>
                  {statusText(displayStatus)}
                </span>
              </div>
            </div>

            {displayTask && (
              <div className={styles.agentFieldBlock}>
                <span className={styles.agentFieldLabel}>{t('inspector.agentTaskLabel', undefined, 'Task')}</span>
                <UITypographyParagraph className={styles.agentFieldText}>{displayTask}</UITypographyParagraph>
              </div>
            )}

            {displayStatus === 'failed' && displayError ? (
              <div className={styles.agentErrorBox} role="alert">
                <UITypographyText className={styles.agentErrorText}>{displayError}</UITypographyText>
                <UIButton size="small" onClick={() => void handleCopyError(displayError)}>
                  {t('conversation.copyError', undefined, 'Copy error')}
                </UIButton>
              </div>
            ) : displaySummary ? (
              <div className={styles.agentFieldBlock}>
                <span className={styles.agentFieldLabel}>{t('inspector.agentSummaryLabel', undefined, 'Summary')}</span>
                <WorkspaceMarkdown content={displaySummary} className={styles.planMarkdown} />
              </div>
            ) : null}

            <div className={styles.worktreeActions}>
              {runIdForLinks && (
                <UIButton size="small" aria-expanded={runDiffOpen} onClick={() => setRunDiffOpen((v) => !v)}>
                  {t('runActivity.workspaceDiff', undefined, 'Workspace diff')}
                </UIButton>
              )}
              {snapshot && onInsertDraft && (
                <UIButton size="small" onClick={() => onInsertDraft(`@${snapshot.title} `)}>
                  {t('inspector.mentionInChat', undefined, 'Mention in chat')}
                </UIButton>
              )}
              {!showBackToRuns && browserTabMode && onOpenCoreTab && (
                <UIButton size="small" variant="text" onClick={() => onOpenCoreTab('runs')}>
                  {t('inspector.openSwarmTree', undefined, 'Open Swarm tree')}
                </UIButton>
              )}
              {!showBackToRuns && (
                <UIButton size="small" variant="text" onClick={onClose}>
                  {t('runActivity.returnToConversation', undefined, 'Return to conversation')}
                </UIButton>
              )}
            </div>

            {runIdForLinks && liveRun?.runId && (
              <UITypographyLink
                className={styles.compactAction}
                href={`/p/analytics/llm?runId=${encodeURIComponent(liveRun.runId)}`}
              >
                {t('runActivity.viewSpend', undefined, 'View run spend in Analytics')}
              </UITypographyLink>
            )}

            {runDiffOpen && runDiffQuery.isLoading && <UISkeletonDetail variant="code" />}
            {runDiffOpen && runDiffQuery.isError && (
              <div className={styles.inlineStatusRow}>
                <UITypographyText type="secondary" className={styles.emptyNote}>
                  {t('runActivity.diffLoadError', undefined, 'Could not load file changes.')}
                </UITypographyText>
                <UIButton size="small" className={styles.compactAction} onClick={() => void runDiffQuery.refetch()}>
                  {t('runActivity.retryDiff', undefined, 'Retry workspace diff')}
                </UIButton>
              </div>
            )}
            {runDiffOpen && runDiffQuery.data && (
              runDiffQuery.data.available === false || (runDiffQuery.data.changedFiles.length === 0 && !runDiffQuery.data.diff.trim()) ? (
                <UITypographyText type="secondary" className={styles.emptyNote}>
                  {t('runActivity.noRunDiff', undefined, 'No file changes were recorded in this run.')}
                </UITypographyText>
              ) : (
                <div className={styles.section}>
                  <UITypographyText type="secondary" className={styles.statsText}>
                    {t('runActivity.diffHeader', { workspaceId: runDiffQuery.data.workspaceId ?? '', baseCommit: runDiffQuery.data.baseCommit ?? '' }, `Workspace ${runDiffQuery.data.workspaceId ?? ''} · Base ${runDiffQuery.data.baseCommit ?? ''}`)}
                  </UITypographyText>
                  {runDiffQuery.data.changedFiles.length > 0 && (
                    <ul className={styles.evidenceList}>
                      {runDiffQuery.data.changedFiles.map((file) => <li key={file}><code>{file}</code></li>)}
                    </ul>
                  )}
                  <LazyCodeDiffViewer diff={runDiffQuery.data.diff} maxHeight={280} />
                </div>
              )
            )}

            {runDetailQuery.data?.events && runDetailQuery.data.events.length > 0 && (
              <>
                <RunToolTimeline events={runDetailQuery.data.events} onOpenFile={onOpenFile} />
                <RunEvidence events={runDetailQuery.data.events} />
              </>
            )}
          </div>
        )}
      </section>
    );
  };

  // Row 1 (44px): pinned core tabs only.
  const tabsStrip = (
    <UITabs
      variant="underline"
      size="sm"
      activeKey={activeCoreTab ?? ''}
      tabBarGutter={14}
      tabBarStyle={{ margin: 0 }}
      className={styles.inspectorTabs}
      onChange={(key) => {
        const found = coreTabs.find((tab) => tab.id === key);
        if (found) { handleTabClick(found); }
      }}
      items={coreTabs.map((tab) => {
        const meta = getTabMeta(tab);
        const badgeCount = tab.kind === 'changes' && changedFilesCount > 0 ? changedFilesCount : undefined;
        const showRunsDot = tab.kind === 'runs' && runsTabStatus !== undefined;
        return {
          key: tab.id,
          label: (
            <span className={styles.browserTabWrap} title={meta.title}>
              <span className={styles.browserTabLabel}>
                <span>{meta.title}</span>
                {badgeCount !== undefined && (
                  <span className={styles.tabCountBadge}>{badgeCount}</span>
                )}
                {showRunsDot && (
                  <span
                    className={styles.tabStatusDot}
                    data-status={runsTabStatus}
                    aria-hidden="true"
                  />
                )}
              </span>
            </span>
          ),
        };
      })}
    />
  );

  // Row 2 (32px): closeable dynamic file/surface tabs, only shown when open.
  const dynamicTabsBar = dynamicTabs.length > 0 ? (
    <div
      role="tablist"
      aria-label={t('inspector.openItemsAria', undefined, 'Open files and views')}
      className={styles.dynamicTabsBar}
    >
      {dynamicTabs.map((tab) => {
        const meta = getTabMeta(tab);
        const isActive = tab.id === effectiveActiveTabId;
        const closeable = canCloseTab(tab);
        const attentionLabel = meta.attention === 'needs_approval'
          ? t('inspector.attentionApproval', undefined, 'Approval needed')
          : meta.attention === 'needs_input'
            ? t('inspector.attentionInput', undefined, 'Input needed')
            : undefined;
        const tooltip = 'fullPath' in meta && meta.fullPath
          ? meta.fullPath
          : (attentionLabel ? `${meta.title} · ${attentionLabel}` : meta.title);
        return (
          <div
            key={tab.id}
            role="tab"
            tabIndex={0}
            aria-selected={isActive}
            data-active={isActive ? 'true' : 'false'}
            className={styles.dynamicTab}
            title={tooltip}
            onClick={() => handleTabClick(tab)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                handleTabClick(tab);
              }
            }}
            onAuxClick={(event) => {
              if (event.button === 1 && closeable) {
                event.preventDefault();
                handleTabClose(tab);
              }
            }}
          >
            <UIIcon name={meta.icon} size="xs" color="secondary" />
            <span className={styles.dynamicTabTitle}>{meta.title}</span>
            {meta.attention ? (
              <span
                className={styles.attentionDot}
                data-attention={meta.attention}
                role="status"
                aria-label={attentionLabel}
              />
            ) : 'lifecycle' in meta && meta.lifecycle ? (
              <span
                className={styles.attentionDot}
                data-lifecycle={meta.lifecycle}
                role="status"
                aria-label={meta.lifecycle === 'error'
                  ? t('surface.lifecycle.error', undefined, 'Error')
                  : meta.lifecycle === 'reconnecting'
                    ? t('surface.lifecycle.reconnecting', undefined, 'Reconnecting…')
                    : t('surface.lifecycle.ended', undefined, 'Ended')}
              />
            ) : null}
            {closeable && (
              <button
                type="button"
                className={styles.dynamicTabClose}
                aria-label={t('inspector.closeTabAria', { title: meta.title }, `Close ${meta.title}`)}
                onClick={(event) => {
                  event.stopPropagation();
                  handleTabClose(tab);
                }}
              >
                <UIIcon name="CloseOutlined" size="xs" />
              </button>
            )}
          </div>
        );
      })}
    </div>
  ) : null;

  const isExpandedWidth = inspectorWidth >= 660;
  const expandWidthAction = (
    <button
      type="button"
      className={styles.expandWidthBtn}
      aria-label={isExpandedWidth
        ? t('inspector.collapseWidth', undefined, 'Collapse inspector width')
        : t('inspector.expandWidth', undefined, 'Expand inspector width')}
      title={isExpandedWidth
        ? t('inspector.collapseWidth', undefined, 'Collapse inspector width')
        : t('inspector.expandWidth', undefined, 'Expand inspector width')}
      onClick={() => setInspectorWidth(isExpandedWidth ? 460 : 860)}
    >
      {isExpandedWidth ? (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 2.5H2.5V6M10 2.5h3.5V6M6 13.5H2.5V10M10 13.5h3.5V10" />
        </svg>
      ) : (
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.5 6V2.5H6M13.5 6V2.5H10M2.5 10v3.5H6M13.5 10v3.5H10" />
        </svg>
      )}
    </button>
  );

  const fileTabContent = activeFileTab ? (
    <div className={styles.fileViewerPane}>
      {(activeFileQuery.isLoading || activeFileQuery.isError || (activeFileQuery.data?.isBinary && !activeFileQuery.data?.isImage)) && (
        <div className={styles.fileViewerMeta}>
          <code className={styles.filePath} title={activeFileTab.path}>{activeFileTab.path}</code>
          <UIButton size="small" onClick={() => void activeFileQuery.refetch()}>
            {t('inspector.reloadFile', undefined, 'Reload')}
          </UIButton>
        </div>
      )}
      {activeFileQuery.isLoading && <UISkeletonDetail variant="document" />}
      {activeFileQuery.isError && (
        <div className={styles.emptyTab}>
          <UIIcon name="alert-circle" size="md" color="error" />
          <UITypographyText type="secondary" className={styles.emptyTabText}>
            {t('inspector.fileLoadError', undefined, 'Could not open this file.')}
          </UITypographyText>
          <UIButton size="small" onClick={() => void activeFileQuery.refetch()}>
            {t('common.retry', undefined, 'Retry')}
          </UIButton>
        </div>
      )}
      {activeFileQuery.data && (
        activeFileQuery.data.isBinary && !activeFileQuery.data.isImage ? (
          <div className={styles.emptyTab}>
            <UIIcon name="FileTextOutlined" size="md" color="tertiary" />
            <UITypographyText type="secondary" className={styles.emptyTabText}>
              {t('inspector.binaryFileUnavailable', undefined, 'Binary file preview is unavailable.')}
            </UITypographyText>
          </div>
        ) : (
          <LazyFileViewer
            content={activeFileQuery.data.content}
            path={activeFileQuery.data.path}
            highlightLines={activeFileTab.highlightLines}
            imageSrc={activeFileQuery.data.isImage ? activeFileQuery.data.imageDataUrl : undefined}
            truncated={activeFileQuery.data.truncated}
            truncatedMessage={activeFileQuery.data.truncated
              ? t('inspector.fileTruncated', undefined, 'Showing first 500 KB of this file.')
              : undefined}
            headerExtra={(
              <UIButton size="small" onClick={() => void activeFileQuery.refetch()}>
                {t('inspector.reloadFile', undefined, 'Reload')}
              </UIButton>
            )}
            onLineClick={onInsertDraft ? (lineNumber) => onInsertDraft(`${activeFileTab.path}:${lineNumber} `) : undefined}
          />
        )
      )}
    </div>
  ) : null;

  const activeLifecycle: StudioSurfaceLifecycleState = activeSurface
    ? (surfaceLifecycle[activeSurface.instanceId] ?? 'active')
    : 'active';
  const activeAttention: StudioSurfaceAttention = activeSurface
    ? (surfaceAttention[activeSurface.instanceId] ?? 'idle')
    : 'idle';
  const activeReloadNonce = activeSurface ? (surfaceReloadNonce[activeSurface.instanceId] ?? 0) : 0;
  const activeSafeDestination = activeSurface?.fallback?.destination && isSafeStudioRelativePath(activeSurface.fallback.destination)
    ? activeSurface.fallback.destination
    : null;
  const lifecycleLabel = activeLifecycle === 'error'
    ? t('surface.lifecycle.error', undefined, 'Error')
    : activeLifecycle === 'reconnecting'
      ? t('surface.lifecycle.reconnecting', undefined, 'Reconnecting…')
      : activeLifecycle === 'ended'
        ? t('surface.lifecycle.ended', undefined, 'Ended')
        : t('surface.lifecycle.active', undefined, 'Active');

  const panelBodyContent = showingSurface && activeSurface ? (
    <div className={styles.surfaceBody}>
      <div className={styles.surfaceToolbar} data-testid="surface-lifecycle-toolbar">
        <div className={styles.surfaceToolbarMeta}>
          <span className={styles.surfaceToolbarTitle} title={activeSurface.fallback?.title || activeSurface.surfaceId}>
            {activeSurface.fallback?.title || activeSurface.surfaceId}
          </span>
          <span className={styles.surfaceLifecycleBadge} data-lifecycle={activeLifecycle}>
            <span className={styles.surfaceLifecycleDot} data-lifecycle={activeLifecycle} aria-hidden="true" />
            {lifecycleLabel}
          </span>
          {activeAttention !== 'idle' && (
            <span className={styles.surfaceAttentionBadge} data-attention={activeAttention}>
              {activeAttention === 'needs_approval'
                ? t('inspector.attentionApproval', undefined, 'Approval needed')
                : t('inspector.attentionInput', undefined, 'Input needed')}
            </span>
          )}
        </div>
        <div className={styles.surfaceToolbarActions}>
          <UIButton
            size="small"
            variant="text"
            aria-label={t('surface.reloadAria', undefined, 'Reload surface')}
            title={t('surface.reload', undefined, 'Reload')}
            icon={<UIIcon name="ReloadOutlined" size="xs" />}
            onClick={() => {
              const id = activeSurface.instanceId;
              onSurfaceAttentionChange?.(id, 'idle');
              onSurfaceLifecycleChange?.(id, 'active');
              setSurfaceReloadNonce((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }));
            }}
          />
          {activeSafeDestination && (inRouter ? (
            <Link
              to={activeSafeDestination}
              className={styles.surfaceFullViewLink}
              aria-label={t('surface.openFullViewAria', undefined, 'Open full view')}
              title={t('surface.openFullView', undefined, 'Open full view')}
            >
              <UIIcon name="LinkOutlined" size="xs" />
            </Link>
          ) : (
            <a
              href={activeSafeDestination}
              className={styles.surfaceFullViewLink}
              aria-label={t('surface.openFullViewAria', undefined, 'Open full view')}
              title={t('surface.openFullView', undefined, 'Open full view')}
            >
              <UIIcon name="LinkOutlined" size="xs" />
            </a>
          ))}
          <UIButton
            size="small"
            variant="text"
            aria-label={t('surface.closeAria', undefined, 'Close surface')}
            title={t('common.close', undefined, 'Close')}
            icon={<UIIcon name="CloseOutlined" size="xs" />}
            onClick={() => {
              if (activeTabObj?.kind === 'surface') {
                handleTabClose(activeTabObj);
              }
            }}
          />
        </div>
      </div>
      <div className={styles.surfaceSlotWrap}>
        <UISurfaceSlot
          key={`${activeSurface.instanceId}:${activeReloadNonce}`}
          descriptor={activeSurface}
          placement="inspector"
          bridge={{
            insertDraft: onInsertDraft,
            pinContext: onPinSurfaceContext ? handleActivePinContext : undefined,
            onAttentionChange: handleActiveAttentionChange,
            onLifecycleChange: onSurfaceLifecycleChange ? handleActiveLifecycleChange : undefined,
            requestClose: () => {
              if (sessionIdRef.current !== sessionId) { return; }
              if (activeTabObj?.kind === 'surface') {
                handleTabClose(activeTabObj);
              }
            },
          }}
        />
      </div>
    </div>
  ) : activeFileTab ? fileTabContent : (
    <div className={styles.body}>
      {activeCoreTab === 'changes' && (
            <div className={styles.section}>
              {(netDiff.isLoading && gitDiff.isLoading) && <UISkeleton active lines={4} />}
              {(netDiff.isError && gitDiff.isError) && (
                <UIButton size="small" className={styles.compactAction} onClick={() => { void netDiff.refetch(); void gitDiff.refetch(); }}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              )}
              {(!netDiff.isLoading || !gitDiff.isLoading) && (
                <>
                  {gitDiff.data?.available && (
                    <UISegmented
                      block
                      size="sm"
                      aria-label={t('inspector.changesSourceAria', undefined, 'Changes source')}
                      value={effectiveChangesSource}
                      onChange={(next) => setChangesSource(String(next) as ChangesSource)}
                      options={[
                        { value: 'session', label: t('inspector.sourceSession', undefined, 'Session') },
                        { value: 'working-tree', label: t('inspector.sourceWorkingTree', undefined, 'Working tree') },
                      ]}
                    />
                  )}
                  {reviewComments.length > 0 && (
                    <div className={styles.reviewBar} data-testid="review-batch-bar">
                      <UITypographyText strong className={styles.statsText}>
                        {t('inspector.reviewCount', { count: reviewComments.length }, '{count, plural, one {# review comment ready} other {# review comments ready}}')}
                      </UITypographyText>
                      <div className={styles.changesToolbarActions}>
                        <UIButton size="small" onClick={() => setReviewComments([])}>
                          {t('inspector.clearReview', undefined, 'Clear')}
                        </UIButton>
                        <UIButton
                          size="small"
                          variant="primary"
                          onClick={handleSendReviewBatch}
                          style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
                        >
                          {t('inspector.sendReviewToChat', undefined, 'Send review to chat')}
                        </UIButton>
                      </div>
                    </div>
                  )}
                  {activeChangeFiles.length > 0 && (
                    <div className={styles.changesToolbar}>
                      <UITypographyText strong className={styles.statsText}>
                        {t(
                          'inspector.netDiffSummary',
                          {
                            count: activeDiffStats.files,
                            added: activeDiffStats.added,
                            removed: activeDiffStats.removed,
                          },
                          `${activeDiffStats.files} files · +${activeDiffStats.added} -${activeDiffStats.removed}`,
                        )}
                      </UITypographyText>
                      <div className={styles.changesToolbarActions}>
                        <UIButton size="small" onClick={() => void handleCopyChangesMarkdown()}>
                          {t('inspector.copyMarkdown', undefined, 'Copy Markdown')}
                        </UIButton>
                        {onInsertDraft && (
                          <UIButton size="small" onClick={handleCommitChangesDraft}>
                            {t('inspector.commitChanges', undefined, 'Commit changes…')}
                          </UIButton>
                        )}
                      </div>
                    </div>
                  )}
                  {isWorktree && (
                    <div className={styles.worktreeActions}>
                      <UIButton
                        size="small"
                        variant="primary"
                        loading={applyWorktree.isLoading}
                        onClick={() => void handleApplyWorktree()}
                        style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
                      >
                        {t('inspector.applyWorktree', undefined, 'Apply to branch')}
                      </UIButton>
                      <UIButton
                        size="small"
                        danger
                        loading={discardWorktree.isLoading}
                        onClick={() => void handleDiscardWorktree()}
                      >
                        {t('inspector.discardWorktree', undefined, 'Discard worktree')}
                      </UIButton>
                    </div>
                  )}
                  {!activeChangeFiles.length && (
                    <div className={styles.emptyTab}>
                      <UIIcon name="BranchesOutlined" size="md" color="tertiary" />
                      <UITypographyText type="secondary" className={styles.emptyTabText}>
                        {effectiveChangesSource === 'working-tree'
                          ? t('inspector.emptyWorkingTreeChanges', undefined, 'Working tree is clean.')
                          : t('inspector.emptyChanges', undefined, 'No net file changes in this session yet.')}
                      </UITypographyText>
                    </div>
                  )}
                  {activeChangeFiles.map((file) => (
                    <article key={file.filePath} className={styles.fileCard} style={{ borderColor: token.colorBorderSecondary }}>
                      <div className={styles.fileHeader}>
                        <button
                          type="button"
                          className={styles.openFileBtn}
                          title={file.filePath}
                          onClick={() => handleOpenFileInternal(file.filePath)}
                        >
                          <code className={styles.filePath}>{file.filePath}</code>
                        </button>
                        <div className={styles.fileBadges}>
                          {file.untracked && <UITag>{t('inspector.untracked', undefined, 'new')}</UITag>}
                          {file.conflict && <UITag color="error">{t('inspector.conflict', undefined, 'conflict')}</UITag>}
                          {file.binary && <UITag>{t('inspector.binary', undefined, 'binary')}</UITag>}
                          {!file.binary && (
                            <span className={styles.statsText}>+{file.added} -{file.removed}</span>
                          )}
                        </div>
                      </div>
                      {!file.binary && file.diff && (
                        <LazyCodeDiffViewer
                          diff={file.diff}
                          language={file.filePath.includes('.') ? file.filePath.slice(file.filePath.lastIndexOf('.') + 1) : undefined}
                          maxHeight={320}
                          onLineAction={(target) => {
                            setDraftReview({ filePath: file.filePath, target });
                            setDraftReviewNote('');
                          }}
                          renderInlineSlot={(target) => {
                            const lineNum = target.side === 'old' ? target.oldLineNumber : target.newLineNumber;
                            const isDraftHere = Boolean(
                              draftReview
                              && draftReview.filePath === file.filePath
                              && draftReview.target.side === target.side
                              && (draftReview.target.side === 'old'
                                ? draftReview.target.oldLineNumber === target.oldLineNumber
                                : draftReview.target.newLineNumber === target.newLineNumber),
                            );
                            const savedHere = reviewComments.filter((c) =>
                              c.filePath === file.filePath && c.side === target.side && c.line === lineNum,
                            );
                            if (!isDraftHere && savedHere.length === 0) { return null; }
                            return (
                              <>
                                {savedHere.map((c) => (
                                  <div key={c.id} className={styles.inlineCommentBox}>
                                    <div className={styles.inlineCommentQuote}>&gt; {c.lineContent}</div>
                                    <UITypographyText>{c.note}</UITypographyText>
                                  </div>
                                ))}
                                {isDraftHere && (
                                  <div className={styles.inlineCommentBox}>
                                    <div className={styles.inlineCommentQuote}>&gt; {target.content}</div>
                                    <UIInput
                                      autoFocus
                                      value={draftReviewNote}
                                      placeholder={t('inspector.reviewPlaceholder', undefined, 'Add inline review note…')}
                                      aria-label={t('inspector.reviewPlaceholder', undefined, 'Add inline review note…')}
                                      onChange={setDraftReviewNote}
                                    />
                                    <div className={styles.inlineCommentActions}>
                                      <UIButton size="small" onClick={() => { setDraftReview(null); setDraftReviewNote(''); }}>
                                        {t('common.cancel', undefined, 'Cancel')}
                                      </UIButton>
                                      <UIButton
                                        size="small"
                                        variant="primary"
                                        disabled={!draftReviewNote.trim()}
                                        onClick={handleAddReviewComment}
                                        style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
                                      >
                                        {t('inspector.addComment', undefined, 'Add comment')}
                                      </UIButton>
                                    </div>
                                  </div>
                                )}
                              </>
                            );
                          }}
                        />
                      )}
                    </article>
                  ))}
                </>
              )}
            </div>
          )}

          {activeCoreTab === 'plan' && (
            <div className={styles.section}>
              {planQuery.isLoading && <UISkeleton active lines={4} />}
              {planQuery.isError && (
                <UIButton size="small" className={styles.compactAction} onClick={() => void planQuery.refetch()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              )}
              {!planQuery.isLoading && !planQuery.isError && !planQuery.data?.plan && (
                <div className={styles.emptyTab}>
                  <UIIcon name="FileTextOutlined" size="md" color="tertiary" />
                  <UITypographyText type="secondary" className={styles.emptyTabText}>
                    {t('inspector.emptyPlan', undefined, 'No plan in this session yet.')}
                  </UITypographyText>
                </div>
              )}
              {planQuery.data?.plan && (
                <>
                  <div className={styles.summaryRow}>
                    <UITypographyText strong>{planQuery.data.plan.task}</UITypographyText>
                    {currentPlanRevision && approvedRevision === currentPlanRevision && (
                      <span className={styles.approvedPill}>
                        <UIIcon name="check-circle" size="xs" color="success" />
                        {t('inspector.planApproved', undefined, 'Approved')}
                      </span>
                    )}
                  </div>
                  {planQuery.data.plan.markdown ? (
                    <WorkspaceMarkdown content={planQuery.data.plan.markdown} className={styles.planMarkdown} />
                  ) : planQuery.data.plan.phases.length > 0 ? (
                    <div className={styles.section}>
                      {planQuery.data.plan.phases.map((phase, idx) => (
                        <div key={`${idx}-${phase.name}`} className={styles.planPhaseCard}>
                          <UITypographyText strong>{phase.name}</UITypographyText>
                          {phase.steps.length > 0 && (
                            <ol className={styles.planStepList}>
                              {phase.steps.map((step, sIdx) => <li key={sIdx}>{step.action}</li>)}
                            </ol>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {planQuery.data.specMarkdown && (
                    <section aria-label={t('plan.specAria', undefined, 'Detailed specification')} className={styles.specSection}>
                      <UITypographyText strong>{t('plan.specAria', undefined, 'Detailed specification')}</UITypographyText>
                      <WorkspaceMarkdown content={planQuery.data.specMarkdown} className={styles.planMarkdown} />
                    </section>
                  )}
                  {currentPlanRevision && (
                    <div className={styles.worktreeActions}>
                      <UIButton
                        size="small"
                        disabled={declinePlan.isLoading}
                        onClick={() => void handleDeclinePlan()}
                      >
                        {t('plan.decline', undefined, 'Decline plan')}
                      </UIButton>
                      <UIButton
                        size="small"
                        disabled={planDisabled || approvePlan.isLoading || approvedRevision === currentPlanRevision}
                        onClick={() => void handleApprovePlan()}
                      >
                        {t('plan.approve', undefined, 'Approve plan')}
                      </UIButton>
                      <UIButton
                        size="small"
                        variant="primary"
                        disabled={approvedRevision !== currentPlanRevision || planDisabled || executePlan.isLoading}
                        onClick={() => void handleExecutePlan()}
                        style={approvedRevision === currentPlanRevision && !planDisabled
                          ? { background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }
                          : undefined}
                      >
                        {t('inspector.executePlan', undefined, 'Execute approved plan')}
                      </UIButton>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {activeCoreTab === 'runs' && (
            <div className={styles.section}>
              {effectiveSelectedRunId ? (
                renderRunDetail(availableAgents.find((a) => a.runId === effectiveSelectedRunId), true)
              ) : (
                <>
                  {runsQuery.isLoading && allRuns.length === 0 && <UISkeleton active lines={4} />}
                  {runsQuery.isError && allRuns.length === 0 && (
                    <UIButton size="small" className={styles.compactAction} onClick={() => void runsQuery.refetch()}>
                      {t('common.retry', undefined, 'Retry')}
                    </UIButton>
                  )}
                  {!runsQuery.isLoading && !runsQuery.isError && !allRuns.length && (
                    <div className={styles.emptyTab}>
                      <UIIcon name="git-fork" size="md" color="tertiary" />
                      <UITypographyText type="secondary" className={styles.emptyTabText}>
                        {t('inspector.emptyRuns', undefined, 'No runs recorded in this session yet.')}
                      </UITypographyText>
                    </div>
                  )}
                  {totalRunNodes >= 3 && (
                    <UISegmented
                      block
                      size="sm"
                      aria-label={t('inspector.tabRuns', undefined, 'Runs')}
                      value={swarmFilter}
                      onChange={(next) => setSwarmFilter(String(next) as SwarmFilter)}
                      options={[
                        { value: 'all', label: t('inspector.swarmFilterAll', undefined, 'All') },
                        { value: 'running', label: t('inspector.swarmFilterRunning', undefined, 'Running') },
                        { value: 'failed', label: t('inspector.swarmFilterFailed', undefined, 'Failed') },
                      ]}
                    />
                  )}
                  {filteredRuns.length > 0 && (
                    <div className={styles.runTreeList}>
                      {filteredRuns.map(renderRunNode)}
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {activeCoreTab === 'context' && (
            <div className={styles.section}>
              {contextQuery.isLoading && <UISkeleton active lines={4} />}
              {contextQuery.isError && (
                <UIButton size="small" className={styles.compactAction} onClick={() => void contextQuery.refetch()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              )}
              {!contextQuery.isLoading && !contextQuery.isError && (!contextQuery.data || contextQuery.data.totalTokens === null) && (
                <div className={styles.emptyTab}>
                  <UIIcon name="InfoCircleOutlined" size="md" color="tertiary" />
                  <UITypographyText type="secondary" className={styles.emptyTabText}>
                    {t('inspector.emptyContext', undefined, 'Context details appear after the first model request.')}
                  </UITypographyText>
                  {fallbackWindowTokens ? (
                    <UITypographyText type="secondary" className={styles.statsText}>
                      {t('model.contextWindowInfo', { window: fallbackWindowTokens >= 1_000_000 ? `${(fallbackWindowTokens / 1_000_000).toFixed(1)}M` : `${Math.round(fallbackWindowTokens / 1000)}K` }, `Context window: ${Math.round(fallbackWindowTokens / 1000)}K tokens`)}
                    </UITypographyText>
                  ) : null}
                  {!supportsCompaction && (
                    <UITypographyText type="secondary" className={styles.emptyTabNote}>
                      {t('context.managedByRunner', { runner: runnerLabel ?? 'CLI' }, `Context compaction is managed by ${runnerLabel ?? 'CLI'}.`)}
                    </UITypographyText>
                  )}
                </div>
              )}
              {contextQuery.data && contextQuery.data.totalTokens !== null && (() => {
                const win = contextQuery.data.modelWindowTokens ?? fallbackWindowTokens ?? null;
                const used = contextQuery.data.totalTokens;
                const pct = win && win > 0 ? Math.min(100, Math.round((used / win) * 100)) : null;
                const remaining = win && win > 0 ? Math.max(0, win - used) : null;
                const cacheHit = contextQuery.data.cache?.status === 'reported'
                  && typeof contextQuery.data.cache.inputTokens === 'number'
                  && contextQuery.data.cache.inputTokens > 0
                  && typeof contextQuery.data.cache.cachedTokens === 'number'
                  ? Math.round((contextQuery.data.cache.cachedTokens / contextQuery.data.cache.inputTokens) * 100)
                  : null;
                const fmtK = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n));
                return (
                <>
                  <div className={styles.contextHeroRow} data-testid="context-hero-kpi">
                    <div className={styles.contextHeroCard}>
                      <span className={styles.contextHeroLabel}>{t('context.kpiUsed', undefined, 'Used')}</span>
                      <span className={styles.contextHeroValue}>{pct !== null ? `${pct}%` : fmtK(used)}</span>
                    </div>
                    <div className={styles.contextHeroCard}>
                      <span className={styles.contextHeroLabel}>{t('context.kpiRemaining', undefined, 'Remaining')}</span>
                      <span className={styles.contextHeroValue}>{remaining !== null ? fmtK(remaining) : '—'}</span>
                    </div>
                    <div className={styles.contextHeroCard}>
                      <span className={styles.contextHeroLabel}>{t('context.kpiCache', undefined, 'Cache hit')}</span>
                      <span className={styles.contextHeroValue}>{cacheHit !== null ? `${cacheHit}%` : '—'}</span>
                    </div>
                  </div>
                  <ContextBreakdown sources={contextQuery.data.sources} total={contextQuery.data.totalTokens} />
                  {(contextQuery.data.modelWindowTokens ?? fallbackWindowTokens) ? (
                    <UITypographyText type="secondary" className={styles.statsText}>
                      {t('model.contextWindowInfo', {
                        window: ((contextQuery.data.modelWindowTokens ?? fallbackWindowTokens)!) >= 1_000_000
                          ? `${(((contextQuery.data.modelWindowTokens ?? fallbackWindowTokens)!) / 1_000_000).toFixed(1)}M`
                          : `${Math.round(((contextQuery.data.modelWindowTokens ?? fallbackWindowTokens)!) / 1000)}K`,
                      }, `Context window: ${Math.round(((contextQuery.data.modelWindowTokens ?? fallbackWindowTokens)!) / 1000)}K tokens`)}
                    </UITypographyText>
                  ) : null}
                  {contextQuery.data.cache && (
                    <div className={styles.dividerSection}>
                      {contextQuery.data.cache.status === 'reported' && typeof contextQuery.data.cache.cachedTokens === 'number' ? (
                        <>
                          <UITypographyText type="secondary" className={styles.statsText}>
                            {t('context.cachedInput', { tokens: tokenText(contextQuery.data.cache.cachedTokens) }, `Cached input: ${tokenText(contextQuery.data.cache.cachedTokens)}`)}
                          </UITypographyText>
                          <UIButton
                            variant="text"
                            size="small"
                            className={styles.disclosureButton}
                            icon={<UIIcon name={cacheOpen ? 'DownOutlined' : 'RightOutlined'} size="xs" />}
                            aria-expanded={cacheOpen}
                            onClick={() => setCacheOpen((v) => !v)}
                          >
                            {t('inspector.cacheDetails', undefined, 'Cache details')}
                          </UIButton>
                          {cacheOpen && (
                            <UITypographyText type="secondary" className={styles.emptyNote}>
                              {typeof contextQuery.data.cache.inputTokens === 'number'
                                ? t('context.providerReportedInput', { tokens: tokenText(contextQuery.data.cache.inputTokens) }, `Provider-reported input · ${tokenText(contextQuery.data.cache.inputTokens)}.`)
                                : t('context.providerCacheUnavailable', undefined, 'Provider cache statistics unavailable.')}
                            </UITypographyText>
                          )}
                        </>
                      ) : (
                        <UITypographyText type="secondary" className={styles.statsText}>
                          {t('context.providerCacheUnavailable', undefined, 'Provider cache statistics unavailable.')}
                        </UITypographyText>
                      )}
                    </div>
                  )}
                  <ContextTimeline timeline={contextQuery.data.timeline} />
                </>
                );
              })()}
              {limits && (limits.snapshots.some((s) => s.windows.length > 0)) && (
                <LimitsSummary
                  limits={limits}
                  variant="compact"
                  isRefreshing={limitsRefreshing}
                  onRefresh={onRefreshLimits}
                  showWhenUnsupported={false}
                />
              )}
              {supportsCompaction ? (
                <>
                  {contextSettingsQuery.data?.contextSettings && (
                    <div className={styles.section}>
                      <UITypographyText strong>{t('context.compactionThreshold', undefined, 'Compaction threshold')}</UITypographyText>
                      <div className={styles.worktreeActions}>
                        <UIInput
                          type="number"
                          min={1000}
                          max={1000000}
                          value={thresholdInput}
                          aria-label={t('context.compactionThreshold', undefined, 'Compaction threshold')}
                          onChange={(val) => { setThresholdInput(val); if (thresholdError) { setThresholdError(''); } }}
                        />
                        <UIButton size="small" disabled={saveContextSettings.isLoading} onClick={() => void handleThresholdSave()}>
                          {t('common.save', undefined, 'Save')}
                        </UIButton>
                      </div>
                      {thresholdError && <UITypographyText type="danger" role="alert">{thresholdError}</UITypographyText>}
                    </div>
                  )}
                  <div className={styles.section}>
                    <UIInput
                      value={compactInstructions}
                      aria-label={t('context.compactionInstructions', undefined, 'Compaction instructions')}
                      placeholder={t('context.compactionInstructions', undefined, 'Compaction instructions')}
                      onChange={setCompactInstructions}
                    />
                    <UIButton size="small" disabled={proposeCompaction.isLoading} onClick={() => void handleProposeCompact()}>
                      {t('context.proposeCompaction', undefined, 'Propose compaction')}
                    </UIButton>
                    {proposal && (
                      <article className={`${styles.fileCard} ${styles.fileCardPadded}`} style={{ borderColor: token.colorBorderSecondary }}>
                        <UITypographyText>{proposal.summary}</UITypographyText>
                        <div className={`${styles.worktreeActions} ${styles.worktreeActionsSpaced}`}>
                          <UIButton size="small" disabled={decideCompaction.isLoading} onClick={() => void handleDecideCompact(false)}>
                            {t('context.declineCompaction', undefined, 'Decline compaction')}
                          </UIButton>
                          <UIButton
                            size="small"
                            variant="primary"
                            disabled={decideCompaction.isLoading}
                            onClick={() => void handleDecideCompact(true)}
                            style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
                          >
                            {t('context.applyCompaction', undefined, 'Apply compaction')}
                          </UIButton>
                        </div>
                      </article>
                    )}
                  </div>
                </>
              ) : contextQuery.data && contextQuery.data.totalTokens !== null ? (
                <div className={styles.runnerManagedNote} style={{ borderTopColor: token.colorBorderSecondary }}>
                  <UITypographyText type="secondary" className={styles.statsText}>
                    {t('context.managedByRunner', { runner: runnerLabel ?? 'CLI' }, `Context compaction is managed by ${runnerLabel ?? 'CLI'}.`)}
                  </UITypographyText>
                </div>
              ) : null}
              <div className={styles.dividerSection}>
                <UIButton
                  variant="text"
                  size="small"
                  className={styles.disclosureButton}
                  icon={<UIIcon name={usageOpen ? 'DownOutlined' : 'RightOutlined'} size="xs" />}
                  aria-expanded={usageOpen}
                  onClick={() => setUsageOpen((v) => !v)}
                >
                  {t('inspector.runUsage', undefined, 'Run usage')}
                </UIButton>
                {usageOpen && usageQuery.isLoading && <UISkeleton active lines={2} />}
                {usageOpen && usageQuery.isError && (
                  <UIButton size="small" className={styles.compactAction} onClick={() => void usageQuery.refetch()}>
                    {t('context.retryUsage', undefined, 'Retry usage')}
                  </UIButton>
                )}
                {usageOpen && usageQuery.data?.categories && usageQuery.data.totals && (() => {
                  const hasValues = (item?: Usage | null) =>
                    Boolean(item && (item.inputTokens != null || item.outputTokens != null || item.costUsd != null));
                  const hasAnyUsage =
                    hasValues(usageQuery.data.totals) ||
                    Object.values(usageQuery.data.categories).some((item) => hasValues(item));
                  if (!hasAnyUsage) {
                    return (
                      <UITypographyText type="secondary" className={styles.emptyNote}>
                        {runnerLabel
                          ? t('context.usageUnavailableByRunner', { runner: runnerLabel }, `Token usage and cost are not reported by ${runnerLabel}.`)
                          : t('context.usageUnavailable', undefined, 'Token usage and cost are unavailable for this session.')}
                      </UITypographyText>
                    );
                  }
                  return (
                    <div>
                      {Object.entries(usageLabels).map(([key, label]) => {
                        const item = usageQuery.data!.categories[key as keyof typeof usageLabels];
                        if (!hasValues(item)) { return null; }
                        const cost = item.costUsd == null ? '—' : t('common.costUsd', { value: formatNum(item.costUsd) }, `${formatNum(item.costUsd)} USD`);
                        return (
                          <p key={key} className={styles.usageRowText}>
                            {t('context.usageRow', { label, input: usageFormat(item.inputTokens), output: usageFormat(item.outputTokens), cost }, `${label} · ${usageFormat(item.inputTokens)} input · ${usageFormat(item.outputTokens)} output · ${cost}`)}
                          </p>
                        );
                      })}
                      <p className={styles.usageRowText}>
                        <strong>
                          {t('context.usageTotal', {
                            input: usageFormat(usageQuery.data.totals.inputTokens),
                            output: usageFormat(usageQuery.data.totals.outputTokens),
                            cost: usageQuery.data.totals.costUsd == null ? '—' : t('common.costUsd', { value: formatNum(usageQuery.data.totals.costUsd) }, `${formatNum(usageQuery.data.totals.costUsd)} USD`),
                          }, `Total · ${usageFormat(usageQuery.data.totals.inputTokens)} input · ${usageFormat(usageQuery.data.totals.outputTokens)} output · ${usageQuery.data.totals.costUsd == null ? '—' : `${formatNum(usageQuery.data.totals.costUsd)} USD`}`)}
                        </strong>
                      </p>
                    </div>
                  );
                })()}
              </div>
            </div>
          )}
    </div>
  );

  if (!isDesktop) {
    return (
      <>
        {holder}
        <UIDrawer
          open
          placement="right"
          width={460}
          mobileBottomSheet
          snapPoints={[0.62, 0.92]}
          onClose={onClose}
          title={tabsStrip}
          closeIcon={<UIIcon name="CloseOutlined" size="sm" />}
          rootClassName={styles.inspectorDrawer}
          aria-label={t('inspector.title', undefined, 'Inspector')}
          styles={{
            body: { padding: 0, display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 },
          }}
        >
          {dynamicTabsBar}
          {panelBodyContent}
        </UIDrawer>
      </>
    );
  }

  return (
    <>
      {holder}
      <UIInspectorPanel
        key={sessionId}
        open
        side="right"
        width={inspectorWidth}
        onWidthChange={setInspectorWidth}
        defaultWidth={460}
        minWidth={360}
        maxWidth={960}
        storageKey="kb-agents-inspector-width"
        ariaLabel={t('inspector.title', undefined, 'Inspector')}
        closeLabel={t('inspector.closeAria', undefined, 'Close inspector')}
        resizeHandleLabel={t('inspector.resizeAria', undefined, 'Resize inspector')}
        headerActions={expandWidthAction}
        onClose={onClose}
        title={tabsStrip}
        tabs={dynamicTabsBar}
        className={styles.inspectorPanel}
      >
        {panelBodyContent}
      </UIInspectorPanel>
    </>
  );
}
