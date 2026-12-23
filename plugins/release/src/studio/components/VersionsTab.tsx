/**
 * Versions & Channels tab — live view of synced published versions, channel pointers,
 * recent GitHub Actions release runs, smoke verification, and approval-gated promotion.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UICol,
  UIEmptyState,
  UIField,
  UIInput,
  UIMetricCard,
  UIModal,
  UIRow,
  UISegmented,
  UISkeleton,
  UISpace,
  UITable,
  UITag,
  UITitle,
  UITypographyText,
  formatErrorMessage,
  useAsyncAction,
  useData,
  useFormatters,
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
import {
  canPromoteVersion,
  channelTagColor,
  computeBrowserPromoteDigest,
  filterVersionsByChannel,
  smokeTagColor,
  type VersionChannelFilter,
} from './versions-logic';

export function VersionsTab() {
  const { t } = usePluginI18n('@kb-labs/release');
  const { formatRelativeTime } = useFormatters();
  const [channelFilter, setChannelFilter] = React.useState<VersionChannelFilter>('all');
  const [promoteTarget, setPromoteTarget] = React.useState<PublishedVersionRecord | null>(null);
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

  const syncAction = useAsyncAction(
    async () => {
      const res = await syncVersions({});
      await Promise.all([refetchVersions(), refetchRuns()]);
      return res;
    },
    {
      errorMode: 'inline',
      successMessage: (res) =>
        t('versions.syncSuccess', { count: res.versionsSynced }, `Synced ${res.versionsSynced} version(s)`),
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
        t('versions.smokeSuccess', { version: res.version, runId: res.runId }, `Smoke run #${res.runId} queued for ${res.version}`),
    },
  );

  const promoteAction = useAsyncAction(
    async () => {
      if (!promoteTarget) {
        throw new Error('Select a version to promote.');
      }
      const digest = await computeBrowserPromoteDigest({
        version: promoteTarget.version,
        target: 'stable',
        candidateRunId: candidateRunId.trim(),
        candidateId: candidateId.trim(),
        commit: commitSha.trim(),
        expectedDigest: expectedDigest.trim(),
      });
      const res = await promoteVersion({
        target: 'stable',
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
          channel: 'stable',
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
        t('versions.promoteSuccess', { version: res.version, runId: res.runId }, `Promotion run #${res.runId} queued for ${res.version}`),
    },
  );

  const openPromoteModal = (record: PublishedVersionRecord) => {
    setPromoteTarget(record);
    setCandidateRunId(record.workflowRunId ?? '');
    setCandidateId(record.githubReleaseTag ? `platform-${record.version}` : '');
    setCommitSha(record.commitSha && record.commitSha.length === 40 ? record.commitSha : '');
    setExpectedDigest('');
    setApprovedBy('');
  };

  if (versionsLoading && !versionsData) {
    return <UISkeleton active lines={6} />;
  }

  const allVersions = versionsData?.versions ?? [];
  const filteredVersions = filterVersionsByChannel(allVersions, channelFilter);
  const stableChannel = versionsData?.channels?.find((c) => c.channel === 'stable');
  const canaryChannel = versionsData?.channels?.find((c) => c.channel === 'canary');
  const runs = runsData?.runs ?? [];

  const versionColumns = [
    {
      title: t('versions.col.version', undefined, 'Version'),
      dataIndex: 'version',
      key: 'version',
      render: (value: string) => <code style={{ fontSize: 12.5 }}>{value}</code>,
    },
    {
      title: t('versions.col.channel', undefined, 'Channel'),
      dataIndex: 'channel',
      key: 'channel',
      width: 110,
      render: (channel: PublishedVersionRecord['channel']) => (
        <UITag color={channelTagColor(channel)}>{channel}</UITag>
      ),
    },
    {
      title: t('versions.col.artifacts', undefined, 'Artifacts'),
      key: 'artifacts',
      width: 220,
      render: (_: unknown, record: PublishedVersionRecord) => (
        <UISpace size={4} wrap>
          {record.artifacts?.npm && <UITag>npm</UITag>}
          {record.artifacts?.binaries && <UITag>binaries</UITag>}
          {record.artifacts?.images && <UITag>GHCR</UITag>}
          {record.artifacts?.native && <UITag>macOS</UITag>}
        </UISpace>
      ),
    },
    {
      title: t('versions.col.smoke', undefined, 'Smoke'),
      dataIndex: 'smokeStatus',
      key: 'smokeStatus',
      width: 110,
      render: (status: PublishedVersionRecord['smokeStatus'], record: PublishedVersionRecord) =>
        record.smokeRunUrl ? (
          <a href={record.smokeRunUrl} target="_blank" rel="noreferrer">
            <UITag color={smokeTagColor(status)}>{status}</UITag>
          </a>
        ) : (
          <UITag color={smokeTagColor(status)}>{status}</UITag>
        ),
    },
    {
      title: t('versions.col.published', undefined, 'Published'),
      dataIndex: 'publishedAt',
      key: 'publishedAt',
      width: 150,
      render: (ts: string) => (
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>
          {ts ? formatRelativeTime(ts) : '-'}
        </UITypographyText>
      ),
    },
    {
      title: t('versions.col.links', undefined, 'Links'),
      key: 'links',
      width: 140,
      render: (_: unknown, record: PublishedVersionRecord) => (
        <UISpace size={8}>
          {record.githubReleaseUrl && (
            <a href={record.githubReleaseUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
              Release
            </a>
          )}
          {record.workflowRunUrl && (
            <a href={record.workflowRunUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>
              CI
            </a>
          )}
        </UISpace>
      ),
    },
    {
      title: t('versions.col.actions', undefined, 'Actions'),
      key: 'actions',
      width: 220,
      render: (_: unknown, record: PublishedVersionRecord) => (
        <UISpace size={8} wrap>
          <UIButton
            size="small"
            loading={smokeAction.isPending && smokingVersion === record.version}
            onClick={() => void smokeAction.run(record.version)}
          >
            {t('versions.action.smoke', undefined, 'Run Smoke')}
          </UIButton>
          {canPromoteVersion(record) && (
            <UIButton size="small" variant="primary" onClick={() => openPromoteModal(record)}>
              {t('versions.action.promote', undefined, 'Promote to Stable')}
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
        <a href={record.runUrl} target="_blank" rel="noreferrer" style={{ fontSize: 12.5 }}>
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
      width: 190,
      render: (v?: string) => (v ? <code style={{ fontSize: 12 }}>{v}</code> : '-'),
    },
    {
      title: t('versions.runs.col.status', undefined, 'Status'),
      key: 'status',
      width: 160,
      render: (_: unknown, record: ReleaseCiRunRecord) => {
        const label = record.conclusion ?? record.status;
        const color =
          record.conclusion === 'success'
            ? 'success'
            : record.conclusion === 'failure'
              ? 'error'
              : 'processing';
        return <UITag color={color}>{label}</UITag>;
      },
    },
    {
      title: t('versions.runs.col.updated', undefined, 'Updated'),
      dataIndex: 'updatedAt',
      key: 'updatedAt',
      width: 150,
      render: (ts: string) => (
        <UITypographyText type="secondary" style={{ fontSize: 12 }}>
          {ts ? formatRelativeTime(ts) : '-'}
        </UITypographyText>
      ),
    },
  ];

  return (
    <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
        <div>
          <UITitle level={4} style={{ margin: 0 }}>
            {t('versions.title', undefined, 'Published Versions & Channels')}
          </UITitle>
          <UITypographyText type="secondary" style={{ fontSize: 12.5 }}>
            {versionsData?.syncedAt
              ? t(
                  'versions.syncedMeta',
                  { time: formatRelativeTime(versionsData.syncedAt), source: versionsData.source },
                  `Last synced ${formatRelativeTime(versionsData.syncedAt)} · ${versionsData.source}`,
                )
              : t('versions.neverSynced', undefined, 'Not synced yet — click Sync now to pull npm, GitHub Releases, and Actions')}
          </UITypographyText>
        </div>
        <UIButton
          variant="primary"
          loading={syncAction.isPending}
          onClick={() => void syncAction.run()}
        >
          {t('versions.sync', undefined, 'Sync now')}
        </UIButton>
      </div>

      {versionsError && (
        <UIAlert
          variant="error"
          showIcon
          message={formatErrorMessage(versionsError)}
        />
      )}
      {syncAction.error && (
        <UIAlert variant="error" showIcon message={formatErrorMessage(syncAction.error)} />
      )}
      {smokeAction.error && (
        <UIAlert variant="error" showIcon message={formatErrorMessage(smokeAction.error)} />
      )}

      <UIRow gutter={[12, 12]}>
        <UICol xs={24} md={12}>
          <UIMetricCard
            label={t('versions.channel.stable', undefined, 'Stable')}
            value={stableChannel?.currentVersion ?? '—'}
            status={stableChannel?.currentVersion ? 'success' : 'default'}
          />
        </UICol>
        <UICol xs={24} md={12}>
          <UIMetricCard
            label={t('versions.channel.canary', undefined, 'Canary')}
            value={canaryChannel?.currentVersion ?? '—'}
            status={canaryChannel?.currentVersion ? 'info' : 'default'}
          />
        </UICol>
      </UIRow>

      <UICard
        size="small"
        extra={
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
        }
      >
        {filteredVersions.length === 0 ? (
          <UIEmptyState
            description={t('versions.empty', undefined, 'No versions found for this filter')}
            image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          <UITable
            rowKey={(r: PublishedVersionRecord) => `${r.scope}:${r.version}`}
            columns={versionColumns}
            dataSource={filteredVersions}
            pagination={{ pageSize: 15 }}
            size="small"
          />
        )}
      </UICard>

      <UICard size="small" title={t('versions.runs.title', undefined, 'Recent GitHub Actions Release Runs')}>
        {runsLoading && runs.length === 0 ? (
          <UISkeleton active lines={3} />
        ) : runs.length === 0 ? (
          <UIEmptyState
            description={t('versions.runs.empty', undefined, 'No tracked release runs yet')}
            image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          <UITable
            rowKey="runId"
            columns={runColumns}
            dataSource={runs}
            pagination={{ pageSize: 10 }}
            size="small"
          />
        )}
      </UICard>

      <UIModal
        open={Boolean(promoteTarget)}
        title={t(
          'versions.promote.modalTitle',
          { version: promoteTarget?.version ?? '' },
          `Promote ${promoteTarget?.version ?? ''} to Stable`,
        )}
        onCancel={() => setPromoteTarget(null)}
        onOk={() => void promoteAction.run()}
        confirmLoading={promoteAction.isPending}
        okText={t('versions.action.promote', undefined, 'Promote to Stable')}
      >
        <UISpace direction="vertical" size="small" style={{ width: '100%' }}>
          {promoteAction.error && (
            <UIAlert variant="error" showIcon message={formatErrorMessage(promoteAction.error)} />
          )}
          <UIField label={t('versions.promote.candidateRunId', undefined, 'Candidate Build Run ID')}>
            <UIInput value={candidateRunId} onChange={setCandidateRunId} placeholder="51224047962" />
          </UIField>
          <UIField label={t('versions.promote.candidateId', undefined, 'Candidate ID')}>
            <UIInput value={candidateId} onChange={setCandidateId} placeholder="platform-2.122.0-stable-..." />
          </UIField>
          <UIField label={t('versions.promote.commit', undefined, 'Full 40-char Commit SHA')}>
            <UIInput value={commitSha} onChange={setCommitSha} placeholder="09a93d9abd..." />
          </UIField>
          <UIField label={t('versions.promote.digest', undefined, 'Bundle SHA-256 Digest')}>
            <UIInput value={expectedDigest} onChange={setExpectedDigest} placeholder="64-char hex sha256" />
          </UIField>
          <UIField label={t('versions.promote.approvedBy', undefined, 'Approved By')}>
            <UIInput value={approvedBy} onChange={setApprovedBy} placeholder="operator-name" />
          </UIField>
        </UISpace>
      </UIModal>
    </UISpace>
  );
}
