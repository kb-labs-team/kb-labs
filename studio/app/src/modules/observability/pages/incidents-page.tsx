import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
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

function formatDuration(from: number, to: number): string {
  const durationMs = to - from;
  const minutes = Math.floor(durationMs / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) {return `${days}d ${hours % 24}h`;}
  if (hours > 0) {return `${hours}h ${minutes % 60}m`;}
  return `${minutes}m`;
}

function getTypeLabel(type: IncidentType): string {
  switch (type) {
    case 'error_rate':
      return 'Error rate';
    case 'latency_spike':
      return 'Latency spike';
    case 'plugin_failure':
      return 'Plugin failure';
    case 'adapter_failure':
      return 'Adapter failure';
    case 'system_health':
      return 'System health';
    case 'custom':
      return 'Custom';
  }
}

function getSeverityMeta(severity: IncidentSeverity): { variant: 'error' | 'warning' | 'info'; label: string } {
  switch (severity) {
    case 'critical':
      return { variant: 'error', label: 'Critical' };
    case 'warning':
      return { variant: 'warning', label: 'Warning' };
    case 'info':
      return { variant: 'info', label: 'Info' };
  }
}

/**
 * Incidents Management Page
 */
export function IncidentsPage() {
  const navigate = useNavigate();
  const sources = useDataSources();
  const [filters, setFilters] = useState<IncidentQuery>({
    limit: 50,
    includeResolved: false,
  });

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
      title: 'Incident',
      dataIndex: 'title',
      key: 'title',
      render: (title: string, record: Incident) => (
        <div>
          <div style={{ fontWeight: 500, color: 'var(--text-primary)' }}>{title}</div>
          <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{getTypeLabel(record.type)}</div>
        </div>
      ),
    },
    {
      title: 'Severity',
      dataIndex: 'severity',
      key: 'severity',
      width: 110,
      render: (severity: IncidentSeverity) => {
        const meta = getSeverityMeta(severity);
        return <UITag variant={meta.variant}>{meta.label}</UITag>;
      },
    },
    {
      title: 'Status',
      dataIndex: 'resolvedAt',
      key: 'resolvedAt',
      width: 120,
      render: (resolvedAt: number | undefined, record: Incident) => {
        if (resolvedAt) {
          const duration = formatDuration(record.timestamp, resolvedAt);
          return (
            <UITooltip title={`Resolved in ${duration}`}>
              <span>
                <UIStatusMark tone="success" label="Resolved" />
              </span>
            </UITooltip>
          );
        }
        return <UIStatusMark tone="error" label="Active" />;
      },
    },
    {
      title: 'Time',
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
          View
        </UIButton>
      ),
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title="Incidents"
        description="System incident history and analysis"
        actions={
          <UIButton
            aria-label="Refresh incidents"
            icon={<UIIcon name="ReloadOutlined" spin={isLoading} />}
            onClick={() => refetch()}
          />
        }
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error && (
          <UIAlert
            message="Failed to load incidents"
            description={(error as Error).message}
            variant="error"
            showIcon
          />
        )}

        {summary && (
          <AnalyticsSummaryStrip
            metrics={[
              { label: 'Total', value: summary.total },
              {
                label: 'Unresolved',
                value: summary.unresolved,
                valueColor: summary.unresolved > 0 ? 'var(--error-text)' : undefined,
              },
              {
                label: 'Critical',
                value: summary.bySeverity.critical,
                valueColor: summary.bySeverity.critical > 0 ? 'var(--error-text)' : undefined,
              },
              {
                label: 'Warning',
                value: summary.bySeverity.warning,
                valueColor: summary.bySeverity.warning > 0 ? 'var(--warning-text)' : undefined,
              },
              { label: 'Info', value: summary.bySeverity.info },
            ]}
          />
        )}

        <UISpace size="small" wrap>
          <UISelect
            style={{ width: 140 }}
            placeholder="All severities"
            allowClear
            value={filters.severity}
            onChange={handleSeverityChange}
            options={[
              { label: 'Critical', value: 'critical' },
              { label: 'Warning', value: 'warning' },
              { label: 'Info', value: 'info' },
            ]}
          />
          <UISelect
            style={{ width: 160 }}
            placeholder="All types"
            allowClear
            value={filters.type}
            onChange={handleTypeChange}
            options={[
              { label: 'Error rate', value: 'error_rate' },
              { label: 'Latency spike', value: 'latency_spike' },
              { label: 'Plugin failure', value: 'plugin_failure' },
              { label: 'Adapter failure', value: 'adapter_failure' },
              { label: 'System health', value: 'system_health' },
              { label: 'Custom', value: 'custom' },
            ]}
          />
          <UISelect
            style={{ width: 160 }}
            value={filters.includeResolved ? 'true' : 'false'}
            onChange={handleIncludeResolvedChange}
            options={[
              { label: 'Active only', value: 'false' },
              { label: 'Include resolved', value: 'true' },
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
