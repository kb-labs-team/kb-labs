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
  UIModal,
  UISegmented,
  UISpace,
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
  PublishedVersionRecord,
  ReliabilityAnalyticsResponse,
  ReleaseCiRunRecord,
  ReleaseRunsListResponse,
  ReleaseScopeInfo,
  StatusResponse,
  TrainStatusResponse,
  VersionPromoteRequest,
  VersionPromoteResponse,
  VersionSmokeRequest,
  VersionSmokeResponse,
  VersionsListResponse,
} from '../../contracts/index.js';
import type { ReleaseSettingsResponse } from '../../contracts/schema/settings.schema.js';
import { readPersistedTrainId } from './train/train-logic';
import { ReleaseDetailDrawer } from './ReleaseDetailDrawer';
import { resolveOverviewHealthSummary } from './reliability-logic';
import {
  canPromoteVersion,
  computeBrowserPromoteDigest,
} from './versions-logic';
import {
  channelSemanticVariant,
  deriveChannelSlots,
  extractPendingApprovalBanner,
  filterTimelineEntries,
  formatHistoryRowLabel,
  formatVersionDisplay,
  mergeTimelineEntries,
  parseChangelogGroups,
  smokeSemanticVariant,
  type ChannelSlot,
  type PendingWorkflowApproval,
  type TimelineChannelFilter,
  type TimelineEntry,
} from './release-ui-logic';

