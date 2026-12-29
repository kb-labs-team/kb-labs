/**
 * Versions & Channels tab — calm hairline view of synced published versions,
 * channel pointers, recent GitHub Actions release runs, smoke checks, and
 * approval-gated promotion.
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  MEDIA_QUERIES,
  UIAlert,
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIField,
  UIInput,
  UIModal,
  UISegmented,
  UISkeletonKeyValue,
  UISkeletonTable,
  UISpace,
  UIStatusMark,
  UITable,
  UITag,
  UITimestamp,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useFormatters,
  useMediaQuery,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  PublishedVersionRecord,
  ReleaseCiRunRecord,
  ReleaseRunsListResponse,
  VersionPromoteRequest,
  VersionPromoteResponse,
  VersionSmokeRequest,
  VersionSmokeResponse,
  VersionsListResponse,
  VersionsSyncRequest,
  VersionsSyncResponse,
} from '../../contracts/index.js';
import type {
  ReleaseSettingsResponse,
} from '../../contracts/schema/settings.schema.js';
import {
  canPromoteVersion,
  computeBrowserPromoteDigest,
  filterVersionsByChannel,
  type VersionChannelFilter,
} from './versions-logic';
import {
  channelSemanticVariant,
  formatArtifactLabels,
  formatVersionDisplay,
  resolveLatestChannelRecord,
  smokeSemanticVariant,
} from './release-ui-logic';

export function VersionsTab() {
  const { t } = usePluginI18n('@kb-labs/release');
  const { formatRelativeTime } = useFormatters();
  const [searchParams, setSearchParams] = useSearchParams();
  const isMobile = useMediaQuery(MEDIA_QUERIES.mobile, false);

  const [channelFilter, setChannelFilter] = React.useState<VersionChannelFilter>('all');
  const [promoteTarget, setPromoteTarget] = React.useState<PublishedVersionRecord | null>(null);
  const [promoteChannel, setPromoteChannel] = React.useState<'canary' | 'stable'>('stable');
  const [candidateRunId, setCandidateRunId] = React.useState('');
  const [candidateId, setCandidateId] = React.useState('');
  const [commitSha, setCommitSha] = React.useState('');
  const [expectedDigest, setExpectedDigest] = React.useState('');
  const [approvedBy, setApprovedBy] = React.useState('');
  const [smokingVersion, setSmokingVersion] = React.useState<string | null>(null);

  const {
    data: versionsData,
    isLoading: versionsLoading,
    error: versionsError,
    refetch: refetchVersions,
  } = useData<VersionsListResponse>('/v1/plugins/release/versions');

  const {
    data: runsData,
    isLoading: runsLoading,
    refetch: refetchRuns,
  } = useData<ReleaseRunsListResponse>('/v1/plugins/release/runs?limit=20');

  const { data: settingsData } = useData<ReleaseSettingsResponse>(
    '/v1/plugins/release/settings',
    { retry: false, staleTime: 60_000 },
  );

  const { mutateAsync: syncVersions } = useMutateData<VersionsSyncRequest, VersionsSyncResponse>(
    '/v1/plugins/release/versions/sync',
    'POST',
  );

  const promoteUrl = promoteTarget
    ? `/v1/plugins/release/versions/${encodeURIComponent(promoteTarget.version)}/promote`
    : '/v1/plugins/release/versions/_/promote';
  const { mutateAsync: promoteVersion } = useMutateData<VersionPromoteRequest, VersionPromoteResponse>(
    promoteUrl,
    'POST',
  );

  const smokeUrl = smokingVersion
    ? `/v1/plugins/release/versions/${encodeURIComponent(smokingVersion)}/smoke`
    : '/v1/plugins/release/versions/_/smoke';
  const { mutateAsync: triggerSmoke } = useMutateData<VersionSmokeRequest, VersionSmokeResponse>(
    smokeUrl,
    'POST',
  );

  const openPromoteModal = React.useCallback((record: PublishedVersionRecord) => {
    setPromoteTarget(record);
    setPromoteChannel(record.channel === 'candidate' ? 'canary' : 'stable');
    const configuredCandidateWf = settingsData?.settings?.candidateWorkflow?.trim().toLowerCase();
    const matchingCandidateRun = (runsData?.runs ?? []).find((r) => {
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

  // Support deep-link from Release Reading Drawer (`?tab=versions&promote=<version>`)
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

  const syncAction = useAsyncAction(
    async () => {
      const res = await syncVersions({});
      await Promise.all([refetchVersions(), refetchRuns()]);
      return res;
    },
    {
      errorMode: 'inline',
      successMessage: (res) =>
        t(
          'versions.syncSuccess',
          { count: res.versionsSynced },
          '{count, plural, =0 {Synced 0 versions} one {Synced # version} other {Synced # versions}}',
        ),
    },
  );

  const smokeAction = useAsyncAction(
    async (version: string) => {
      setSmokingVersion(version);
      const res = await triggerSmoke({});
      await refetchRuns();
      return res;
    },
    {
      errorMode: 'inline',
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

  const channelLabel = (channel: PublishedVersionRecord['channel']) => {
    const fallbacks: Record<PublishedVersionRecord['channel'], string> = {
      stable: 'Stable',
      canary: 'Canary',
      rc: 'RC',
      candidate: 'Candidate',
    };
    return t(`versions.channel.${channel}`, undefined, fallbacks[channel]);
  };

  if (versionsLoading && !versionsData) {
    return <UISkeletonTable columns={['2fr', '120px', '120px', '100px']} rows={6} />;
  }

  const allVersions = versionsData?.versions ?? [];
  const filteredVersions = filterVersionsByChannel(allVersions, channelFilter);
  const stableChannel = versionsData?.channels?.find((c) => c.channel === 'stable');
  const canaryChannel = versionsData?.channels?.find((c) => c.channel === 'canary');
  const stableRecord = resolveLatestChannelRecord(allVersions, versionsData?.channels, 'stable');
  const canaryRecord = resolveLatestChannelRecord(allVersions, versionsData?.channels, 'canary');
  const stableVersion = stableRecord?.version ?? stableChannel?.currentVersion;
  const stableUpdatedAt = stableRecord?.publishedAt ?? stableChannel?.updatedAt;
  const canaryVersion = canaryRecord?.version ?? canaryChannel?.currentVersion;
  const canaryUpdatedAt = canaryRecord?.publishedAt ?? canaryChannel?.updatedAt;
  const runs = runsData?.runs ?? [];

  const versionColumns = [
    {
      title: t('versions.col.version', undefined, 'Version'),
      dataIndex: 'version',
      key: 'version',
      render: (value: string) => <span className="kb-rel-mono">{formatVersionDisplay(value)}</span>,
    },
    {
      title: t('versions.col.channel', undefined, 'Channel'),
      dataIndex: 'channel',
      key: 'channel',
      width: 110,
      render: (channel: PublishedVersionRecord['channel']) => (
        <UITag variant={channelSemanticVariant(channel)}>{channelLabel(channel)}</UITag>
      ),
    },
    {
      title: t('versions.col.artifacts', undefined, 'Artifacts'),
      key: 'artifacts',
      width: 210,
      render: (_: unknown, record: PublishedVersionRecord) => {
        const labels = formatArtifactLabels(record.artifacts);
        return labels.length > 0 ? (
          <UISpace size={4} wrap>
            {labels.map((label) => (
              <UITag key={label} variant="default">{label}</UITag>
            ))}
          </UISpace>
        ) : (
          <span className="kb-rel-surface-count">—</span>
        );
      },
    },
    {
      title: t('versions.col.smoke', undefined, 'Smoke'),
      dataIndex: 'smokeStatus',
      key: 'smokeStatus',
      width: 130,
      render: (status: PublishedVersionRecord['smokeStatus'], record: PublishedVersionRecord) => {
        const badge = (
          <UITag variant={smokeSemanticVariant(status)}>{smokeLabel(status)}</UITag>
        );
        return record.smokeRunUrl ? (
          <a href={record.smokeRunUrl} target="_blank" rel="noreferrer">{badge}</a>
        ) : badge;
      },
    },
    {
      title: t('versions.col.published', undefined, 'Published'),
      dataIndex: 'publishedAt',
      key: 'publishedAt',
      width: 140,
      render: (ts: string) => <UITimestamp value={ts} mode="relative" />,
    },
    {
      title: t('versions.col.links', undefined, 'Links'),
      key: 'links',
      width: 130,
      render: (_: unknown, record: PublishedVersionRecord) => (
        <UISpace size={10}>
          {record.githubReleaseUrl && (
            <a href={record.githubReleaseUrl} target="_blank" rel="noreferrer" className="kb-rel-link">
              {t('versions.link.release', undefined, 'Release')}
            </a>
          )}
          {record.workflowRunUrl && (
            <a href={record.workflowRunUrl} target="_blank" rel="noreferrer" className="kb-rel-link">
              {t('versions.link.ci', undefined, 'CI')}
            </a>
          )}
        </UISpace>
      ),
    },
    {
      title: t('versions.col.actions', undefined, 'Actions'),
      key: 'actions',
      width: 210,
      render: (_: unknown, record: PublishedVersionRecord) => (
        <UISpace size={8} wrap>
          <UIButton
            size="small"
            loading={smokeAction.isPending && smokingVersion === record.version}
            onClick={() => void smokeAction.run(record.version)}
          >
            {t('versions.action.smoke', undefined, 'Run smoke')}
          </UIButton>
          {canPromoteVersion(record) && (
            <UIButton size="small" onClick={() => openPromoteModal(record)}>
              {t('versions.action.promote', undefined, 'Promote')}
            </UIButton>
          )}
        </UISpace>
      ),
    },
  ];

  const runColumns = [
    {
      title: t('versions.runs.col.run', undefined, 'Run'),
      dataIndex: 'runId',
      key: 'runId',
      width: 130,
      render: (runId: string, record: ReleaseCiRunRecord) => (
        <a href={record.runUrl} target="_blank" rel="noreferrer" className="kb-rel-link kb-rel-mono">
          #{runId}
        </a>
      ),
    },
    {
      title: t('versions.runs.col.workflow', undefined, 'Workflow'),
      dataIndex: 'workflow',
      key: 'workflow',
      ellipsis: true,
    },
    {
      title: t('versions.col.version', undefined, 'Version'),
      dataIndex: 'version',
      key: 'version',
      width: 180,
      render: (v?: string) => (v ? <span className="kb-rel-mono">{formatVersionDisplay(v)}</span> : '—'),
    },
    {
      title: t('versions.runs.col.status', undefined, 'Status'),
      key: 'status',
      width: 150,
      render: (_: unknown, record: ReleaseCiRunRecord) => {
        const label = record.conclusion ?? record.status;
        const variant =
          record.conclusion === 'success'
            ? 'success'
            : record.conclusion === 'failure'
              ? 'error'
              : 'info';
        return <UITag variant={variant}>{label}</UITag>;
      },
    },
    {
      title: t('versions.runs.col.updated', undefined, 'Updated'),
      dataIndex: 'updatedAt',
      key: 'updatedAt',
      width: 140,
      render: (ts: string) => <UITimestamp value={ts} mode="relative" />,
    },
  ];

  return (
    <div className="kb-rel-stack">
      <div className="kb-rel-inline-meta">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="kb-rel-approval-desc">
            {t(
              'versions.orientation',
              undefined,
              'Registry & GitHub snapshot across all tracks. See workspace history on Overview and run health on Reliability.',
            )}
          </span>
          <span className="kb-rel-row-scope">
            {versionsData?.syncedAt
              ? t(
                  'versions.syncedMeta',
                  { time: formatRelativeTime(versionsData.syncedAt), source: versionsData.source },
                  `Synced ${formatRelativeTime(versionsData.syncedAt)} · ${versionsData.source}`,
                )
              : t(
                  'versions.neverSynced',
                  undefined,
                  'Not synced yet. Sync to pull npm, GitHub Releases, and Actions data.',
                )}
          </span>
        </div>
        <UIButton loading={syncAction.isPending} onClick={() => void syncAction.run()}>
          {t('versions.sync', undefined, 'Sync')}
        </UIButton>
      </div>

      {versionsError && (
        <UIErrorState
          layout="panel"
          title={t('versions.loadError', undefined, 'Could not load published versions')}
          description={formatErrorMessage(versionsError)}
          showRetry
          retryText={t('common.retry', undefined, 'Retry')}
          onRetry={() => void refetchVersions()}
        />
      )}
      {syncAction.error && (
        <UIAlert variant="error" showIcon message={formatErrorMessage(syncAction.error)} />
      )}
      {smokeAction.error && (
        <UIAlert variant="error" showIcon message={formatErrorMessage(smokeAction.error)} />
      )}

      {/* Channel pointers strip — single L1 hairline container */}
      <section className={`kb-rel-channels${isMobile ? ' kb-rel-channels--stacked' : ''}`} style={isMobile ? undefined : { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
        <div className="kb-rel-channel-cell">
          <div className="kb-rel-channel-top">
            <span className="kb-rel-channel-label">{t('versions.channel.stable', undefined, 'Stable')}</span>
            <UIStatusMark
              tone={stableVersion ? (stableRecord?.smokeStatus === 'failed' ? 'error' : stableRecord?.smokeStatus === 'pending' ? 'warning' : 'success') : 'default'}
              label={stableVersion
                ? stableRecord?.smokeStatus === 'passed'
                  ? t('channels.status.smokePassed', undefined, 'Healthy')
                  : stableRecord?.smokeStatus === 'failed'
                    ? t('channels.status.smokeFailed', undefined, 'Smoke failed')
                    : t('channels.status.live', undefined, 'Live')
                : t('channels.status.notPublished', undefined, 'Not published')}
              muted={!stableVersion}
            />
          </div>
          <div className={`kb-rel-channel-version${!stableVersion ? ' kb-rel-channel-version--empty' : ''}`} title={stableVersion ?? undefined}>
            {stableVersion ? formatVersionDisplay(stableVersion) : '—'}
          </div>
          {stableUpdatedAt && (
            <div className="kb-rel-channel-foot">
              <UITimestamp value={stableUpdatedAt} mode="relative" />
            </div>
          )}
        </div>

        <div className="kb-rel-channel-cell">
          <div className="kb-rel-channel-top">
            <span className="kb-rel-channel-label">{t('versions.channel.canary', undefined, 'Canary')}</span>
            <UIStatusMark
              tone={canaryVersion ? (canaryRecord?.smokeStatus === 'passed' ? 'success' : canaryRecord?.smokeStatus === 'failed' ? 'error' : 'info') : 'default'}
              label={canaryVersion
                ? canaryRecord?.smokeStatus === 'passed'
                  ? t('channels.status.smokePassed', undefined, 'Healthy')
                  : canaryRecord?.smokeStatus === 'failed'
                    ? t('channels.status.smokeFailed', undefined, 'Smoke failed')
                    : canaryRecord?.smokeStatus === 'pending'
                      ? t('channels.status.pending', undefined, 'Pending')
                      : t('channels.status.unknown', undefined, 'Unverified')
                : t('channels.status.notPublished', undefined, 'Not published')}
              muted={!canaryVersion}
            />
          </div>
          <div className={`kb-rel-channel-version${!canaryVersion ? ' kb-rel-channel-version--empty' : ''}`} title={canaryVersion ?? undefined}>
            {canaryVersion ? formatVersionDisplay(canaryVersion) : '—'}
          </div>
          {canaryUpdatedAt && (
            <div className="kb-rel-channel-foot">
              <UITimestamp value={canaryUpdatedAt} mode="relative" />
            </div>
          )}
        </div>
      </section>

      {/* Published Versions Table — single L1 hairline container */}
      <section className="kb-rel-surface">
        <div className="kb-rel-surface-header">
          <div className="kb-rel-surface-title-group">
            <h2 className="kb-rel-surface-title">{t('versions.title', undefined, 'Published versions')}</h2>
            <span className="kb-rel-surface-count">{filteredVersions.length}</span>
          </div>

          <UISegmented
            size="small"
            value={channelFilter}
            onChange={(val) => setChannelFilter(val as VersionChannelFilter)}
            options={[
              { label: t('versions.channel.all', undefined, 'All'), value: 'all' },
              { label: t('versions.channel.stable', undefined, 'Stable'), value: 'stable' },
              { label: t('versions.channel.canary', undefined, 'Canary'), value: 'canary' },
              { label: t('versions.channel.rc', undefined, 'RC'), value: 'rc' },
              { label: t('versions.channel.candidate', undefined, 'Candidate'), value: 'candidate' },
            ]}
          />
        </div>

        {filteredVersions.length === 0 ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState description={t('versions.empty', undefined, 'No versions match this filter')} />
          </div>
        ) : (
          <UITable<PublishedVersionRecord>
            rowKey={(r) => `${r.scope}:${r.version}`}
            columns={versionColumns}
            dataSource={filteredVersions}
            pagination={filteredVersions.length > 15 ? { pageSize: 15 } : false}
            size="small"
            scroll={{ x: 'max-content' }}
            mobileCardRender={(record) => (
              <div className="kb-rel-mobile-card">
                <div className="kb-rel-mobile-card-top">
                  <span className="kb-rel-mono">{formatVersionDisplay(record.version)}</span>
                  <UITag variant={channelSemanticVariant(record.channel)}>{channelLabel(record.channel)}</UITag>
                </div>
                <UISpace size={6} wrap>
                  <UITag variant={smokeSemanticVariant(record.smokeStatus)}>{smokeLabel(record.smokeStatus)}</UITag>
                  <UITimestamp value={record.publishedAt} mode="relative" />
                </UISpace>
                <UISpace size={8} wrap>
                  <UIButton
                    size="small"
                    loading={smokeAction.isPending && smokingVersion === record.version}
                    onClick={() => void smokeAction.run(record.version)}
                  >
                    {t('versions.action.smoke', undefined, 'Run smoke')}
                  </UIButton>
                  {canPromoteVersion(record) && (
                    <UIButton size="small" onClick={() => openPromoteModal(record)}>
                      {t('versions.action.promote', undefined, 'Promote')}
                    </UIButton>
                  )}
                </UISpace>
              </div>
            )}
          />
        )}
      </section>

      {/* Recent GitHub Actions Release Runs */}
      <section className="kb-rel-surface">
        <div className="kb-rel-surface-header">
          <div className="kb-rel-surface-title-group">
            <h2 className="kb-rel-surface-title">{t('versions.runs.title', undefined, 'Recent release runs')}</h2>
            <span className="kb-rel-surface-count">{runs.length}</span>
          </div>
        </div>

        {runsLoading && runs.length === 0 ? (
          <div className="kb-rel-empty-wrap">
            <UISkeletonKeyValue rows={3} bordered={false} />
          </div>
        ) : runs.length === 0 ? (
          <div className="kb-rel-empty-wrap">
            <UIEmptyState description={t('versions.runs.empty', undefined, 'No tracked GitHub Actions runs yet')} />
          </div>
        ) : (
          <UITable<ReleaseCiRunRecord>
            rowKey="runId"
            columns={runColumns}
            dataSource={runs}
            pagination={runs.length > 10 ? { pageSize: 10 } : false}
            size="small"
            scroll={{ x: 'max-content' }}
            mobileCardRender={(record) => (
              <div className="kb-rel-mobile-card">
                <div className="kb-rel-mobile-card-top">
                  <a href={record.runUrl} target="_blank" rel="noreferrer" className="kb-rel-link kb-rel-mono">
                    #{record.runId}
                  </a>
                  <UITag
                    variant={
                      record.conclusion === 'success'
                        ? 'success'
                        : record.conclusion === 'failure'
                          ? 'error'
                          : 'info'
                    }
                  >
                    {record.conclusion ?? record.status}
                  </UITag>
                </div>
                <span className="kb-rel-approval-desc">{record.workflow}</span>
                <UISpace size={8} wrap>
                  {record.version && <span className="kb-rel-mono">{formatVersionDisplay(record.version)}</span>}
                  <UITimestamp value={record.updatedAt} mode="relative" />
                </UISpace>
              </div>
            )}
          />
        )}
      </section>

      <UIModal
        open={Boolean(promoteTarget)}
        title={t(
          'versions.promote.modalTitle',
          { version: promoteTarget?.version ?? '', channel: channelLabel(promoteChannel) },
          `Promote ${promoteTarget?.version ?? ''} to ${channelLabel(promoteChannel)}?`,
        )}
        onCancel={() => setPromoteTarget(null)}
        onOk={() => void promoteAction.run()}
        confirmLoading={promoteAction.isPending}
        okText={t(
          'versions.promote.confirmAction',
          { channel: channelLabel(promoteChannel) },
          `Promote to ${channelLabel(promoteChannel)}`,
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
    </div>
  );
}
