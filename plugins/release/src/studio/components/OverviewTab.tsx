/**
 * Overview tab — human-first product landing view:
 *   Tier 2: Pending Approval Banner (only when a real approval/plan exists)
 *   Tier 2: Calm 3-Channel Status Strip (Production, Canary, Preparing)
 *   Tier 3: Continuous Release Timeline & Product Changelog Viewer
 *   Tier 4: Collapsed Technical Details accordion
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  MEDIA_QUERIES,
  UIAccordion,
  UIAlert,
  UIButton,
  UICodeBlock,
  UIConfirmModal,
  UICopyButton,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIIcon,
  UIInput,
  UIKeyValueList,
  UISegmented,
  UISkeleton,
  UIStatusMark,
  UITag,
  UITimestamp,
  formatErrorMessage,
  formatShortSha,
  useAsyncAction,
  useData,
  useMediaQuery,
  useMutateData,
  usePluginI18n,
  useProjectScope,
} from '@kb-labs/sdk/studio';
import type {
  GitTimelineResponse,
  HistoryChangelogResponse,
  HistoryResponse,
  ReliabilityAnalyticsResponse,
  ReleaseScopeInfo,
  StatusResponse,
  TrainStatusResponse,
  VersionsListResponse,
} from '../../contracts/index.js';
import { readPersistedTrainId } from './train/train-logic';
import { ReleaseDetailDrawer } from './ReleaseDetailDrawer';
import { resolveOverviewHealthSummary } from './reliability-logic';
import {
  channelSemanticVariant,
  deriveChannelSlots,
  extractPendingApprovalBanner,
  filterTimelineEntries,
  formatHistoryRowLabel,
  formatVersionDisplay,
  mergeTimelineEntries,
  parseChangelogGroups,
  type ChannelSlot,
  type PendingWorkflowApproval,
  type TimelineChannelFilter,
  type TimelineEntry,
} from './release-ui-logic';

const DEFAULT_VISIBLE_RELEASES = 6;
const INLINE_PREVIEW_COUNT = 2;

interface PendingApprovalsApiResponse {
  runId: string;
  pending: PendingWorkflowApproval[];
}

interface ResolveApprovalBody {
  jobId: string;
  stepId: string;
  action: 'approve' | 'reject';
  comment?: string;
}

interface OverviewTabProps {
  scope: ReleaseScopeInfo | undefined;
  selectedScope: string;
  scopesLoading?: boolean;
  onPrepareRelease: () => void;
  onOpenTrainApproval: (trainId: string) => void;
  onOpenPromote: (version: string) => void;
  onViewReliability: () => void;
  onBannerActive?: (active: boolean) => void;
}

function ReleaseInlinePreview({
  entry,
  compact,
}: {
  entry: TimelineEntry;
  compact: boolean;
}) {
  const { t } = usePluginI18n('@kb-labs/release');
  const url =
    entry.scope && entry.id
      ? `/v1/plugins/release/history/${encodeURIComponent(entry.scope)}/${encodeURIComponent(entry.id)}/changelog`
      : '';
  const { data } = useData<HistoryChangelogResponse>(url, { enabled: Boolean(url), staleTime: 60_000 });

  const parsed = React.useMemo(() => parseChangelogGroups(data?.markdown), [data?.markdown]);

  if (!data?.markdown || parsed.groups.length === 0) {
    return null;
  }

  // Keep the timeline scannable: max 3 highlights across breaking / new / fixes
  const bullets: Array<{ kind: 'breaking' | 'new' | 'fixes' | 'other'; text: string }> = [];
  for (const group of parsed.groups) {
    for (const text of group.items) {
      if (bullets.length >= 3) {
        break;
      }
      bullets.push({ kind: group.kind, text });
    }
    if (bullets.length >= 3) {
      break;
    }
  }

  if (bullets.length === 0) {
    return null;
  }

  return (
    <div className={`kb-rel-row-preview${compact ? ' kb-rel-row-preview--compact' : ''}`}>
      {parsed.compatibility === 'breaking-migration' && (
        <div>
          <UITag variant="warning">
            {t('timeline.compat.breaking', undefined, 'Breaking changes')}
          </UITag>
        </div>
      )}
      <ul className="kb-rel-changelog-preview-list">
        {bullets.map((b, idx) => (
          <li key={`${entry.id}-hl-${idx}`}>{b.text}</li>
        ))}
      </ul>
    </div>
  );
}

export function OverviewTab({
  scope,
  selectedScope,
  scopesLoading,
  onPrepareRelease,
  onOpenTrainApproval,
  onOpenPromote,
  onViewReliability,
  onBannerActive,
}: OverviewTabProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const [searchParams] = useSearchParams();
  const projectId = useProjectScope();
  const isMobile = useMediaQuery(MEDIA_QUERIES.mobile, false);

  const [channelFilter, setChannelFilter] = React.useState<TimelineChannelFilter>('all');
  const [showAllReleases, setShowAllReleases] = React.useState(false);
  const [selectedEntry, setSelectedEntry] = React.useState<TimelineEntry | null>(null);
  const [rejectModalOpen, setRejectModalOpen] = React.useState(false);
  const [rejectComment, setRejectComment] = React.useState('');

  const workflowRunId = searchParams.get('runId')?.trim() ?? '';
  const activeTrainId = React.useMemo(() => readPersistedTrainId(searchParams), [searchParams]);

  const statusUrl = selectedScope
    ? `/v1/plugins/release/status?scope=${encodeURIComponent(selectedScope)}`
    : '';
  const timelineUrl = selectedScope
    ? `/v1/plugins/release/git-timeline?scope=${encodeURIComponent(selectedScope)}`
    : '';
  const historyUrl = selectedScope
    ? `/v1/plugins/release/history?scope=${encodeURIComponent(selectedScope)}`
    : '';
  const trainUrl = activeTrainId
    ? `/v1/plugins/release/trains/${encodeURIComponent(activeTrainId)}`
    : '';
  const workflowApprovalsUrl =
    projectId && workflowRunId
      ? `/v1/projects/${encodeURIComponent(projectId)}/workflow/runs/${encodeURIComponent(workflowRunId)}/approvals`
      : '';

  const {
    data: statusData,
    isLoading: statusLoading,
    error: statusError,
    refetch: refetchStatus,
  } = useData<StatusResponse>(statusUrl, { enabled: Boolean(statusUrl) });

  const {
    data: timelineData,
    isLoading: timelineLoading,
    refetch: refetchTimeline,
  } = useData<GitTimelineResponse>(timelineUrl, { enabled: Boolean(timelineUrl) });

  const {
    data: historyData,
    isLoading: historyLoading,
    error: historyError,
    refetch: refetchHistory,
  } = useData<HistoryResponse>(historyUrl, { enabled: Boolean(historyUrl) });

  const { data: versionsData, refetch: refetchVersions } = useData<VersionsListResponse>(
    '/v1/plugins/release/versions',
  );

  const { data: reliabilityData } = useData<ReliabilityAnalyticsResponse>(
    '/v1/plugins/release/reliability?window=30d&limit=1',
    { retry: false, staleTime: 60_000 },
  );

  const reliabilitySummary = React.useMemo(
    () => resolveOverviewHealthSummary(reliabilityData),
    [reliabilityData],
  );

  const { data: activeTrainData, refetch: refetchTrain } = useData<TrainStatusResponse>(trainUrl, {
    enabled: Boolean(trainUrl),
    retry: false,
  });

  const {
    data: approvalsData,
    refetch: refetchApprovals,
  } = useData<PendingApprovalsApiResponse>(workflowApprovalsUrl, {
    enabled: Boolean(workflowApprovalsUrl),
    retry: false,
  });

  const resolveApprovalUrl =
    projectId && workflowRunId
      ? `/v1/projects/${encodeURIComponent(projectId)}/workflow/runs/${encodeURIComponent(workflowRunId)}/approvals/resolve`
      : '';

  const { mutateAsync: resolveApprovalRequest } = useMutateData<ResolveApprovalBody, { resolved: boolean }>(
    resolveApprovalUrl,
    'POST',
  );

  const firstPendingWorkflowApproval = approvalsData?.pending?.[0]
    ? {
        ...approvalsData.pending[0],
        runId: approvalsData.runId || workflowRunId,
      }
    : null;

  const pendingBanner = React.useMemo(
    () =>
      extractPendingApprovalBanner({
        workflowApproval: firstPendingWorkflowApproval,
        activeTrain: activeTrainData ?? null,
        status: statusData,
        timeline: timelineData,
      }),
    [firstPendingWorkflowApproval, activeTrainData, statusData, timelineData],
  );

  React.useEffect(() => {
    onBannerActive?.(Boolean(pendingBanner));
  }, [pendingBanner, onBannerActive]);

  const approveAction = useAsyncAction(
    async () => {
      if (!pendingBanner || pendingBanner.source !== 'workflow' || !pendingBanner.jobId || !pendingBanner.stepId) {
        return null;
      }
      return resolveApprovalRequest({
        jobId: pendingBanner.jobId,
        stepId: pendingBanner.stepId,
        action: 'approve',
      });
    },
    {
      errorMode: 'inline',
      successMessage: () => t('approval.success.approved', undefined, 'Release approved'),
      onSuccess: () => {
        void Promise.all([refetchApprovals(), refetchVersions(), refetchHistory(), refetchTrain()]);
      },
    },
  );

  const rejectAction = useAsyncAction(
    async () => {
      if (!pendingBanner || pendingBanner.source !== 'workflow' || !pendingBanner.jobId || !pendingBanner.stepId) {
        return null;
      }
      return resolveApprovalRequest({
        jobId: pendingBanner.jobId,
        stepId: pendingBanner.stepId,
        action: 'reject',
        ...(rejectComment.trim() ? { comment: rejectComment.trim() } : {}),
      });
    },
    {
      errorMode: 'inline',
      successMessage: () => t('approval.success.rejected', undefined, 'Release rejected'),
      onSuccess: () => {
        setRejectModalOpen(false);
        setRejectComment('');
        void refetchApprovals();
      },
    },
  );

  const slots = React.useMemo(
    () =>
      deriveChannelSlots({
        versions: versionsData?.versions,
        channels: versionsData?.channels,
        history: historyData?.releases,
        status: statusData,
        gitRc: statusData?.gitRc,
        timeline: timelineData,
        activeTrain: activeTrainData ?? null,
      }),
    [versionsData, historyData, statusData, timelineData, activeTrainData],
  );

  const mergedTimeline = React.useMemo(
    () => mergeTimelineEntries(historyData?.releases ?? [], versionsData?.versions ?? []),
    [historyData?.releases, versionsData?.versions],
  );

  const filteredTimeline = React.useMemo(
    () => filterTimelineEntries(mergedTimeline, channelFilter),
    [mergedTimeline, channelFilter],
  );

  const visibleTimeline = showAllReleases
    ? filteredTimeline
    : filteredTimeline.slice(0, DEFAULT_VISIBLE_RELEASES);

  const hasOtherChannelEntries = mergedTimeline.some(
    (e) => e.channel !== 'stable' && e.channel !== 'canary',
  );

  if (scopesLoading || (selectedScope && (statusLoading || timelineLoading || historyLoading) && !historyData && !statusData)) {
    return <UISkeleton active lines={7} />;
  }

  if (!selectedScope) {
    return (
      <div className="kb-rel-surface kb-rel-empty-wrap">
        <UIEmptyState
          description={t('overview.selectScope', undefined, 'Select a scope to view release status')}
        />
      </div>
    );
  }

  if (statusError && historyError) {
    return (
      <UIErrorState
        layout="panel"
        title={t('overview.error.title', undefined, 'Could not load release data')}
        description={formatErrorMessage(historyError ?? statusError)}
        showRetry
        retryText={t('common.retry', undefined, 'Retry')}
        onRetry={() => {
          void Promise.all([refetchStatus(), refetchTimeline(), refetchHistory(), refetchVersions()]);
        }}
      />
    );
  }

  const renderChannelLabel = (key: ChannelSlot['key']) => {
    if (key === 'production') {
      return t('channels.production.label', undefined, 'Production');
    }
    if (key === 'canary') {
      return t('channels.canary.label', undefined, 'Canary');
    }
    return t('channels.preparing.label', undefined, 'Preparing');
  };

  const renderChannelStatus = (statusKey: ChannelSlot['statusKey']) => {
    const fallbacks: Record<ChannelSlot['statusKey'], string> = {
      live: 'Live',
      smokePassed: 'Healthy',
      smokeFailed: 'Smoke failed',
      pending: 'Pending',
      failed: 'Failed',
      unknown: 'Unverified',
      draft: 'Draft',
      rcObserved: 'Tag observed',
      unreleased: 'Unreleased',
      notPublished: 'Not published',
      idle: 'Idle',
    };
    return t(`channels.status.${statusKey}`, undefined, fallbacks[statusKey]);
  };

  const renderChannelMeta = (slot: ChannelSlot) => {
    if (slot.metaKey === 'artifacts' && slot.meta) {
      return <span>{slot.meta}</span>;
    }
    if (slot.metaKey === 'packagesReady') {
      return (
        <span>
          {t(
            'channels.meta.packagesReady',
            { count: slot.metaCount ?? 0 },
            '{count, plural, =0 {0 packages} one {# package ready} other {# packages ready}}',
          )}
        </span>
      );
    }
    if (slot.metaKey === 'unreleasedChanges') {
      return (
        <span>
          {t(
            'channels.meta.unreleasedChanges',
            { count: slot.metaCount ?? 0 },
            '{count, plural, =0 {No unreleased changes} one {# unreleased change} other {# unreleased changes}}',
          )}
        </span>
      );
    }
    if (slot.metaKey === 'gitOnly') {
      return <span>{t('channels.meta.gitOnly', undefined, 'Git tag only · CI unverified')}</span>;
    }
    if (slot.metaKey === 'awaitingApproval') {
      return <span>{t('channels.meta.awaitingApproval', undefined, 'Awaiting approval')}</span>;
    }
    if (slot.metaKey === 'noReleases') {
      return <span>{t('channels.meta.noReleases', undefined, 'No releases yet')}</span>;
    }
    if (slot.metaKey === 'idleHint') {
      return <span>{t('channels.meta.idleHint', undefined, 'No active release in progress')}</span>;
    }
    if (slot.metaCount !== undefined && slot.metaCount > 0) {
      return (
        <span>
          {t(
            'timeline.packagesCount',
            { count: slot.metaCount },
            '{count, plural, =0 {0 packages} one {# package} other {# packages}}',
          )}
        </span>
      );
    }
    if (slot.meta) {
      return <span>{slot.meta === 'stable' ? 'Stable' : slot.meta === 'canary' ? 'Canary' : slot.meta}</span>;
    }
    return null;
  };

  const scopeTechItems = (() => {
    const items: Array<{
      key: string;
      label: string;
      value: React.ReactNode;
      mono?: boolean;
      copyText?: string;
    }> = [];

    if (scope?.path) {
      items.push({
        key: 'path',
        label: t('overview.tech.scopePath', undefined, 'Scope path'),
        value: scope.path,
        mono: true,
      });
    }
    if (timelineData?.lastTag) {
      items.push({
        key: 'lastTag',
        label: t('overview.tech.lastTag', undefined, 'Last Git tag'),
        value: timelineData.lastTag,
        mono: true,
      });
    }
    if (statusData?.gitRc) {
      items.push({
        key: 'rcTag',
        label: t('overview.tech.rcTag', undefined, 'Observed RC tag'),
        value: statusData.gitRc.tag,
        mono: true,
      });
      if (statusData.gitRc.commit) {
        items.push({
          key: 'rcCommit',
          label: t('overview.tech.commit', undefined, 'Commit SHA'),
          value: formatShortSha(statusData.gitRc.commit, 7),
          mono: true,
          copyText: statusData.gitRc.commit,
        });
      }
      items.push({
        key: 'rcValidation',
        label: t('overview.tech.validation', undefined, 'Hosted validation'),
        value: t(
          `overview.validationStatus.${statusData.gitRc.validation}`,
          undefined,
          statusData.gitRc.validation,
        ),
      });
      items.push({
        key: 'rcStableDecision',
        label: t('overview.tech.stableDecision', undefined, 'Stable decision'),
        value: t(
          `overview.stableDecisionStatus.${statusData.gitRc.stableDecision}`,
          undefined,
          statusData.gitRc.stableDecision,
        ),
      });
    }
    if (versionsData?.source) {
      items.push({
        key: 'source',
        label: t('overview.tech.syncSource', undefined, 'Versions source'),
        value: versionsData.source,
        mono: true,
      });
    }
    return items;
  })();

  const compatLabel =
    pendingBanner?.compatibility === 'breaking-migration'
      ? t('approval.compat.breaking', undefined, 'Breaking changes')
      : pendingBanner?.compatibility === 'compatible'
        ? t('approval.compat.compatible', undefined, 'Compatible update')
        : t('approval.compat.unknown', undefined, 'Compatibility not checked');

  const compatVariant =
    pendingBanner?.compatibility === 'breaking-migration'
      ? 'warning'
      : pendingBanner?.compatibility === 'compatible'
        ? 'success'
        : 'default';

  const channelFilterOptions = [
    { label: t('timeline.filter.all', undefined, 'All'), value: 'all' },
    { label: t('timeline.filter.stable', undefined, 'Stable'), value: 'stable' },
    { label: t('timeline.filter.canary', undefined, 'Canary'), value: 'canary' },
    ...(hasOtherChannelEntries
      ? [{ label: t('timeline.filter.other', undefined, 'Other'), value: 'other' }]
      : []),
  ];

  return (
    <div className="kb-rel-stack">
      {/* Tier 2: Pending Approval Banner (shown ONLY when real pending data exists) */}
      {pendingBanner && (
        <section
          className={`kb-rel-approval${pendingBanner.compatibility === 'breaking-migration' ? ' kb-rel-approval--breaking' : ''}${isMobile ? ' kb-rel-approval--compact' : ''}`}
          aria-label={t('approval.eyebrow', undefined, 'Awaiting approval')}
        >
          <div className="kb-rel-approval-main">
            <div className="kb-rel-approval-meta">
              <UIStatusMark
                tone={pendingBanner.compatibility === 'breaking-migration' ? 'warning' : 'info'}
                label={t('approval.eyebrow', undefined, 'Awaiting approval')}
              />
              {pendingBanner.channel && (
                <UITag variant={channelSemanticVariant(pendingBanner.channel)}>
                  {pendingBanner.channel === 'stable'
                    ? 'Stable'
                    : pendingBanner.channel === 'canary'
                      ? 'Canary'
                      : pendingBanner.channel}
                </UITag>
              )}
              <UITag variant={compatVariant}>{compatLabel}</UITag>
              {pendingBanner.waitingSince && (
                <UITimestamp value={pendingBanner.waitingSince} mode="relative" />
              )}
            </div>

            <div className="kb-rel-approval-title">
              {pendingBanner.version
                ? t(
                    'approval.titleWithVersion',
                    { version: formatVersionDisplay(pendingBanner.version) },
                    `Ready to ship ${formatVersionDisplay(pendingBanner.version)}`,
                  )
                : pendingBanner.source === 'plan'
                  ? t('approval.titlePlan', undefined, 'Release plan ready to continue')
                  : t('approval.titleGeneric', undefined, 'Release waiting for your decision')}
            </div>

            <div className="kb-rel-approval-desc">
              {pendingBanner.source === 'workflow'
                ? t(
                    'approval.descWorkflow',
                    undefined,
                    'Confirming will continue the release workflow. Rejecting stops the run before publishing.',
                  )
                : pendingBanner.source === 'train'
                  ? t(
                      'approval.descTrain',
                      undefined,
                      'Review the sealed plan and confirm to start the release train.',
                    )
                  : t(
                      'approval.descPlan',
                      { count: pendingBanner.packagesCount ?? 0 },
                      '{count, plural, =0 {No packages in the current plan yet.} one {# package is ready for review and publishing.} other {# packages are ready for review and publishing.}}',
                    )}
            </div>

            {approveAction.error && (
              <UIAlert variant="error" showIcon message={formatErrorMessage(approveAction.error)} />
            )}
          </div>

          <div className="kb-rel-approval-actions">
            {pendingBanner.source === 'workflow' ? (
              <>
                <UIButton
                  onClick={() => setRejectModalOpen(true)}
                  disabled={approveAction.isPending || rejectAction.isPending}
                >
                  {t('approval.action.reject', undefined, 'Reject')}
                </UIButton>
                <UIButton
                  variant="primary"
                  loading={approveAction.isPending}
                  onClick={() => void approveAction.run()}
                >
                  {t('approval.action.approveShip', undefined, 'Approve & ship')}
                </UIButton>
              </>
            ) : pendingBanner.source === 'train' && pendingBanner.trainId ? (
              <UIButton
                variant="primary"
                onClick={() => onOpenTrainApproval(pendingBanner.trainId!)}
              >
                {t('approval.action.reviewApprove', undefined, 'Review & approve')}
              </UIButton>
            ) : (
              <UIButton variant="primary" onClick={onPrepareRelease}>
                {t('approval.action.continue', undefined, 'Continue release')}
              </UIButton>
            )}
          </div>
        </section>
      )}

      {/* Tier 2: Calm 3-Channel Status Strip — single L1 hairline container */}
      <section
        className={`kb-rel-channels${isMobile ? ' kb-rel-channels--stacked' : ''}`}
        aria-label={t('overview.channels', undefined, 'Channels')}
      >
        {slots.map((slot) => (
          <div key={slot.key} className="kb-rel-channel-cell">
            <div className="kb-rel-channel-top">
              <span className="kb-rel-channel-label">{renderChannelLabel(slot.key)}</span>
              <UIStatusMark
                tone={slot.tone}
                label={renderChannelStatus(slot.statusKey)}
                muted={slot.tone === 'default'}
              />
            </div>

            <div
              className={`kb-rel-channel-version${!slot.version ? ' kb-rel-channel-version--empty' : ''}`}
              title={slot.version ?? undefined}
            >
              {slot.version ? formatVersionDisplay(slot.version) : '—'}
            </div>

            <div className="kb-rel-channel-foot">
              {slot.timestamp && <UITimestamp value={slot.timestamp} mode="relative" />}
              {slot.timestamp && Boolean(renderChannelMeta(slot)) && (
                <span className="kb-rel-dot-sep" aria-hidden="true">·</span>
              )}
              {renderChannelMeta(slot)}
            </div>
          </div>
        ))}
      </section>

      {/* Tier 2: 1-line calm reliability health strip (no composite score) */}
      {reliabilitySummary && (
        <div
          className="kb-rel-health-strip"
          role="region"
          aria-label={t('page.tabs.reliability', undefined, 'Reliability')}
        >
          <div className="kb-rel-health-strip-main">
            {reliabilitySummary.kind === 'degraded' ? (
              <>
                <UIStatusMark
                  tone="warning"
                  label={t('reliability.health.degraded', undefined, 'Storage unavailable')}
                />
                <span className="kb-rel-health-strip-sep" aria-hidden="true">·</span>
                <span className="kb-rel-health-strip-muted">
                  {t('reliability.health.degradedHint', undefined, 'Reliability history requires documentDatabase')}
                </span>
              </>
            ) : reliabilitySummary.kind === 'insufficient-data' ? (
              <>
                <UIStatusMark
                  tone="default"
                  muted
                  label={t(
                    'reliability.health.insufficient',
                    { count: reliabilitySummary.sampleSize },
                    `Insufficient data (n=${reliabilitySummary.sampleSize})`,
                  )}
                />
                {reliabilitySummary.stale && (
                  <>
                    <span className="kb-rel-health-strip-sep" aria-hidden="true">·</span>
                    <span className="kb-rel-health-strip-muted">
                      {t('reliability.health.stale', undefined, 'Stale')}
                    </span>
                  </>
                )}
              </>
            ) : (
              <>
                <UIStatusMark
                  tone={reliabilitySummary.stale && reliabilitySummary.healthTone === 'success' ? 'warning' : reliabilitySummary.healthTone}
                  label={t(
                    'reliability.health.firstPass',
                    { value: reliabilitySummary.firstPassText },
                    `First-pass ${reliabilitySummary.firstPassText}`,
                  )}
                />
                <span className="kb-rel-health-strip-sep" aria-hidden="true">·</span>
                <span>
                  {t(
                    'reliability.health.retryRecovery',
                    { value: reliabilitySummary.retryRecoveryText },
                    `Retry recovery ${reliabilitySummary.retryRecoveryText}`,
                  )}
                </span>
                <span className="kb-rel-health-strip-sep" aria-hidden="true">·</span>
                <span>
                  {t(
                    'reliability.health.rollbacks',
                    { count: reliabilitySummary.rollbackCount },
                    `Rollbacks ${reliabilitySummary.rollbackCount}`,
                  )}
                </span>
              </>
            )}
          </div>
          <UIButton variant="text" size="small" onClick={onViewReliability}>
            {t('reliability.health.viewDetails', undefined, 'Reliability')} →
          </UIButton>
        </div>
      )}

      {/* Tier 3: Continuous Release Timeline & Product Changelog Viewer */}
      <section className="kb-rel-surface" aria-label={t('timeline.title', undefined, 'Release history')}>
        <div className="kb-rel-surface-header">
          <div className="kb-rel-surface-title-group">
            <h2 className="kb-rel-surface-title">{t('timeline.title', undefined, 'Release history')}</h2>
            <span className="kb-rel-surface-count">
              {t(
                'timeline.count',
                { count: filteredTimeline.length },
                '{count, plural, =0 {0 releases} one {# release} other {# releases}}',
              )}
            </span>
          </div>

          {mergedTimeline.length > 0 && (
            <UISegmented
              size="small"
              value={channelFilter}
              onChange={(val) => {
                setChannelFilter(val as TimelineChannelFilter);
                setShowAllReleases(false);
              }}
              options={channelFilterOptions}
            />
          )}
        </div>

        {historyError ? (
          <div className="kb-rel-empty-wrap">
            <UIErrorState
              layout="panel"
              title={t('overview.error.title', undefined, 'Could not load release data')}
              description={formatErrorMessage(historyError)}
              showRetry
              retryText={t('common.retry', undefined, 'Retry')}
              onRetry={() => void refetchHistory()}
            />
          </div>
        ) : filteredTimeline.length === 0 ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState
              title={
                channelFilter !== 'all'
                  ? t('timeline.emptyFiltered', undefined, 'No releases in this channel')
                  : t('timeline.empty', undefined, 'No releases yet')
              }
              description={
                channelFilter !== 'all'
                  ? undefined
                  : t('timeline.emptyScope', { scope: selectedScope }, `No releases for "${selectedScope}" yet`)
              }
              action={
                channelFilter === 'all' ? (
                  <UIButton onClick={onPrepareRelease}>
                    {t('timeline.emptyAction', undefined, 'Prepare release')}
                  </UIButton>
                ) : undefined
              }
            />
          </div>
        ) : (
          <>
            <div className="kb-rel-timeline-list">
              {visibleTimeline.map((entry, idx) => {
                const versionText = formatHistoryRowLabel(
                  entry,
                  t('timeline.unversioned', undefined, 'Release'),
                );
                const showPreview = idx < INLINE_PREVIEW_COUNT;

                return (
                  <div key={`${entry.scope}:${entry.id}`} className="kb-rel-row-wrap">
                    <button
                      type="button"
                      className={`kb-rel-row${isMobile ? ' kb-rel-row--compact' : ''}`}
                      onClick={() => setSelectedEntry(entry)}
                    >
                      <div className="kb-rel-row-primary">
                        <UIStatusMark
                          tone={entry.success ? 'success' : 'error'}
                          ariaLabel={
                            entry.success
                              ? t('status.success', undefined, 'Published')
                              : t('status.failed', undefined, 'Failed')
                          }
                        />
                        <span className="kb-rel-row-version">{versionText}</span>
                        {entry.channel && (
                          <UITag variant={channelSemanticVariant(entry.channel)}>
                            {entry.channel === 'stable'
                              ? 'Stable'
                              : entry.channel === 'canary'
                                ? 'Canary'
                                : entry.channel}
                          </UITag>
                        )}
                        {!entry.success && (
                          <UITag variant="error">
                            {t('status.failed', undefined, 'Failed')}
                          </UITag>
                        )}
                        {entry.scope !== selectedScope && (
                          <span className="kb-rel-row-scope">{entry.scope}</span>
                        )}
                      </div>

                      <div className="kb-rel-row-right">
                        <span>
                          {t(
                            'timeline.packagesCount',
                            { count: entry.packages.length },
                            '{count, plural, =0 {0 packages} one {# package} other {# packages}}',
                          )}
                        </span>
                        <UITimestamp value={entry.timestamp} mode="relative" />
                        <UIIcon name="chevron-right" />
                      </div>
                    </button>

                    {showPreview && <ReleaseInlinePreview entry={entry} compact={isMobile} />}
                  </div>
                );
              })}
            </div>

            {filteredTimeline.length > DEFAULT_VISIBLE_RELEASES && (
              <div className="kb-rel-surface-footer">
                <UIButton
                  variant="text"
                  size="small"
                  onClick={() => setShowAllReleases((prev) => !prev)}
                >
                  {showAllReleases
                    ? t('common.showLess', undefined, 'Show less')
                    : t(
                        'common.showAll',
                        { count: filteredTimeline.length },
                        `Show all (${filteredTimeline.length})`,
                      )}
                </UIButton>
              </div>
            )}
          </>
        )}
      </section>

      {/* Tier 4: Progressive Disclosure — Technical details collapsed by default */}
      {scopeTechItems.length > 0 && (
        <div className="kb-rel-disclosure">
          <UIAccordion
            ghost
            size="small"
            items={[
              {
                key: 'overview-tech',
                label: t('overview.tech.title', undefined, 'Technical details'),
                children: (
                  <div className="kb-rel-drawer-body">
                    <UIKeyValueList columns={isMobile ? 1 : 2} items={scopeTechItems} />
                    {statusData?.gitRc?.commit && (
                      <div className="kb-rel-sha-row">
                        <span className="kb-rel-mono" title={statusData.gitRc.commit}>
                          {statusData.gitRc.tag} · {formatShortSha(statusData.gitRc.commit, 7)}
                        </span>
                        <UICopyButton value={statusData.gitRc.commit} size="small" />
                      </div>
                    )}
                    <UICodeBlock
                      title={t('overview.tech.cliHint', undefined, 'Inspect locally via CLI')}
                      language="bash"
                      code={`kb release status --scope ${selectedScope}`}
                    />
                  </div>
                ),
              },
            ]}
          />
        </div>
      )}

      {/* Release Reading Drawer */}
      <ReleaseDetailDrawer
        entry={selectedEntry}
        open={Boolean(selectedEntry)}
        onClose={() => setSelectedEntry(null)}
        onPromoteVersion={(version) => {
          setSelectedEntry(null);
          onOpenPromote(version);
        }}
      />

      {/* Reject Workflow Approval Modal */}
      <UIConfirmModal
        open={rejectModalOpen}
        danger
        title={t('approval.modal.rejectTitle', undefined, 'Reject this release?')}
        confirmLabel={t('approval.modal.rejectConfirm', undefined, 'Reject')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        loading={rejectAction.isPending}
        onCancel={() => setRejectModalOpen(false)}
        onConfirm={() => void rejectAction.run()}
        description={
          <div className="kb-rel-drawer-body">
            <p className="kb-rel-approval-desc" style={{ margin: 0 }}>
              {t(
                'approval.modal.rejectDesc',
                undefined,
                'The workflow will stop before publishing. Add a short note for the audit trail if needed.',
              )}
            </p>
            {rejectAction.error && (
              <UIAlert variant="error" showIcon message={formatErrorMessage(rejectAction.error)} />
            )}
            <UIField
              label={t('approval.modal.rejectLabel', undefined, 'Reason (optional)')}
              htmlFor="release-reject-reason"
            >
              <UIInput
                id="release-reject-reason"
                value={rejectComment}
                onChange={setRejectComment}
                placeholder={t('approval.modal.rejectPlaceholder', undefined, 'e.g. Waiting for smoke fix')}
              />
            </UIField>
          </div>
        }
      />
    </div>
  );
}
