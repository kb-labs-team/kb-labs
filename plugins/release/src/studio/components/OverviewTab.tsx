/**
 * Overview tab — operational snapshot for the selected scope: current
 * version, unreleased changes, last release health, and per-channel status.
 * The default landing view; the release wizard and history are one click
 * away via the quick actions below.
 */

import * as React from 'react';
import {
  UIRow,
  UICol,
  UICard,
  UICopyButton,
  UIMetricCard,
  UIBadge,
  UITag,
  UIAlert,
  UIButton,
  UISpace,
  UIEmptyState,
  UISkeleton,
  UITypographyText,
  useData,
  useFormatters,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  StatusResponse,
  GitTimelineResponse,
  HistoryResponse,
  ReleaseScopeInfo,
  ReleaseHistoryItem,
} from '../../contracts/index.js';

const UNSPECIFIED_CHANNEL = 'unspecified';

interface OverviewTabProps {
  scope: ReleaseScopeInfo | undefined;
  selectedScope: string;
  scopesLoading?: boolean;
  onStartRelease: () => void;
  onViewHistory: () => void;
}

/** Latest history entry per channel, grouping releases that predate the
 * channel field under a neutral "unspecified" bucket instead of guessing. */
function groupLatestByChannel(releases: ReleaseHistoryItem[]): Array<[string, ReleaseHistoryItem]> {
  const latest = new Map<string, ReleaseHistoryItem>();
  for (const release of releases) {
    const key = release.channel ?? UNSPECIFIED_CHANNEL;
    const existing = latest.get(key);
    if (!existing || new Date(release.timestamp) > new Date(existing.timestamp)) {
      latest.set(key, release);
    }
  }
  return Array.from(latest.entries());
}

