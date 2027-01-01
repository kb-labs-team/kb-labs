import React, { useEffect, useMemo, useState } from 'react';
import {
  UIButton,
  UIDiffViewer,
  UIIcon,
  UIInput,
  UISkeleton,
  UISkeletonDetail,
  UISurfaceSlot,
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
} from '@kb-labs/sdk/studio';
import type { InspectorTab } from '../hooks/useAgentInspector';
import type { SessionNetDiffResponse } from '../../rest/handlers/session-net-diff-handler.js';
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
import styles from './RightInspector.module.css';

interface RightInspectorProps {
  sessionId: string;
  activeTab: InspectorTab;
  onSelectTab: (tab: InspectorTab) => void;
  onClose: () => void;
  isWorktree?: boolean;
  supportsCompaction?: boolean;
  runnerLabel?: string;
  fallbackWindowTokens?: number;
  selectedRunId?: string | null;
  onSelectRunId?: (runId: string | null) => void;
  planDisabled?: boolean;
  toolAccess?: ToolAccess;
  modelSettings?: ModelSettings;
  onPlanRunStarted?: (runId: string) => void;
  surfaces?: StudioSurfaceDescriptor[];
  activeSurfaceId?: string | null;
  surfaceAttention?: Record<string, StudioSurfaceAttention>;
  onSelectSurface?: (instanceId: string) => void;
  onCloseSurface?: (instanceId: string) => void;
  onSurfaceAttentionChange?: (instanceId: string, state: StudioSurfaceAttention) => void;
  onInsertDraft?: (text: string) => void;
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

function formatNodeDuration(startedAt: string, completedAt?: string): string | null {
  if (!completedAt) { return null; }
  const ms = Date.parse(completedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) { return null; }
  if (ms >= 1000) { return `${(ms / 1000).toFixed(1)}s`; }
  return `${Math.round(ms)}ms`;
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

/**
 * Single swarm-aware Right Inspector (`S-364.4`, `S-368.3–4`, `S-484.2`, `S-494.1–3`).
 * Replaces duplicate PlanReview, RunActivity, and ContextInspector modals.
 * - `>= 1280px`: docked split pane beside transcript.
 * - `768–1279px`: opaque L3 overlay drawer.
 * - `< 768px`: bottom sheet with grab handle.
 */
export function RightInspector({
  sessionId,
  activeTab,
  onSelectTab,
  onClose,
  isWorktree,
  supportsCompaction = true,
  runnerLabel,
  fallbackWindowTokens,
  selectedRunId = null,
  onSelectRunId,
  planDisabled = false,
  toolAccess = 'ask',
  modelSettings = { tier: 'auto', effort: 'default' },
  onPlanRunStarted,
  surfaces = [],
  activeSurfaceId = null,
  surfaceAttention = {},
  onSelectSurface,
  onCloseSurface,
  onSurfaceAttentionChange,
  onInsertDraft,
}: RightInspectorProps) {
  const { t, locale } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const [messageApi, holder] = useUIMessage();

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

  const netDiff = useData<SessionNetDiffResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/net-diff`,
    { enabled: activeTab === 'changes', staleTime: 0 },
  );
  const planQuery = useData<{ plan: TaskPlan | null; revision?: string; specMarkdown?: string }>(
    `/v1/plugins/agents/sessions/${sessionId}/plan`,
    { enabled: activeTab === 'plan', staleTime: 0 },
  );
  const runsQuery = useData<SessionRunsResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/runs`,
    { enabled: activeTab === 'runs', staleTime: 0 },
  );
  const runDetailQuery = useData<SessionRunDetailResponse>(
    `/v1/plugins/agents/sessions/${sessionId}/runs/${effectiveSelectedRunId ?? ''}`,
    { enabled: activeTab === 'runs' && !!effectiveSelectedRunId },
  );
  const runDiffQuery = useData<{ workspaceId: string; baseCommit: string; changedFiles: string[]; diff: string }>(
    `/v1/plugins/agents/run/${runDetailQuery.data?.run.runId ?? ''}/diff`,
    { enabled: activeTab === 'runs' && runDiffOpen && !!runDetailQuery.data?.run.runId },
  );
  const contextQuery = useData<ContextReportDto>(
    `/v1/plugins/agents/sessions/${sessionId}/context`,
    { enabled: activeTab === 'context', staleTime: 0 },
  );
  const contextSettingsQuery = useData<{ contextSettings: ContextSettingsDto }>(
    `/v1/plugins/agents/sessions/${sessionId}/context-settings`,
    { enabled: activeTab === 'context', staleTime: 0 },
  );
  const usageQuery = useData<{ categories: Record<'main' | 'child' | 'safety' | 'compaction', Usage>; totals: Usage }>(
    `/v1/plugins/agents/sessions/${sessionId}/usage`,
    { enabled: activeTab === 'context' && usageOpen },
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
  }, [sessionId]);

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