const DEFAULT_VISIBLE_RELEASES = 8;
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
  syncVersion?: number;
  onPrepareRelease: () => void;
  onOpenTrainApproval: (trainId: string) => void;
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
  const hasLocalHistory = Boolean(entry.scope && entry.id && !entry.id.startsWith('version-'));
  const url = hasLocalHistory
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
  syncVersion = 0,
  onPrepareRelease,
  onOpenTrainApproval,
  onViewReliability,
  onBannerActive,
}: OverviewTabProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const [searchParams, setSearchParams] = useSearchParams();
  const projectId = useProjectScope();
  const isMobile = useMediaQuery(MEDIA_QUERIES.mobile, false);

  const [channelFilter, setChannelFilter] = React.useState<TimelineChannelFilter>('all');
  const [showAllReleases, setShowAllReleases] = React.useState(false);
  const [selectedEntry, setSelectedEntry] = React.useState<TimelineEntry | null>(null);
  const [rejectModalOpen, setRejectModalOpen] = React.useState(false);
  const [rejectComment, setRejectComment] = React.useState('');

  // In-place Promote & Smoke controls for unified Releases feed
  const [promoteTarget, setPromoteTarget] = React.useState<PublishedVersionRecord | null>(null);
  const [promoteChannel, setPromoteChannel] = React.useState<'canary' | 'stable'>('stable');
  const [candidateRunId, setCandidateRunId] = React.useState('');
  const [candidateId, setCandidateId] = React.useState('');
  const [commitSha, setCommitSha] = React.useState('');
  const [expectedDigest, setExpectedDigest] = React.useState('');
  const [approvedBy, setApprovedBy] = React.useState('');
  const [smokingVersion, setSmokingVersion] = React.useState<string | null>(null);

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

  const { data: runsData, refetch: refetchRuns } = useData<ReleaseRunsListResponse>(
    '/v1/plugins/release/runs?limit=20',
    { enabled: Boolean(promoteTarget), retry: false, staleTime: 60_000 },
  );

  const { data: settingsData } = useData<ReleaseSettingsResponse>(
    '/v1/plugins/release/settings',
    { enabled: Boolean(promoteTarget), retry: false, staleTime: 60_000 },
  );

  const { data: reliabilityData, refetch: refetchReliability } = useData<ReliabilityAnalyticsResponse>(
    '/v1/plugins/release/reliability?window=30d&limit=1',
    { retry: false, staleTime: 60_000 },
  );

  React.useEffect(() => {
    if (syncVersion > 0) {
      void Promise.all([
        refetchVersions(),
        refetchReliability(),
        ...(promoteTarget ? [refetchRuns()] : []),
        ...(selectedScope ? [refetchStatus(), refetchTimeline(), refetchHistory()] : []),
      ]);
    }
  }, [syncVersion, selectedScope, promoteTarget, refetchVersions, refetchReliability, refetchRuns, refetchStatus, refetchTimeline, refetchHistory]);

  const smokeUrl = smokingVersion
    ? `/v1/plugins/release/versions/${encodeURIComponent(smokingVersion)}/smoke`
    : '/v1/plugins/release/versions/_/smoke';
  const { mutateAsync: triggerSmoke } = useMutateData<VersionSmokeRequest, VersionSmokeResponse>(
    smokeUrl,
    'POST',
  );

  const promoteUrl = promoteTarget
    ? `/v1/plugins/release/versions/${encodeURIComponent(promoteTarget.version)}/promote`
    : '/v1/plugins/release/versions/_/promote';
  const { mutateAsync: promoteVersion } = useMutateData<VersionPromoteRequest, VersionPromoteResponse>(
    promoteUrl,
    'POST',
  );

  const openPromoteModal = React.useCallback((record: PublishedVersionRecord) => {
    setPromoteTarget(record);
    setPromoteChannel(record.channel === 'candidate' ? 'canary' : 'stable');
    const configuredCandidateWf = settingsData?.settings?.candidateWorkflow?.trim().toLowerCase();
    const matchingCandidateRun = (runsData?.runs ?? []).find((r: ReleaseCiRunRecord) => {
      if (r.version !== record.version || r.conclusion !== 'success' || !r.candidateId) {
        return false;
      }
      if (configuredCandidateWf) {
        return r.workflow.toLowerCase().includes(configuredCandidateWf);
      }
      return /candidate|build/i.test(r.workflow);
    });
    setCandidateRunId(matchingCandidateRun?.runId ?? '');
    setCandidateId(matchingCandidateRun?.candidateId ?? '');
    setCommitSha(record.commitSha && record.commitSha.length === 40 ? record.commitSha : '');
    setExpectedDigest('');
    setApprovedBy('');
  }, [runsData?.runs, settingsData?.settings?.candidateWorkflow]);

  React.useEffect(() => {
    const promoteParam = searchParams.get('promote');
    if (!promoteParam || !versionsData?.versions?.length) {
      return;
    }
    const matched = versionsData.versions.find(
      (v) => v.version === promoteParam && canPromoteVersion(v),
    );
    if (matched) {
      openPromoteModal(matched);
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          next.delete('promote');
          return next;
        },
        { replace: true },
      );
    }
  }, [searchParams, versionsData?.versions, openPromoteModal, setSearchParams]);

  const smokeAction = useAsyncAction(
    async (version: string) => {
      setSmokingVersion(version);
      const res = await triggerSmoke({});
      await refetchRuns();
      return res;
    },
    {
      errorMode: 'toast',
      successMessage: (res) =>
        t('versions.smokeSuccess', { version: res.version, runId: res.runId }, `Smoke check #${res.runId} queued for ${res.version}`),
    },
  );

  const promoteAction = useAsyncAction(
    async () => {
      if (!promoteTarget) {
        throw new Error('Select a version to promote.');
      }
      const digest = await computeBrowserPromoteDigest({
        version: promoteTarget.version,
        target: promoteChannel,
        candidateRunId: candidateRunId.trim(),
        candidateId: candidateId.trim(),
        commit: commitSha.trim(),
        expectedDigest: expectedDigest.trim(),
      });
      const res = await promoteVersion({
        target: promoteChannel,
        candidateRunId: candidateRunId.trim(),
        candidateId: candidateId.trim(),
        commit: commitSha.trim(),
        expectedDigest: expectedDigest.trim(),
        flow: 'platform',
        approval: {
          approvedBy: approvedBy.trim(),
          approvedAt: new Date().toISOString(),
          planSha256: digest,
          commit: commitSha.trim(),
          channel: promoteChannel,
          versions: { platform: promoteTarget.version },
          digest,
        },
      });
      setPromoteTarget(null);
      await refetchRuns();
      return res;
    },
    {
      errorMode: 'inline',
      successMessage: (res) =>
        t('versions.promoteSuccess', { version: res.version, runId: res.runId }, `Promotion #${res.runId} queued for ${res.version}`),
    },
  );

  const smokeLabel = (status: PublishedVersionRecord['smokeStatus']) => {
    const fallbacks: Record<PublishedVersionRecord['smokeStatus'], string> = {
      passed: 'Passed',
      failed: 'Failed',
      pending: 'Pending',
      unknown: 'Unverified',
    };
    return t(`versions.smoke.${status}`, undefined, fallbacks[status]);
  };

  const versionChannelLabel = (channel: PublishedVersionRecord['channel']) => {
    const fallbacks: Record<PublishedVersionRecord['channel'], string> = {
      stable: 'Stable',
      canary: 'Canary',
      rc: 'RC',
      candidate: 'Candidate',
    };
    return t(`versions.channel.${channel}`, undefined, fallbacks[channel]);
  };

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

  const hasRcEntries = mergedTimeline.some((e) => e.channel === 'rc');
  const hasCandidateEntries = mergedTimeline.some((e) => e.channel === 'candidate');
  const hasOtherChannelEntries = mergedTimeline.some(
    (e) =>
      e.channel !== 'stable' &&
      e.channel !== 'canary' &&
      e.channel !== 'rc' &&
      e.channel !== 'candidate',
  );

  if (scopesLoading || (selectedScope && (statusLoading || timelineLoading || historyLoading) && !historyData && !statusData)) {
    return (
      <div className="kb-rel-stack" aria-busy="true" aria-label={t('common.loading', undefined, 'Loading')}>
        <section className={`kb-rel-channels${isMobile ? ' kb-rel-channels--stacked' : ''}`}>
          {[0, 1, 2].map((i) => (
            <div key={i} className="kb-rel-channel-cell">
              <div className="kb-rel-channel-top">
                <span className="kb-rel-skel" style={{ width: 68, height: 12 }} />
                <div className="kb-rel-skel-group" style={{ gap: 6 }}>
                  <span className="kb-rel-skel kb-rel-skel--circle" style={{ width: 7, height: 7 }} />
                  <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 52, height: 14 }} />
                </div>
              </div>
              <span className="kb-rel-skel kb-rel-skel--mt" style={{ width: i === 1 ? '62%' : '46%', height: 24 }} />
              <span className="kb-rel-skel kb-rel-skel--mt" style={{ width: i === 2 ? '58%' : '50%', height: 12 }} />
            </div>
          ))}
        </section>

        <div className="kb-rel-health-strip">
          <div className="kb-rel-health-strip-main" style={{ gap: 12 }}>
            <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 112, height: 16 }} />
            <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 132, height: 16 }} />
            <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 84, height: 16 }} />
          </div>
          <span className="kb-rel-skel" style={{ width: 76, height: 14 }} />
        </div>

        <section className="kb-rel-surface">
          <div className="kb-rel-surface-header">
            <div className="kb-rel-surface-title-group">
              <span className="kb-rel-skel" style={{ width: 124, height: 16 }} />
              <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 64, height: 14 }} />
            </div>
            <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 176, height: 26 }} />
          </div>
          {[0, 1, 2, 3, 4].map((row) => (
            <div key={row} className="kb-rel-skel-row">
              <div className="kb-rel-skel-group" style={{ flex: 1 }}>
                <span className="kb-rel-skel kb-rel-skel--circle" style={{ width: 8, height: 8 }} />
                <span className="kb-rel-skel" style={{ width: row % 2 === 0 ? 78 : 138, height: 15 }} />
                <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 56, height: 20 }} />
                {row < 2 && <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 42, height: 20 }} />}
              </div>
              {!isMobile && (
                <div className="kb-rel-skel-group" style={{ gap: 10 }}>
                  <span className="kb-rel-skel" style={{ width: 62, height: 13 }} />
                  <span className="kb-rel-skel kb-rel-skel--pill" style={{ width: 78, height: 24 }} />
                </div>
              )}
            </div>
          ))}
        </section>
      </div>
    );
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
    ...(hasRcEntries
      ? [{ label: t('versions.channel.rc', undefined, 'RC'), value: 'rc' }]
      : []),
    ...(hasCandidateEntries
      ? [{ label: t('versions.channel.candidate', undefined, 'Candidate'), value: 'candidate' }]
      : []),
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
                    <div className={`kb-rel-row-shell${isMobile ? ' kb-rel-row-shell--compact' : ''}`}>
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
                                  : entry.channel === 'rc'
                                    ? 'RC'
                                    : entry.channel === 'candidate'
                                      ? t('versions.channel.candidate', undefined, 'Candidate')
                                      : entry.channel}
                            </UITag>
                          )}
                          {entry.smokeStatus && entry.smokeStatus !== 'unknown' && (
                            <UITag variant={smokeSemanticVariant(entry.smokeStatus)}>
                              {smokeLabel(entry.smokeStatus)}
                            </UITag>
                          )}
                          {!entry.success && !entry.smokeStatus && (
                            <UITag variant="error">
                              {t('status.failed', undefined, 'Failed')}
                            </UITag>
                          )}
                          {entry.artifacts.map((artifact) => (
                            <UITag key={artifact} variant="default">{artifact}</UITag>
                          ))}
                          {entry.scope !== selectedScope && entry.packages.length > 0 && (
                            <span className="kb-rel-row-scope">{entry.scope}</span>
                          )}
                        </div>

                        <div className="kb-rel-row-right">
                          {entry.packages.length > 0 && (
                            <span>
                              {t(
                                'timeline.packagesCount',
                                { count: entry.packages.length },
                                '{count, plural, =0 {0 packages} one {# package} other {# packages}}',
                              )}
                            </span>
                          )}
                          <UITimestamp value={entry.timestamp} mode="relative" />
                          <UIIcon name="chevron-right" />
                        </div>
                      </button>

                      {entry.matchedVersion && (
                        <div className="kb-rel-row-actions">
                          <UIButton
                            size="small"
                            loading={smokeAction.isPending && smokingVersion === entry.matchedVersion.version}
                            onClick={(e) => {
                              e.stopPropagation();
                              void smokeAction.run(entry.matchedVersion!.version);
                            }}
                          >
                            {t('versions.action.smoke', undefined, 'Run smoke')}
                          </UIButton>
                          {canPromoteVersion(entry.matchedVersion) && (
                            <UIButton
                              size="small"
                              onClick={(e) => {
                                e.stopPropagation();
                                openPromoteModal(entry.matchedVersion!);
                              }}
                            >
                              {t('versions.action.promote', undefined, 'Promote')}
                            </UIButton>
                          )}
                        </div>
                      )}
                    </div>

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
          const matched = versionsData?.versions?.find(
            (v) => v.version === version && canPromoteVersion(v),
          );
          setSelectedEntry(null);
          if (matched) {
            openPromoteModal(matched);
          }
        }}
      />

      {/* Promote Version Modal */}
      <UIModal
        open={Boolean(promoteTarget)}
        title={t(
          'versions.promote.modalTitle',
          { version: promoteTarget?.version ?? '', channel: versionChannelLabel(promoteChannel) },
          `Promote ${promoteTarget?.version ?? ''} to ${versionChannelLabel(promoteChannel)}?`,
        )}
        onCancel={() => setPromoteTarget(null)}
        onOk={() => void promoteAction.run()}
        confirmLoading={promoteAction.isPending}
        okText={t(
          'versions.promote.confirmAction',
          { channel: versionChannelLabel(promoteChannel) },
          `Promote to ${versionChannelLabel(promoteChannel)}`,
        )}
        cancelText={t('common.cancel', undefined, 'Cancel')}
      >
        <UISpace direction="vertical" size="small" style={{ width: '100%' }}>
          {promoteAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(promoteAction.error)} />
          )}
          <UIField
            label={t('versions.promote.targetChannel', undefined, 'Target channel')}
            hint={t(
              'versions.promote.targetChannelHint',
              undefined,
              'Canary publishes to the prerelease channel. Stable updates production.',
            )}
          >
            <UISegmented
              value={promoteChannel}
              onChange={(val) => setPromoteChannel(val as 'canary' | 'stable')}
              options={[
                { label: t('versions.channel.canary', undefined, 'Canary'), value: 'canary' },
                { label: t('versions.channel.stable', undefined, 'Stable'), value: 'stable' },
              ]}
            />
          </UIField>
          <UIField label={t('versions.promote.candidateRunId', undefined, 'Candidate build run ID')}>
            <UIInput
              value={candidateRunId}
              onChange={setCandidateRunId}
              placeholder={t('versions.promote.candidateRunIdPlaceholder', undefined, 'e.g. 123456789')}
            />
          </UIField>
          <UIField label={t('versions.promote.candidateId', undefined, 'Candidate ID')}>
            <UIInput
              value={candidateId}
              onChange={setCandidateId}
              placeholder={t('versions.promote.candidateIdPlaceholder', undefined, 'e.g. candidate-1.2.0-abc123')}
            />
          </UIField>
          <UIField label={t('versions.promote.commit', undefined, 'Commit SHA (40 chars)')}>
            <UIInput
              value={commitSha}
              onChange={setCommitSha}
              placeholder={t('versions.promote.commitPlaceholder', undefined, 'Full 40-character commit SHA')}
            />
          </UIField>
          <UIField label={t('versions.promote.digest', undefined, 'Bundle SHA-256 digest')}>
            <UIInput
              value={expectedDigest}
              onChange={setExpectedDigest}
              placeholder={t('versions.promote.digestPlaceholder', undefined, '64-character hex SHA-256')}
            />
          </UIField>
          <UIField label={t('versions.promote.approvedBy', undefined, 'Approved by')}>
            <UIInput
              value={approvedBy}
              onChange={setApprovedBy}
              placeholder={t('versions.promote.approvedByPlaceholder', undefined, 'e.g. alex@company.com')}
            />
          </UIField>
        </UISpace>
      </UIModal>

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
