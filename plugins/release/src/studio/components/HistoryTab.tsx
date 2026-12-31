/**
 * History Tab — Timeline of past releases with details
 */

import { useState } from 'react';
import {
  UICard,
  UIEmptyState,
  UISkeletonDetail,
  UISkeletonKeyValue,
  UISkeletonTable,
  UITimeline,
  UITypographyText,
  UITitle,
  UITag,
  UIButton,
  UIModal,
  UIDescriptions,
  UIDescriptionsItem,
  UITabs,
  UISpace,
  UIIcon,
  UIMarkdownViewer,
  UITable,
} from '@kb-labs/sdk/studio';
import { useData, useTheme, usePluginI18n } from '@kb-labs/sdk/studio';
import type { HistoryResponse, HistoryReportResponse, HistoryPlanResponse, HistoryChangelogResponse } from '../../contracts/index.js';
import { formatReleaseDuration } from './release-ui-logic';
import styles from './HistoryTab.module.css';

interface HistoryTabProps {
  selectedScope: string;
}

interface HistoryDetailPanelProps {
  releaseId: string;
  releaseScope: string;
}

function HistoryDetailPanel({ releaseId, releaseScope }: HistoryDetailPanelProps) {
  const { t, locale } = usePluginI18n('@kb-labs/release');
  const baseUrl =
    releaseScope && releaseId
      ? `/v1/plugins/release/history/${encodeURIComponent(releaseScope)}/${encodeURIComponent(releaseId)}`
      : '';
  const { data: reportData } = useData<HistoryReportResponse>(
    baseUrl ? `${baseUrl}/report` : '',
    { enabled: Boolean(baseUrl) },
  );
  const { data: planData } = useData<HistoryPlanResponse>(
    baseUrl ? `${baseUrl}/plan` : '',
    { enabled: Boolean(baseUrl) },
  );
  const { data: changelogData } = useData<HistoryChangelogResponse>(
    baseUrl ? `${baseUrl}/changelog` : '',
    { enabled: Boolean(baseUrl) },
  );

  const planPackageColumns = [
    {
      title: t('common.package', undefined, 'Package'),
      dataIndex: 'name',
      key: 'name',
      ellipsis: true,
    },
    {
      title: t('common.current', undefined, 'Current'),
      dataIndex: 'currentVersion',
      key: 'currentVersion',
      width: 180,
      ellipsis: true,
      render: (version: string) => version ? (
        <UITag variant="info" title={version} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {version}
        </UITag>
      ) : '-',
    },
    {
      title: t('common.next', undefined, 'Next'),
      dataIndex: 'nextVersion',
      key: 'nextVersion',
      width: 180,
      ellipsis: true,
      render: (version: string) => version ? (
        <UITag variant="success" title={version} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
          {version}
        </UITag>
      ) : '-',
    },
    {
      title: t('common.bump', undefined, 'Bump'),
      dataIndex: 'bump',
      key: 'bump',
      width: 90,
    },
    {
      title: t('common.reason', undefined, 'Reason'),
      dataIndex: 'reason',
      key: 'reason',
      ellipsis: true,
      render: (reason: string) => (
        <UITypographyText type="secondary" className={styles.reasonText}>{reason || '-'}</UITypographyText>
      ),
    },
  ];

  const tabItems = [
    {
      key: 'report',
      label: t('history.tab.report', undefined, 'Report'),
      children: reportData?.report ? (
        <UIDescriptions bordered column={1} size="small">
          <UIDescriptionsItem label={t('history.report.releaseId', undefined, 'Release ID')}>{reportData.id}</UIDescriptionsItem>
          <UIDescriptionsItem label={t('common.scope', undefined, 'Scope')}>{reportData.report.scope || releaseScope || '—'}</UIDescriptionsItem>
          <UIDescriptionsItem label={t('history.report.stage', undefined, 'Stage')}>{reportData.report.stage}</UIDescriptionsItem>
          <UIDescriptionsItem label={t('history.report.timestamp', undefined, 'Timestamp')}>
            {new Date(reportData.report.ts).toLocaleString(locale)}
          </UIDescriptionsItem>
          <UIDescriptionsItem label={t('history.report.status', undefined, 'Status')}>
            <UITag variant={reportData.report.result?.ok ? 'success' : 'error'}>
              {reportData.report.result?.ok ? t('status.success', undefined, 'Success') : t('status.failed', undefined, 'Failed')}
            </UITag>
          </UIDescriptionsItem>
          {reportData.report.result?.timingMs !== undefined && reportData.report.result?.timingMs !== null && (
            <UIDescriptionsItem label={t('history.report.duration', undefined, 'Duration')}>
              {formatReleaseDuration(reportData.report.result.timingMs, locale)}
            </UIDescriptionsItem>
          )}
          {reportData.report.result?.published && (
            <UIDescriptionsItem label={t('history.report.packagesPublished', undefined, 'Packages Published')}>
              {reportData.report.result.published.length}
            </UIDescriptionsItem>
          )}
        </UIDescriptions>
      ) : <UISkeletonKeyValue rows={4} bordered={false} />,
    },
    {
      key: 'plan',
      label: t('history.tab.plan', undefined, 'Plan'),
      children: planData?.plan ? (
        <div>
          <UIDescriptions bordered column={2} size="small" className={styles.planDescriptions}>
            <UIDescriptionsItem label={t('common.scope', undefined, 'Scope')}>{planData.plan.scope || releaseScope || '—'}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('history.plan.strategy', undefined, 'Strategy')}>{planData.plan.strategy}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('history.plan.packages', undefined, 'Packages')}>{planData.plan.packages.length}</UIDescriptionsItem>
            <UIDescriptionsItem label={t('history.plan.rollback', undefined, 'Rollback')}>
              {planData.plan.rollbackEnabled
                ? t('history.plan.rollbackEnabled', undefined, 'Enabled')
                : t('history.plan.rollbackDisabled', undefined, 'Disabled')}
            </UIDescriptionsItem>
          </UIDescriptions>
          <UITable
            columns={planPackageColumns}
            dataSource={planData.plan.packages}
            rowKey="name"
            size="small"
            pagination={planData.plan.packages.length > 10 ? { pageSize: 10 } : false}
            scroll={{ x: 'max-content' }}
          />
        </div>
      ) : <UISkeletonKeyValue rows={4} bordered={false} />,
    },
    {
      key: 'changelog',
      label: t('history.tab.changelog', undefined, 'Changelog'),
      children: changelogData === undefined ? <UISkeletonDetail variant="document" /> : changelogData.markdown ? (
        <UIMarkdownViewer content={changelogData.markdown} />
      ) : (
        <UIEmptyState
          description={t('history.changelog.empty', undefined, 'No changelog for this release')}
          compact
          icon={<UIIcon name="history" size="base" />}
        />
      ),
    },
  ];

  return <UITabs items={tabItems} />;
}