  const tabs: Array<{ id: InspectorTab; label: string }> = [
    { id: 'changes', label: t('inspector.tabChanges', undefined, 'Changes') },
    { id: 'plan', label: t('inspector.tabPlan', undefined, 'Plan') },
    { id: 'runs', label: t('inspector.tabRuns', undefined, 'Runs') },
    { id: 'context', label: t('inspector.tabContext', undefined, 'Context') },
  ];

  const allRuns = runsQuery.data?.runs ?? [];
  const totalRunNodes = useMemo(() => countTreeNodes(allRuns), [allRuns]);
  const filteredRuns = useMemo(() => filterRunTree(allRuns, swarmFilter), [allRuns, swarmFilter]);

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

  const activeSurface = activeSurfaceId
    ? surfaces.find((s) => s.instanceId === activeSurfaceId) ?? null
    : null;
  const showingSurface = activeSurface !== null;
  const activeSurfaceKey = activeSurface?.instanceId ?? null;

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

  const formatNum = (n: number) => n.toLocaleString(locale);
  const tokenText = (count: number) => t('common.tokens', { count }, '{count, plural, one {# token} other {# tokens}}');
  const unknownText = t('common.unknown', undefined, 'Unknown');
  const usageFormat = (value: number | null) => (value === null ? unknownText : formatNum(value));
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

  const renderRunNode = (node: RunTreeNode) => {
    const iconName = node.status === 'failed'
      ? 'x-circle'
      : node.status === 'running'
        ? 'loader'
        : node.status === 'interrupted'
          ? 'alert-circle'
          : 'check-circle';
    const iconColor = node.status === 'failed'
      ? 'error'
      : node.status === 'running' || node.status === 'interrupted'
        ? 'warning'
        : 'success';
    const dur = formatNodeDuration(node.startedAt, node.completedAt);
    return (
      <div key={node.id} className={styles.runTreeList}>
        <article className={styles.runNodeCard}>
          <div className={styles.runNodeHeader}>
            <UIIcon name={iconName} size="xs" color={iconColor} spin={node.status === 'running'} />
            <UIButton
              size="small"
              variant="text"
              className={styles.runNodeButton}
              aria-label={t('runActivity.inspectAria', { task: node.task }, `Inspect ${node.task}`)}
              onClick={() => setSelectedRun(node.id)}
            >
              {node.task}
            </UIButton>
            <span className={styles.runNodeStatus} data-status={node.status}>{statusText(node.status)}</span>
          </div>
          {(dur || node.summary) && (
            <div className={styles.runNodeMeta}>
              {[dur, node.summary].filter(Boolean).join(' · ')}
            </div>
          )}
        </article>
        {(node.children?.length ?? 0) > 0 && (
          <div className={styles.runTreeChildren}>
            {node.children.map(renderRunNode)}
          </div>
        )}
      </div>
    );
  };

