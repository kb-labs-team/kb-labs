import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UICard,
  UIAlert,
  UITag,
  UITable,
  UISelect,
  UIButton,
  UISpace,
  UITooltip,
  UIIcon,
  UIStatusMark,
  UIPage,
  UIPageHeader,
} from '@kb-labs/studio-ui-kit';
import type {
  Incident,
  IncidentQuery,
  IncidentSeverity,
  IncidentType,
  IncidentsListResponse,
} from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { AnalyticsSummaryStrip } from '../components/analytics-summary-strip';

dayjs.extend(relativeTime);

function formatTime(timestamp: number): string {
  return dayjs(timestamp).format('YYYY-MM-DD HH:mm:ss');
}

/**
 * Incidents Management Page
 */
export function IncidentsPage() {
  const { t } = useLocale();
  const navigate = useNavigate();
  const sources = useDataSources();
  const [filters, setFilters] = useState<IncidentQuery>({
    limit: 50,
    includeResolved: false,
  });

  const formatDurationLocalized = (from: number, to: number): string => {
    const durationMs = to - from;
    const minutes = Math.floor(durationMs / 60000);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);

    if (days > 0) {
      return t('observability.incidents.durationDaysHours', { days, hours: hours % 24 }, '{days}d {hours}h');
    }
    if (hours > 0) {
      return t('observability.incidents.durationHoursMinutes', { hours, minutes: minutes % 60 }, '{hours}h {minutes}m');
    }
    return t('observability.incidents.durationMinutes', { minutes }, '{minutes}m');
  };

  const getTypeLabelLocalized = (type: IncidentType): string => {
    switch (type) {
      case 'error_rate':
        return t('observability.incidents.typeErrorRate', undefined, 'Error rate');
      case 'latency_spike':
        return t('observability.incidents.typeLatencySpike', undefined, 'Latency spike');
      case 'plugin_failure':
        return t('observability.incidents.typePluginFailure', undefined, 'Plugin failure');
      case 'adapter_failure':
        return t('observability.incidents.typeAdapterFailure', undefined, 'Adapter failure');
      case 'system_health':
        return t('observability.incidents.typeSystemHealth', undefined, 'System health');
      case 'custom':
        return t('observability.incidents.typeCustom', undefined, 'Custom');
    }
  };

  const getSeverityMetaLocalized = (severity: IncidentSeverity): { variant: 'error' | 'warning' | 'info'; label: string } => {
    switch (severity) {
      case 'critical':
        return { variant: 'error', label: t('observability.incidents.severityCritical', undefined, 'Critical') };
      case 'warning':
        return { variant: 'warning', label: t('observability.incidents.severityWarning', undefined, 'Warning') };
      case 'info':
        return { variant: 'info', label: t('observability.incidents.severityInfo', undefined, 'Info') };
    }
  };

  const {
    data,
    isLoading,
    error,
    refetch,
  } = useQuery<IncidentsListResponse>({
    queryKey: ['incidents', 'list', filters],
    queryFn: async () => {
      return sources.observability.listIncidents(filters);
    },
    refetchInterval: 30000,
  });

  const incidents = data?.data?.incidents ?? [];
  const summary = data?.data?.summary;

  const handleSeverityChange = (value: string | number | (string | number)[]) => {
    setFilters({ ...filters, severity: (value as IncidentSeverity) || undefined });
  };

  const handleTypeChange = (value: string | number | (string | number)[]) => {
    setFilters({ ...filters, type: (value as IncidentType) || undefined });
  };

  const handleIncludeResolvedChange = (value: string | number | (string | number)[]) => {
    setFilters({ ...filters, includeResolved: value === 'true' });
  };

  const handleViewIncident = (id: string) => {
    navigate(`/observability/incidents/${id}`);
  };

  const columns = [
    {
      title: t('observability.incidents.colIncident', undefined, 'Incident'),
      dataIndex: 'title',
      key: 'title',
      render: (title: string, record: Incident) => (
        <div>
          <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{title}</div>
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{getTypeLabelLocalized(record.type)}</div>
        </div>
      ),
    },
    {
      title: t('observability.incidents.colSeverity', undefined, 'Severity'),
      dataIndex: 'severity',
      key: 'severity',
      width: 110,
      render: (severity: IncidentSeverity) => {
        const meta = getSeverityMetaLocalized(severity);
        return <UITag variant={meta.variant}>{meta.label}</UITag>;
      },
    },
    {
      title: t('observability.incidents.colStatus', undefined, 'Status'),
      dataIndex: 'resolvedAt',
      key: 'resolvedAt',
      width: 120,
      render: (resolvedAt: number | undefined, record: Incident) => {
        if (resolvedAt) {
          const duration = formatDurationLocalized(record.timestamp, resolvedAt);
          return (
            <UITooltip title={t('observability.incidents.resolvedIn', { duration }, 'Resolved in {duration}')}>
              <span>
                <UIStatusMark tone="success" label={t('observability.incidents.statusResolved', undefined, 'Resolved')} />
              </span>
            </UITooltip>
          );
        }
        return <UIStatusMark tone="error" label={t('observability.incidents.statusActive', undefined, 'Active')} />;
      },
    },
    {
      title: t('observability.incidents.colTime', undefined, 'Time'),
      dataIndex: 'timestamp',
      key: 'timestamp',
      width: 150,
      render: (timestamp: number) => (
        <UITooltip title={formatTime(timestamp)}>
          <span style={{ fontSize: 12.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
            {dayjs(timestamp).fromNow()}
          </span>
        </UITooltip>
      ),
    },
    {
      title: '',
      key: 'actions',
      width: 88,
      align: 'right' as const,
      render: (_: unknown, record: Incident) => (
        <UIButton
          variant="text"
          size="small"
          onClick={() => handleViewIncident(record.id)}
        >
          {t('observability.incidents.view', undefined, 'View')}
        </UIButton>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.incidents.title', undefined, 'Incidents')}
        description={t('observability.incidents.description', undefined, 'System incident history and analysis')}
        actions={
          <UIButton
            aria-label={t('observability.incidents.refreshAria', undefined, 'Refresh incidents')}
            icon={<UIIcon name="ReloadOutlined" spin={isLoading} />}
            onClick={() => refetch()}
          />
        }
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error && (
          <UIAlert
            message={t('observability.incidents.loadErrorTitle', undefined, 'Failed to load incidents')}
            description={(error as Error).message}
            variant="error"
            showIcon
          />
        )}

        {summary && (
          <AnalyticsSummaryStrip
            metrics={[
              { label: t('observability.incidents.summaryTotal', undefined, 'Total'), value: summary.total },
              {
                label: t('observability.incidents.summaryUnresolved', undefined, 'Unresolved'),
                value: summary.unresolved,
                valueColor: summary.unresolved > 0 ? 'var(--error-text)' : undefined,
              },
              {
                label: t('observability.incidents.summaryCritical', undefined, 'Critical'),
                value: summary.bySeverity.critical,
                valueColor: summary.bySeverity.critical > 0 ? 'var(--error-text)' : undefined,
              },
              {
                label: t('observability.incidents.summaryWarning', undefined, 'Warning'),
                value: summary.bySeverity.warning,
                valueColor: summary.bySeverity.warning > 0 ? 'var(--warning-text)' : undefined,
              },
              { label: t('observability.incidents.summaryInfo', undefined, 'Info'), value: summary.bySeverity.info },
            ]}
          />
        )}

        <UISpace size="small" wrap>
          <UISelect
            style={{ width: 140 }}
            placeholder={t('observability.incidents.filterAllSeverities', undefined, 'All severities')}
            allowClear
            value={filters.severity}
            onChange={handleSeverityChange}
            options={[
              { label: t('observability.incidents.severityCritical', undefined, 'Critical'), value: 'critical' },
              { label: t('observability.incidents.severityWarning', undefined, 'Warning'), value: 'warning' },
              { label: t('observability.incidents.severityInfo', undefined, 'Info'), value: 'info' },
            ]}
          />
          <UISelect
            style={{ width: 160 }}
            placeholder={t('observability.incidents.filterAllTypes', undefined, 'All types')}
            allowClear
            value={filters.type}
            onChange={handleTypeChange}
            options={[
              { label: t('observability.incidents.typeErrorRate', undefined, 'Error rate'), value: 'error_rate' },
              { label: t('observability.incidents.typeLatencySpike', undefined, 'Latency spike'), value: 'latency_spike' },
              { label: t('observability.incidents.typePluginFailure', undefined, 'Plugin failure'), value: 'plugin_failure' },
              { label: t('observability.incidents.typeAdapterFailure', undefined, 'Adapter failure'), value: 'adapter_failure' },
              { label: t('observability.incidents.typeSystemHealth', undefined, 'System health'), value: 'system_health' },
              { label: t('observability.incidents.typeCustom', undefined, 'Custom'), value: 'custom' },
            ]}
          />
          <UISelect
            style={{ width: 160 }}
            value={filters.includeResolved ? 'true' : 'false'}
            onChange={handleIncludeResolvedChange}
            options={[
              { label: t('observability.incidents.filterActiveOnly', undefined, 'Active only'), value: 'false' },
              { label: t('observability.incidents.filterIncludeResolved', undefined, 'Include resolved'), value: 'true' },
            ]}
          />
        </UISpace>

        <UICard styles={{ body: { padding: 0 } }}>
          <UITable
            dataSource={incidents}
            columns={columns}
            rowKey="id"
            loading={isLoading}
            pagination={{ pageSize: 20 }}
            scroll={{ x: 'max-content' }}
            onRow={(record: Incident) => ({
              style: { cursor: 'pointer' },
              onClick: () => handleViewIncident(record.id),
            })}
          />
        </UICard>
      </div>
    </UIPage>
  );
}