export function OverviewTab({ scope, selectedScope, scopesLoading, onStartRelease, onViewHistory }: OverviewTabProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const { formatRelativeTime } = useFormatters();
  const formatRelativeDate = (dateStr?: string): string =>
    dateStr ? formatRelativeTime(dateStr) : t('overview.never', undefined, 'Never');

  const statusUrl = selectedScope ? `/v1/plugins/release/status?scope=${encodeURIComponent(selectedScope)}` : '';
  const timelineUrl = selectedScope ? `/v1/plugins/release/git-timeline?scope=${encodeURIComponent(selectedScope)}` : '';
  const historyUrl = selectedScope ? `/v1/plugins/release/history?scope=${encodeURIComponent(selectedScope)}` : '';

  const { data: statusData, isLoading: statusLoading } = useData<StatusResponse>(statusUrl);
  const { data: timelineData, isLoading: timelineLoading } = useData<GitTimelineResponse>(timelineUrl);
  const { data: historyData, isLoading: historyLoading } = useData<HistoryResponse>(historyUrl);

  if (scopesLoading && !selectedScope) {
    return <UISkeleton active lines={5} />;
  }

  if (!selectedScope) {
    return (
      <UIEmptyState
        description={t('overview.selectScope', undefined, 'Select a scope to see its release status')}
        image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }

  if (statusLoading || timelineLoading || historyLoading) {
    return <UISkeleton active lines={6} />;
  }

  const releases = historyData?.releases ?? [];
  const lastRelease = releases[0]; // history-handler already sorts newest first
  const hasInProgress = !!statusData?.hasPlan && statusData.planStatus === 'ready';
  const channelEntries = groupLatestByChannel(releases);
  const suggestedBump = timelineData?.suggestedBump && timelineData.suggestedBump !== 'none'
    ? timelineData.suggestedBump
    : undefined;

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 12, marginBottom: 16 }}>
        <UITypographyText type="secondary" style={{ fontSize: 13 }}>
          {scope?.name ?? selectedScope}
          {scope?.currentVersion ? ` · v${scope.currentVersion}` : ''}
        </UITypographyText>
        <UISpace wrap>
          <UIButton onClick={onViewHistory}>{t('overview.viewHistory', undefined, 'View History')}</UIButton>
          <UIButton variant="primary" onClick={onStartRelease}>{t('overview.startNewRelease', undefined, 'Start New Release')}</UIButton>
        </UISpace>
      </div>

      {selectedScope === 'root' && statusData?.gitRc && (
        <UICard size="small" style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--text-primary)' }}>{t('overview.platformRc', undefined, 'Platform RC')}</span>
            <UITag>{t('overview.gitOnly', undefined, 'Git only')}</UITag>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
              gap: '10px 16px',
              marginTop: 12,
              fontSize: 12.5,
            }}
          >
            <div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 11.5, marginBottom: 2 }}>{t('overview.tag', undefined, 'Tag')}</div>
              <code style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 12, color: 'var(--text-primary)' }}>
                {statusData.gitRc.tag}
              </code>
            </div>
            <div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 11.5, marginBottom: 2 }}>{t('overview.commit', undefined, 'Commit')}</div>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <code style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 12, color: 'var(--text-primary)' }}>
                  {statusData.gitRc.commit ? statusData.gitRc.commit.slice(0, 7) : t('overview.commitUnknown', undefined, 'unknown')}
                </code>
                {statusData.gitRc.commit && (
                  <UICopyButton value={statusData.gitRc.commit} size="small" />
                )}
              </span>
            </div>
            <div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 11.5, marginBottom: 2 }}>{t('overview.validation', undefined, 'Validation')}</div>
              <span style={{ color: 'var(--text-primary)' }}>{t(`overview.validationStatus.${statusData.gitRc.validation}`, undefined, statusData.gitRc.validation)}</span>
            </div>
            <div>
              <div style={{ color: 'var(--text-secondary)', fontSize: 11.5, marginBottom: 2 }}>{t('overview.stableDecision', undefined, 'Stable decision')}</div>
              <span style={{ color: 'var(--text-primary)' }}>{t(`overview.stableDecisionStatus.${statusData.gitRc.stableDecision}`, undefined, statusData.gitRc.stableDecision)}</span>
            </div>
          </div>
        </UICard>
      )}
      {hasInProgress && (
        <UIAlert
          variant="info"
          message={t('overview.inProgress.title', undefined, 'Release in progress for this scope')}
          description={t('overview.inProgress.description', undefined, 'A plan has already been generated but not yet published.')}
          action={<UIButton size="small" onClick={onStartRelease}>{t('overview.inProgress.continue', undefined, 'Continue')}</UIButton>}
          showIcon
          style={{ marginBottom: 16 }}
        />
      )}

      <UIRow gutter={[12, 12]} style={{ marginBottom: 16 }}>
        <UICol xs={12} md={6}>
          <UIMetricCard label={t('overview.metric.currentVersion', undefined, 'Current Version')} value={scope?.currentVersion ?? '—'} />
        </UICol>
        <UICol xs={12} md={6}>
          <UIMetricCard
            label={t('overview.metric.unreleasedChanges', undefined, 'Unreleased Changes')}
            value={timelineData?.unreleased ?? 0}
            status={timelineData?.hasUnreleasedChanges ? 'warning' : 'success'}
          />
        </UICol>
        <UICol xs={12} md={6}>
          <UIMetricCard
            label={t('overview.metric.lastRelease', undefined, 'Last Release')}
            value={formatRelativeDate(lastRelease?.timestamp)}
            status={lastRelease ? (lastRelease.success ? 'success' : 'error') : 'default'}
          />
        </UICol>
        <UICol xs={12} md={6}>
          <UIMetricCard label={t('overview.metric.suggestedBump', undefined, 'Suggested Bump')} value={suggestedBump ?? '—'} status="info" />
        </UICol>
      </UIRow>

      <UITypographyText type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>
        {t('overview.channels', undefined, 'Channels')}
      </UITypographyText>
      {channelEntries.length === 0 ? (
        <UIEmptyState
          description={t('overview.noReleases', undefined, 'No releases yet for this scope')}
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
        />
      ) : (
        <UIRow gutter={[12, 12]}>
          {channelEntries.map(([channel, release]) => (
            <UICol xs={24} sm={12} md={8} key={channel}>
              <UICard size="small" status={release.success ? 'success' : 'error'}>
                <UITag>{channel}</UITag>
                <div style={{ marginTop: 8 }}>
                  <UITypographyText strong>{release.version ?? '—'}</UITypographyText>
                </div>
                <div style={{ marginTop: 4 }}>
                  <UIBadge variant={release.success ? 'success' : 'error'}>
                    {release.success ? t('status.success', undefined, 'Success') : t('status.failed', undefined, 'Failed')}
                  </UIBadge>
                  <UITypographyText type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
                    {formatRelativeDate(release.timestamp)}
                  </UITypographyText>
                </div>
              </UICard>
            </UICol>
          ))}
        </UIRow>
      )}
    </div>
  );
}