  return (
    <aside
      key={sessionId}
      aria-label={t('inspector.title', undefined, 'Inspector')}
      className={`${styles.inspector} ${showingSurface ? styles.inspectorWide : ''}`}
      style={{
        background: token.colorBgElevated,
        borderColor: token.colorBorderSecondary,
      }}
    >
      {holder}
      <div className={styles.grabHandle} aria-hidden="true" />
      <header className={styles.header} style={{ borderBottomColor: token.colorBorderSecondary }}>
        <div role="tablist" aria-label={t('inspector.title', undefined, 'Inspector')} className={styles.tabBar}>
          {tabs.map((tab) => {
            const selected = !showingSurface && activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSelectTab(tab.id)}
                className={`${styles.tabButton} ${selected ? styles.tabButtonActive : ''}`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
        <UIButton
          size="small"
          variant="text"
          aria-label={t('inspector.closeAria', undefined, 'Close inspector')}
          icon={<UIIcon name="CloseOutlined" size="sm" />}
          onClick={onClose}
        />
      </header>
      {surfaces.length > 0 && (
        <div
          role="tablist"
          aria-label={t('inspector.widgetsAria', undefined, 'Open widgets')}
          className={styles.widgetTabBar}
          style={{ borderBottomColor: token.colorBorderSecondary }}
        >
          {surfaces.map((surface) => {
            const selected = activeSurface?.instanceId === surface.instanceId;
            const title = surface.fallback?.title || surface.surfaceId;
            const attention = surfaceAttention[surface.instanceId] ?? 'idle';
            const attentionLabel = attention === 'needs_approval'
              ? t('inspector.attentionApproval', undefined, 'Approval needed')
              : attention === 'needs_input'
                ? t('inspector.attentionInput', undefined, 'Input needed')
                : undefined;
            return (
              <div
                key={surface.instanceId}
                className={styles.widgetTabItem}
                style={{
                  background: selected ? 'var(--bg-secondary)' : 'transparent',
                  borderColor: selected ? token.colorBorderSecondary : 'transparent',
                  color: selected ? token.colorText : token.colorTextSecondary,
                }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={styles.widgetTabButton}
                  title={attentionLabel ? `${title} · ${attentionLabel}` : title}
                  onClick={() => onSelectSurface?.(surface.instanceId)}
                >
                  <UIIcon name="AppstoreOutlined" size="xs" color={selected ? 'primary' : 'tertiary'} />
                  <span className={styles.widgetTabLabel}>{title}</span>
                  {attention !== 'idle' && (
                    <span
                      className={styles.attentionDot}
                      data-attention={attention}
                      role="status"
                      aria-label={attentionLabel}
                    />
                  )}
                </button>
                {onCloseSurface && (
                  <button
                    type="button"
                    className={styles.widgetTabClose}
                    aria-label={t('inspector.closeWidgetAria', { title }, `Close ${title}`)}
                    onClick={() => onCloseSurface(surface.instanceId)}
                  >
                    <UIIcon name="CloseOutlined" size="xs" color="tertiary" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showingSurface ? (
        <div className={styles.surfaceBody}>
          <UISurfaceSlot
            key={activeSurface.instanceId}
            descriptor={activeSurface}
            placement="inspector"
            bridge={{ insertDraft: onInsertDraft, onAttentionChange: handleActiveAttentionChange }}
          />
        </div>
      ) : (
        <div className={styles.body}>
          {activeTab === 'changes' && (
            <div className={styles.section}>
              {netDiff.isLoading && <UISkeleton active lines={4} />}
              {netDiff.isError && (
                <UIButton size="small" onClick={() => void netDiff.refetch()}>
                  {t('common.retry', undefined, 'Retry')}
                </UIButton>
              )}
              {!netDiff.isLoading && !netDiff.isError && netDiff.data && (
                <>
                  <div className={styles.summaryRow}>
                    <UITypographyText strong className={styles.statsText}>
                      {t(
                        'inspector.netDiffSummary',
                        {
                          count: netDiff.data.diffStats.files,
                          added: netDiff.data.diffStats.added,
                          removed: netDiff.data.diffStats.removed,
                        },
                        `${netDiff.data.diffStats.files} files · +${netDiff.data.diffStats.added} -${netDiff.data.diffStats.removed}`,
                      )}
                    </UITypographyText>
                  </div>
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
                  {!netDiff.data.files.length && (
                    <div className={styles.emptyTab}>
                      <UIIcon name="BranchesOutlined" size="md" color="tertiary" />
                      <UITypographyText type="secondary" className={styles.emptyTabText}>
                        {t('inspector.emptyChanges', undefined, 'No net file changes in this session yet.')}
                      </UITypographyText>
                    </div>
                  )}
                  {netDiff.data.files.map((file) => (
                    <article key={file.filePath} className={styles.fileCard} style={{ borderColor: token.colorBorderSecondary }}>
                      <div className={styles.fileHeader}>
                        <code className={styles.filePath}>{file.filePath}</code>
                        <div className={styles.fileBadges}>
                          {file.conflict && <UITag color="error">{t('inspector.conflict', undefined, 'conflict')}</UITag>}
                          {file.binary && <UITag>{t('inspector.binary', undefined, 'binary')}</UITag>}
                          {!file.binary && (
                            <span className={styles.statsText}>+{file.added} -{file.removed}</span>
                          )}
                        </div>
                      </div>
                      {!file.binary && file.diff && (
                        <UIDiffViewer diff={file.diff} maxHeight={260} />
                      )}
                    </article>
                  ))}
                </>
              )}
            </div>
          )}

          {activeTab === 'plan' && (
            <div className={styles.section}>
              {planQuery.isLoading && <UISkeleton active lines={4} />}
              {planQuery.isError && (
                <UIButton size="small" onClick={() => void planQuery.refetch()}>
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

          {activeTab === 'runs' && (
            <div className={styles.section}>
              {effectiveSelectedRunId ? (
                <section aria-label={t('runActivity.detailsAria', undefined, 'Run details')} className={styles.section}>
                  <div className={styles.detailNav}>
                    <UIButton size="small" variant="text" onClick={() => setSelectedRun(null)}>
                      ← {t('runActivity.backToRuns', undefined, 'Back to runs')}
                    </UIButton>
                    <UIButton size="small" variant="text" onClick={onClose}>
                      {t('runActivity.returnToConversation', undefined, 'Return to conversation')}
                    </UIButton>
                  </div>
                  {runDetailQuery.isLoading && <UISkeletonDetail variant="drawer" />}
                  {runDetailQuery.isError && (
                    <UIButton size="small" onClick={() => void runDetailQuery.refetch()}>
                      {t('runActivity.retryDetails', undefined, 'Retry run details')}
                    </UIButton>
                  )}
                  {runDetailQuery.data && (
                    <div className={styles.section}>
                      <div className={styles.summaryRow}>
                        <UITypographyText strong>{runDetailQuery.data.run.task}</UITypographyText>
                        <span className={styles.runNodeStatus} data-status={runDetailQuery.data.run.status}>
                          {statusText(runDetailQuery.data.run.status)}
                        </span>
                      </div>
                      {runDetailQuery.data.run.summary && (
                        <UITypographyParagraph>{runDetailQuery.data.run.summary}</UITypographyParagraph>
                      )}
                      {runDetailQuery.data.run.runId && (
                        <div className={styles.worktreeActions}>
                          <UIButton size="small" onClick={() => setRunDiffOpen((v) => !v)}>
                            {t('runActivity.workspaceDiff', undefined, 'Workspace diff')}
                          </UIButton>
                          <UITypographyLink href={`/p/analytics/llm?runId=${encodeURIComponent(runDetailQuery.data.run.runId)}`}>
                            {t('runActivity.viewSpend', undefined, 'View run spend in Analytics')}
                          </UITypographyLink>
                        </div>
                      )}
                      {runDiffOpen && runDiffQuery.isLoading && <UISkeletonDetail variant="code" />}
                      {runDiffOpen && runDiffQuery.isError && (
                        <UIButton size="small" onClick={() => void runDiffQuery.refetch()}>
                          {t('runActivity.retryDiff', undefined, 'Retry workspace diff')}
                        </UIButton>
                      )}
                      {runDiffOpen && runDiffQuery.data && (
                        <div className={styles.section}>
                          <UITypographyText type="secondary" className={styles.statsText}>
                            {t('runActivity.diffHeader', { workspaceId: runDiffQuery.data.workspaceId, baseCommit: runDiffQuery.data.baseCommit }, `Workspace ${runDiffQuery.data.workspaceId} · Base ${runDiffQuery.data.baseCommit}`)}
                          </UITypographyText>
                          {runDiffQuery.data.changedFiles.length > 0 && (
                            <ul className={styles.evidenceList}>
                              {runDiffQuery.data.changedFiles.map((file) => <li key={file}><code>{file}</code></li>)}
                            </ul>
                          )}
                          <UIDiffViewer diff={runDiffQuery.data.diff} maxHeight={280} />
                        </div>
                      )}
                      <RunEvidence events={runDetailQuery.data.events} />
                    </div>
                  )}
                </section>
              ) : (
                <>
                  {runsQuery.isLoading && <UISkeleton active lines={4} />}
                  {runsQuery.isError && (
                    <UIButton size="small" onClick={() => void runsQuery.refetch()}>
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
                    <div role="tablist" aria-label={t('inspector.tabRuns', undefined, 'Runs')} className={styles.filterRow}>
                      {([
                        { id: 'all', label: t('inspector.swarmFilterAll', undefined, 'All') },
                        { id: 'running', label: t('inspector.swarmFilterRunning', undefined, 'Running') },
                        { id: 'failed', label: t('inspector.swarmFilterFailed', undefined, 'Failed') },
                      ] as const).map((item) => {
                        const active = swarmFilter === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            role="tab"
                            aria-selected={active}
                            onClick={() => setSwarmFilter(item.id)}
                            className={`${styles.filterPill} ${active ? styles.filterPillActive : ''}`}
                          >
                            {item.label}
                          </button>
                        );
                      })}
                    </div>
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

          {activeTab === 'context' && (
            <div className={styles.section}>
              {contextQuery.isLoading && <UISkeleton active lines={4} />}
              {contextQuery.isError && (
                <UIButton size="small" onClick={() => void contextQuery.refetch()}>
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
              {contextQuery.data && contextQuery.data.totalTokens !== null && (
                <>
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
                      <UITypographyText type="secondary" className={styles.statsText}>
                        {contextQuery.data.cache.status === 'reported' && typeof contextQuery.data.cache.cachedTokens === 'number'
                          ? t('context.cachedInput', { tokens: tokenText(contextQuery.data.cache.cachedTokens) }, `Cached input: ${tokenText(contextQuery.data.cache.cachedTokens)}`)
                          : t('context.cachedInputUnknown', undefined, 'Cached input: unknown')}
                      </UITypographyText>
                      <UIButton variant="text" size="small" aria-expanded={cacheOpen} onClick={() => setCacheOpen((v) => !v)}>
                        {t('inspector.cacheDetails', undefined, 'Cache details')}
                      </UIButton>
                      {cacheOpen && (
                        <UITypographyText type="secondary">
                          {contextQuery.data.cache.status === 'reported' && typeof contextQuery.data.cache.inputTokens === 'number'
                            ? t('context.providerReportedInput', { tokens: tokenText(contextQuery.data.cache.inputTokens) }, `Provider-reported input · ${tokenText(contextQuery.data.cache.inputTokens)}.`)
                            : t('context.providerCacheUnavailable', undefined, 'Provider cache statistics unavailable.')}
                        </UITypographyText>
                      )}
                    </div>
                  )}
                  <ContextTimeline timeline={contextQuery.data.timeline} />
                </>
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
                <UIButton variant="text" size="small" aria-expanded={usageOpen} onClick={() => setUsageOpen((v) => !v)}>
                  {t('inspector.runUsage', undefined, 'Run usage')}
                </UIButton>
                {usageOpen && usageQuery.isLoading && <UISkeleton active lines={2} />}
                {usageOpen && usageQuery.isError && (
                  <UIButton size="small" onClick={() => void usageQuery.refetch()}>
                    {t('context.retryUsage', undefined, 'Retry usage')}
                  </UIButton>
                )}
                {usageOpen && usageQuery.data?.categories && usageQuery.data.totals && (
                  <div>
                    {Object.entries(usageLabels).map(([key, label]) => {
                      const item = usageQuery.data!.categories[key as keyof typeof usageLabels];
                      if (!item) { return null; }
                      const cost = item.costUsd == null ? unknownText : t('common.costUsd', { value: formatNum(item.costUsd) }, `${formatNum(item.costUsd)} USD`);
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
                          cost: usageQuery.data.totals.costUsd == null ? unknownText : t('common.costUsd', { value: formatNum(usageQuery.data.totals.costUsd) }, `${formatNum(usageQuery.data.totals.costUsd)} USD`),
                        }, `Total · ${usageFormat(usageQuery.data.totals.inputTokens)} input · ${usageFormat(usageQuery.data.totals.outputTokens)} output`)}
                      </strong>
                    </p>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
