import React, { useEffect, useState } from 'react';
import {
  UIButton,
  UIDiffViewer,
  UIIcon,
  UIInput,
  UISkeleton,
  UISurfaceSlot,
  UITag,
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
import type { SessionRunsResponse, TaskPlan } from '../../contracts/index.js';
import { ContextBreakdown, type ContextSource } from './ContextBreakdown';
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
  surfaces?: StudioSurfaceDescriptor[];
  activeSurfaceId?: string | null;
  surfaceAttention?: Record<string, StudioSurfaceAttention>;
  onSelectSurface?: (instanceId: string) => void;
  onCloseSurface?: (instanceId: string) => void;
  onSurfaceAttentionChange?: (instanceId: string, state: StudioSurfaceAttention) => void;
  onInsertDraft?: (text: string) => void;
}

interface ContextReportDto {
  sources: ContextSource[];
  totalTokens: number | null;
  modelWindowTokens: number | null;
  proposal?: { proposalId: string; summary: string; beforeTokens: number; afterTokens: number };
}

interface ContextSettingsDto {
  autoCompaction: boolean;
  threshold: number;
}

/**
 * Non-blocking Right Inspector (`S-484.2`, `S-484.7`, `S-484.8`, `S-477.1–3`, `S-477.7`).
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
  surfaces = [],
  activeSurfaceId = null,
  surfaceAttention = {},
  onSelectSurface,
  onCloseSurface,
  onSurfaceAttentionChange,
  onInsertDraft,
}: RightInspectorProps) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const { token } = useUITheme();
  const [messageApi, holder] = useUIMessage();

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
  const contextQuery = useData<ContextReportDto>(
    `/v1/plugins/agents/sessions/${sessionId}/context`,
    { enabled: activeTab === 'context', staleTime: 0 },
  );
  const contextSettingsQuery = useData<{ contextSettings: ContextSettingsDto }>(
    `/v1/plugins/agents/sessions/${sessionId}/context-settings`,
    { enabled: activeTab === 'context', staleTime: 0 },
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

  const [thresholdInput, setThresholdInput] = useState('');
  const [thresholdError, setThresholdError] = useState('');
  const [compactInstructions, setCompactInstructions] = useState('');
  const [proposal, setProposal] = useState<{ proposalId: string; summary: string; beforeTokens: number; afterTokens: number } | null>(null);

  useEffect(() => {
    setProposal(null);
    setThresholdError('');
    setCompactInstructions('');
  }, [sessionId]);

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
                className={styles.tabButton}
                style={{
                  color: selected ? token.colorText : token.colorTextSecondary,
                  background: selected ? 'var(--bg-secondary)' : 'transparent',
                  boxShadow: selected ? `0 1px 2px rgba(0, 0, 0, 0.16), inset 0 0 0 1px ${token.colorBorderSecondary}` : 'none',
                }}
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
                <UITypographyText strong>{planQuery.data.plan.task}</UITypographyText>
                {planQuery.data.plan.markdown && (
                  <WorkspaceMarkdown content={planQuery.data.plan.markdown} style={{ padding: 0 }} />
                )}
                {planQuery.data.revision && (
                  <div className={styles.worktreeActions}>
                    <UIButton
                      size="small"
                      disabled={declinePlan.isLoading}
                      onClick={() => void declinePlan.mutateAsync({ revision: planQuery.data!.revision! }).then(() => void planQuery.refetch())}
                    >
                      {t('plan.decline', undefined, 'Decline plan')}
                    </UIButton>
                    <UIButton
                      size="small"
                      variant="primary"
                      disabled={approvePlan.isLoading}
                      onClick={() => void approvePlan.mutateAsync({ revision: planQuery.data!.revision! }).then(() => void planQuery.refetch())}
                      style={{ background: token.colorText, color: token.colorBgContainer, borderColor: token.colorText }}
                    >
                      {t('plan.approve', undefined, 'Approve plan')}
                    </UIButton>
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {activeTab === 'runs' && (
          <div className={styles.section}>
            {runsQuery.isLoading && <UISkeleton active lines={4} />}
            {runsQuery.isError && (
              <UIButton size="small" onClick={() => void runsQuery.refetch()}>
                {t('common.retry', undefined, 'Retry')}
              </UIButton>
            )}
            {!runsQuery.isLoading && !runsQuery.isError && !runsQuery.data?.runs?.length && (
              <div className={styles.emptyTab}>
                <UIIcon name="PlayCircleOutlined" size="md" color="tertiary" />
                <UITypographyText type="secondary" className={styles.emptyTabText}>
                  {t('inspector.emptyRuns', undefined, 'No runs recorded in this session yet.')}
                </UITypographyText>
              </div>
            )}
            {!!runsQuery.data?.runs?.length && runsQuery.data.runs.map((run) => (
              <article key={run.id} className={styles.fileCard} style={{ borderColor: token.colorBorderSecondary, padding: 10 }}>
                <div className={styles.summaryRow}>
                  <UITypographyText strong>{run.task}</UITypographyText>
                  <UITag>{run.status}</UITag>
                </div>
                {run.summary && <UITypographyText type="secondary">{run.summary}</UITypographyText>}
              </article>
            ))}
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
                    <article className={styles.fileCard} style={{ borderColor: token.colorBorderSecondary, padding: 10 }}>
                      <UITypographyText>{proposal.summary}</UITypographyText>
                      <div className={styles.worktreeActions} style={{ marginTop: 8 }}>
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
          </div>
        )}
      </div>
      )}
    </aside>
  );
}
