/**
 * Drawer showing per-package QA history timeline with flaky detection.
 */

import * as React from 'react';
import {
  UIDrawer,
  UITable,
  UITag,
  type UITagVariant,
  UIMetricStrip,
  UITypographyText,
  UISkeletonDetail,
  UIAlert,
  UISpace,
  UIIcon,
  useData,
  useTheme,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type { PackageTimeline, PackageTaskHistory } from '../../contracts/index.js';
import { QA_BASE_PATH } from '../../contracts/index.js';

interface PackageTimelineDrawerProps {
  open: boolean;
  packageName: string | null;
  onClose: () => void;
}

const TASK_STATUS_TAG: Record<string, { variant: UITagVariant; iconName: string }> = {
  passed: { variant: 'success', iconName: 'CheckCircleOutlined' },
  failed: { variant: 'error', iconName: 'CloseCircleOutlined' },
  cached: { variant: 'neutral', iconName: 'ThunderboltOutlined' },
};

export function PackageTimelineDrawer({ open, packageName, onClose }: PackageTimelineDrawerProps) {
  const { antdToken: token } = useTheme();
  const { t, locale } = usePluginI18n('@kb-labs/qa');
  const timelineUrl = packageName
    ? `${QA_BASE_PATH}/packages/${encodeURIComponent(packageName)}/timeline`
    : null;
  const { data, isLoading } = useData<PackageTimeline>(timelineUrl ?? '');

  if (!packageName) { return null; }

  const statusLabel = (status: string) => {
    if (status === 'passed' || status === 'failed' || status === 'cached') {
      return t(`timeline.status.${status}`, undefined, status);
    }
    return status;
  };

  const streakStatusLabel = (status: string) => {
    if (status === 'failing' || status === 'passing') {
      return t(`timeline.streakStatus.${status}`, undefined, status);
    }
    return status;
  };

  return (
    <UIDrawer
      title={
        <UISpace>
          <span>{t('timeline.title', { packageName }, `Timeline: ${packageName}`)}</span>
          {data && data.flakyScore > 0.3 && (
            <UITag variant="warning" icon={<UIIcon name="WarningOutlined" />}>
              {t('timeline.flaky', undefined, 'Flaky')}
            </UITag>
          )}
        </UISpace>
      }
      placement="right"
      width={700}
      open={open}
      onClose={onClose}
      mobileBottomSheet
      height="88dvh"
    >
      {isLoading && (
        <UISkeletonDetail variant="drawer" />
      )}

      {!isLoading && !data && (
        <UIAlert
          variant="info"
          message={t('timeline.noHistory', { packageName }, `No history found for ${packageName}`)}
        />
      )}

      {!isLoading && data && (
        <div>
          <div style={{ marginBottom: token.marginLG }}>
          <UIMetricStrip
            metrics={[
              {
                label: t('timeline.currentStreak', undefined, 'Current Streak'),
                value: `${data.currentStreak.count} ${streakStatusLabel(data.currentStreak.status)}`,
                tone: data.currentStreak.status === 'failing' ? 'error' : 'success',
              },
              {
                label: t('timeline.flakyScore', undefined, 'Flaky Score'),
                value: `${Math.round(data.flakyScore * 100)}%`,
                tone: data.flakyScore > 0.3 ? 'warning' : 'success',
              },
              ...(data.firstFailure ? [{
                label: t('timeline.firstFailure', undefined, 'First Failure'),
                value: new Date(data.firstFailure).toLocaleDateString(locale),
              }] : []),
            ]}
          />
          </div>

          {data.flakyTasks.length > 0 && (
            <UIAlert
              variant="warning"
              showIcon
              icon={<UIIcon name="WarningOutlined" />}
              message={t('timeline.flakyTasksDetected', undefined, 'Flaky tasks detected')}
              description={
                <UISpace>
                  {data.flakyTasks.map((task) => (
                    <UITag key={task} variant="warning">{task}</UITag>
                  ))}
                </UISpace>
              }
              style={{ marginBottom: token.marginMD }}
            />
          )}

          <UITable<PackageTaskHistory>
            dataSource={data.history}
            rowKey={(record) => `${record.timestamp}-${record.task}`}
            size="small"
            pagination={{ pageSize: 20 }}
            columns={[
              {
                title: t('common.date', undefined, 'Date'),
                dataIndex: 'timestamp',
                key: 'timestamp',
                width: 160,
                render: (ts: string) => new Date(ts).toLocaleString(locale),
                sorter: (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
                defaultSortOrder: 'descend',
              },
              {
                title: t('common.task', undefined, 'Task'),
                dataIndex: 'task',
                key: 'task',
                width: 120,
                render: (task: string) => <UITag>{task}</UITag>,
                filters: [...new Set(data.history.map(h => h.task))].map(tk => ({ text: tk, value: tk })),
                onFilter: (value, record) => record.task === value,
              },
              {
                title: t('common.commit', undefined, 'Commit'),
                dataIndex: 'gitCommit',
                key: 'gitCommit',
                width: 100,
                render: (commit: string) => (
                  <UITypographyText code style={{ fontSize: token.fontSizeSM }}>
                    {commit.slice(0, 7)}
                  </UITypographyText>
                ),
              },
              {
                title: t('common.status', undefined, 'Status'),
                dataIndex: 'status',
                key: 'status',
                width: 100,
                render: (status: keyof typeof TASK_STATUS_TAG) => {
                  const cfg = TASK_STATUS_TAG[status];
                  return cfg
                    ? <UITag variant={cfg.variant} icon={<UIIcon name={cfg.iconName} />}>{statusLabel(status)}</UITag>
                    : <UITag>{statusLabel(status)}</UITag>;
                },
                filters: [
                  { text: t('common.statusFilter.passed', undefined, 'Passed'), value: 'passed' },
                  { text: t('common.statusFilter.failed', undefined, 'Failed'), value: 'failed' },
                  { text: t('common.statusFilter.cached', undefined, 'Cached'), value: 'cached' },
                ],
                onFilter: (value, record) => record.status === value,
              },
            ]}
          />
        </div>
      )}
    </UIDrawer>
  );
}