export function HistoryTab({ selectedScope }: HistoryTabProps) {
  const { t, locale } = usePluginI18n('@kb-labs/release');
  const { antdToken: token } = useTheme();
  const [selectedReleaseId, setSelectedReleaseId] = useState<string | null>(null);
  const [selectedReleaseScope, setSelectedReleaseScope] = useState<string>('');
  const [modalVisible, setModalVisible] = useState(false);

  const { data: historyData, isLoading: historyLoading, error: historyError } = useData<HistoryResponse>(
    '/v1/plugins/release/history',
  );

  const handleViewDetails = (id: string, scope: string) => {
    setSelectedReleaseId(id);
    setSelectedReleaseScope(scope);
    setModalVisible(true);
  };

  const handleModalClose = () => {
    setModalVisible(false);
    setSelectedReleaseId(null);
    setSelectedReleaseScope('');
  };

  if (historyLoading) {
    return <UICard><UISkeletonTable columns={['140px', '2fr', '110px', '110px']} rows={5} bordered={false} /></UICard>;
  }

  if (historyError) {
    return (
      <UICard>
        <UIEmptyState
          description={t('history.loadError', { error: historyError instanceof Error ? historyError.message : t('common.unknownError', undefined, 'Unknown error') }, 'Failed to load history: {error}')}
          compact
          icon={<UIIcon name="history" size="base" />}
        />
      </UICard>
    );
  }

  const filteredReleases = historyData?.releases
    ? selectedScope
      ? historyData.releases.filter((r) => r.scope === selectedScope)
      : historyData.releases
    : [];

  if (filteredReleases.length === 0) {
    return (
      <UICard>
        <UIEmptyState
          description={selectedScope
            ? t('history.emptyScope', { scope: selectedScope }, 'No release history for scope "{scope}" yet')
            : t('history.empty', undefined, 'No release history yet')}
          compact
          icon={<UIIcon name="history" size="base" />}
        />
      </UICard>
    );
  }

  const timelineItems = filteredReleases.map((release) => ({
    dot: release.success
      ? <UIIcon name="CheckCircleOutlined" style={{ color: token.colorSuccess }} />
      : <UIIcon name="CloseCircleOutlined" style={{ color: token.colorError }} />,
    children: (
      <UICard size="small" className={styles.timelineCard}>
        <UISpace direction="vertical" style={{ width: '100%' }}>
          <UISpace wrap>
            <UITag variant="info">{release.scope}</UITag>
            <UITag variant={release.success ? 'success' : 'error'}>{release.success ? t('status.success', undefined, 'Success') : t('status.failed', undefined, 'Failed')}</UITag>
            <UITypographyText type="secondary">{new Date(release.timestamp).toLocaleString(locale)}</UITypographyText>
          </UISpace>
          <UITypographyText>{t('history.releasedPackages', { count: release.packages.length }, '{count, plural, =0 {Released 0 packages} one {Released # package} other {Released # packages}}')}</UITypographyText>
          <UIButton
            icon={<UIIcon name="EyeOutlined" />}
            onClick={() => handleViewDetails(release.id, release.scope)}
            size="small"
          >
            {t('history.viewDetails', undefined, 'View Details')}
          </UIButton>
        </UISpace>
      </UICard>
    ),
  }));

  return (
    <UICard title={<UITitle level={4} style={{ margin: 0 }}>{t('history.title', undefined, 'Release History')}</UITitle>}>
      <UITimeline items={timelineItems} />

      <UIModal
        title={t('history.modalTitle', { id: selectedReleaseId ?? '—' }, 'Release Details - {id}')}
        open={modalVisible}
        onCancel={handleModalClose}
        footer={null}
        width={800}
      >
        {selectedReleaseId && selectedReleaseScope && (
          <HistoryDetailPanel releaseId={selectedReleaseId} releaseScope={selectedReleaseScope} />
        )}
      </UIModal>
    </UICard>
  );
}
