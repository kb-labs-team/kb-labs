import { useState } from 'react';
import { useLocale, useShellBack } from '@kb-labs/studio-hooks';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  UICard,
  UIAlert,
  UIBadge,
  UITag,
  UIButton,
  UISpace,
  UIDescriptions,
  UIDescriptionsItem,
  UITimeline,
  UITimelineItem,
  UIProgress,
  UIModal, UIInputTextArea,
  UIMessage,
  UIDivider,
  UIRow,
  UICol,
  UIStatistic,
  UIEmptyState,
  UITable,
  UITooltip,
  UIIcon,
  UISkeleton,
} from '@kb-labs/studio-ui-kit';
import type {
  IncidentDetailResponse,
  IncidentAnalysisResponse,
  IncidentSeverity,
  IncidentType,
  RootCauseItem,
} from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';

dayjs.extend(relativeTime);

/**
 * Format timestamp to human-readable string
 */
function formatTime(timestamp: number): string {
  return dayjs(timestamp).format('YYYY-MM-DD HH:mm:ss');
}

/**
 * Get severity icon and color
 */
function getSeverityConfig(severity: IncidentSeverity): { icon: React.ReactElement; color: string } {
  switch (severity) {
    case 'critical':
      return { icon: <UIIcon name="FireOutlined" />, color: 'var(--error)' };
    case 'warning':
      return { icon: <UIIcon name="WarningOutlined" />, color: 'var(--warning)' };
    case 'info':
      return { icon: <UIIcon name="InfoCircleOutlined" />, color: 'var(--info)' };
  }
}

/**
 * Incident Detail Page
 *
 * Shows detailed information about an incident including AI analysis
 */
export function IncidentDetailPage() {
  const { t } = useLocale();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const sources = useDataSources();
  const queryClient = useQueryClient();

  const [resolveModalVisible, setResolveModalVisible] = useState(false);
  const [resolutionNotes, setResolutionNotes] = useState('');

  const getTypeLabelLocalized = (type: IncidentType): string => {
    switch (type) {
      case 'error_rate':
        return t('observability.incidentDetail.typeErrorRate', undefined, 'Error Rate');
      case 'latency_spike':
        return t('observability.incidentDetail.typeLatencySpike', undefined, 'Latency Spike');
      case 'plugin_failure':
        return t('observability.incidentDetail.typePluginFailure', undefined, 'Plugin Failure');
      case 'adapter_failure':
        return t('observability.incidentDetail.typeAdapterFailure', undefined, 'Adapter Failure');
      case 'system_health':
        return t('observability.incidentDetail.typeSystemHealth', undefined, 'System Health');
      case 'custom':
        return t('observability.incidentDetail.typeCustom', undefined, 'Custom');
    }
  };

  // Fetch incident details
  const {
    data: incidentData,
    isLoading: incidentLoading,
    error: incidentError,
  } = useQuery<IncidentDetailResponse>({
    queryKey: ['incidents', 'detail', id],
    queryFn: async () => {
      if (!id) {throw new Error('Incident ID is required');}
      return sources.observability.getIncident(id);
    },
    enabled: !!id,
  });

  const incident = incidentData?.data;

  // Fetch or trigger AI analysis
  const {
    data: analysisData,
    isLoading: analysisLoading,
    error: analysisError,
    refetch: triggerAnalysis,
  } = useQuery<IncidentAnalysisResponse>({
    queryKey: ['incidents', 'analysis', id],
    queryFn: async () => {
      if (!id) {throw new Error('Incident ID is required');}
      return sources.observability.analyzeIncident(id);
    },
    enabled: false, // Manual trigger
  });

  const analysis = analysisData?.data;

  // Resolve incident mutation
  const resolveMutation = useMutation({
    mutationFn: async () => {
      if (!id) {throw new Error('Incident ID is required');}
      return sources.observability.resolveIncident(id, resolutionNotes);
    },
    onSuccess: () => {
      UIMessage.success(t('observability.incidentDetail.resolveSuccess', undefined, 'Incident resolved successfully'));
      setResolveModalVisible(false);
      setResolutionNotes('');
      queryClient.invalidateQueries({ queryKey: ['incidents'] });
    },
    onError: (error: Error) => {
      UIMessage.error(
        t('observability.incidentDetail.resolveError', { error: error.message }, 'Failed to resolve incident: {error}'),
      );
    },
  });

  const handleResolve = () => {
    resolveMutation.mutate();
  };

  const handleAnalyze = () => {
    triggerAnalysis();
  };

  const handleGoBack = () => {
    navigate('/observability/incidents');
  };

  useShellBack({
    onBack: handleGoBack,
    label: t('observability.incidentDetail.backToIncidents', undefined, 'Back to Incidents'),
  });

  if (incidentLoading) {
    return (
      <UIPage>
        <UISkeleton active avatar lines={7} />
      </UIPage>
    );
  }

  if (incidentError || !incident) {
    return (
      <UIPage>
        <UIAlert
          message={t('observability.incidentDetail.loadErrorTitle', undefined, 'Failed to load incident')}
          description={(incidentError as Error)?.message ?? t('observability.incidentDetail.notFound', undefined, 'Incident not found')}
          variant="error"
          showIcon
        />
      </UIPage>
    );
  }

  const severityConfig = getSeverityConfig(incident.severity);

  return (
    <UIPage>
      <UIPageHeader
        title={incident.title}
        description={t('observability.incidentDetail.incidentId', { id: incident.id }, 'Incident ID: {id}')}
        actions={[
          !incident.resolvedAt && (
            <UIButton
              key="resolve"
              variant="primary"
              icon={<UIIcon name="CheckCircleOutlined" />}
              onClick={() => setResolveModalVisible(true)}
            >
              {t('observability.incidentDetail.resolve', undefined, 'Resolve')}
            </UIButton>
          ),
          <UIButton
            key="analyze"
            icon={<UIIcon name="ThunderboltOutlined" />}
            onClick={handleAnalyze}
            loading={analysisLoading}
            disabled={!!analysis && !analysisData?.data.cached}
          >
            {analysis
              ? t('observability.incidentDetail.reAnalyze', undefined, 'Re-analyze')
              : t('observability.incidentDetail.analyzeWithAi', undefined, 'Analyze with AI')}
          </UIButton>,
        ].filter(Boolean)}
      />

      {/* Overview */}
      <UICard title={t('observability.incidentDetail.overview', undefined, 'Overview')} style={{ marginBottom: 16 }}>
        <UIDescriptions column={2} bordered>
          <UIDescriptionsItem label={t('observability.incidentDetail.labelSeverity', undefined, 'Severity')}>
            <UITag color={severityConfig.color} icon={severityConfig.icon}>
              {incident.severity.toUpperCase()}
            </UITag>
          </UIDescriptionsItem>
          <UIDescriptionsItem label={t('observability.incidentDetail.labelType', undefined, 'Type')}>
            <UITag>{getTypeLabelLocalized(incident.type)}</UITag>
          </UIDescriptionsItem>
          <UIDescriptionsItem label={t('observability.incidentDetail.labelTime', undefined, 'Time')}>
            {formatTime(incident.timestamp)}
            <span style={{ marginLeft: 8, color: 'var(--text-tertiary)' }}>
              ({dayjs(incident.timestamp).fromNow()})
            </span>
          </UIDescriptionsItem>
          <UIDescriptionsItem label={t('observability.incidentDetail.labelStatus', undefined, 'Status')}>
            {incident.resolvedAt ? (
              <UITag color="success" icon={<UIIcon name="CheckCircleOutlined" />}>
                {t('observability.incidentDetail.statusResolved', undefined, 'RESOLVED')}
              </UITag>
            ) : (
              <UITag color="error" icon={<UIIcon name="ClockCircleOutlined" />}>
                {t('observability.incidentDetail.statusActive', undefined, 'ACTIVE')}
              </UITag>
            )}
          </UIDescriptionsItem>
          {incident.resolvedAt && (
            <UIDescriptionsItem label={t('observability.incidentDetail.labelResolvedAt', undefined, 'Resolved At')}>
              {formatTime(incident.resolvedAt)}
              <span style={{ marginLeft: 8, color: 'var(--text-tertiary)' }}>
                {t(
                  'observability.incidentDetail.durationMinutes',
                  { minutes: Math.floor((incident.resolvedAt - incident.timestamp) / 60000) },
                  '(Duration: {minutes}m)',
                )}
              </span>
            </UIDescriptionsItem>
          )}
          {incident.affectedServices && incident.affectedServices.length > 0 && (
            <UIDescriptionsItem label={t('observability.incidentDetail.labelAffectedServices', undefined, 'Affected Services')} span={2}>
              <UISpace wrap>
                {incident.affectedServices.map((service) => (
                  <UITag key={service}>{service}</UITag>
                ))}
              </UISpace>
            </UIDescriptionsItem>
          )}
          <UIDescriptionsItem label={t('observability.incidentDetail.labelDetails', undefined, 'Details')} span={2}>
            {incident.details}
          </UIDescriptionsItem>
          {incident.resolutionNotes && (
            <UIDescriptionsItem label={t('observability.incidentDetail.labelResolutionNotes', undefined, 'Resolution Notes')} span={2}>
              {incident.resolutionNotes}
            </UIDescriptionsItem>
          )}
        </UIDescriptions>
      </UICard>

      {/* Related Data - Slow Requests (for latency incidents) */}
      {incident.type === 'latency_spike' && incident.relatedData?.metrics?.topSlowest && incident.relatedData.metrics.topSlowest.length > 0 && (
        <UICard title={t('observability.incidentDetail.slowestRequests', undefined, 'Slowest Requests')} style={{ marginBottom: 16 }}>
          <UITable
            dataSource={incident.relatedData.metrics.topSlowest}
            columns={[
              {
                title: t('observability.incidentDetail.colMethod', undefined, 'Method'),
                dataIndex: 'method',
                key: 'method',
                width: 80,
                render: (method: string) => <UITag variant="info">{method}</UITag>,
              },
              {
                title: t('observability.incidentDetail.colEndpoint', undefined, 'Endpoint'),
                dataIndex: 'endpoint',
                key: 'endpoint',
                render: (endpoint: string) => <code>{endpoint}</code>,
              },
              {
                title: t('observability.incidentDetail.colDuration', undefined, 'Duration'),
                dataIndex: 'durationMs',
                key: 'durationMs',
                width: 120,
                sorter: (a: any, b: any) => b.durationMs - a.durationMs,
                render: (ms: number) => (
                  <span style={{ color: ms > 1000 ? 'var(--error-text)' : ms > 500 ? 'var(--warning-text)' : undefined }}>
                    {t('observability.incidentDetail.msValue', { value: ms.toLocaleString() }, '{value} ms')}
                  </span>
                ),
              },
              {
                title: t('observability.incidentDetail.colStatus', undefined, 'Status'),
                dataIndex: 'statusCode',
                key: 'statusCode',
                width: 80,
                render: (code?: number) => (
                  code ? (
                    <UITag color={code >= 500 ? 'error' : code >= 400 ? 'warning' : 'success'}>
                      {code}
                    </UITag>
                  ) : '-'
                ),
              },
            ]}
            pagination={false}
            size="small"
            rowKey={(record: { endpoint: string; method: string; durationMs: number; statusCode?: number }) => record.endpoint}
          />
        </UICard>
      )}

      {/* Related Data - Metrics Comparison */}
      {incident.relatedData?.metrics && (
        <UICard title={t('observability.incidentDetail.metricsComparison', undefined, 'Metrics Comparison')} style={{ marginBottom: 16 }}>
          <UIRow gutter={[16, 16]}>
            {incident.relatedData.metrics.before && (
              <UICol xs={24} md={12}>
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: 8,
                    background: 'var(--bg-tertiary)',
                    border: '1px solid var(--border-hairline, var(--border-primary))',
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      letterSpacing: '0.05em',
                      textTransform: 'uppercase',
                      color: 'var(--text-tertiary)',
                      marginBottom: 10,
                    }}
                  >
                    {t('observability.incidentDetail.beforeIncident', undefined, 'Before Incident')}
                  </div>
                  {Object.entries(incident.relatedData.metrics.before).map(([key, value]) => (
                    <UIStatistic
                      key={key}
                      title={key}
                      value={typeof value === 'number' ? value.toFixed(2) : value}
                      style={{ marginBottom: 8 }}
                    />
                  ))}
                </div>
              </UICol>
            )}
            {incident.relatedData.metrics.during && (
              <UICol xs={24} md={12}>
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: 8,
                    background: 'var(--bg-tertiary)',
                    border: '1px solid var(--border-hairline, var(--border-primary))',
                  }}
                >
                  <div
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      letterSpacing: '0.05em',
                      textTransform: 'uppercase',
                      color: 'var(--text-tertiary)',
                      marginBottom: 10,
                    }}
                  >
                    {t('observability.incidentDetail.duringIncident', undefined, 'During Incident')}
                  </div>
                  {Object.entries(incident.relatedData.metrics.during).map(([key, value]) => (
                    <UIStatistic
                      key={key}
                      title={key}
                      value={typeof value === 'number' ? value.toFixed(2) : value}
                      valueStyle={{
                        color:
                          incident.relatedData?.metrics?.before?.[key] &&
                          typeof value === 'number' &&
                          value > incident.relatedData.metrics.before[key]
                            ? 'var(--error-text)'
                            : undefined,
                      }}
                      style={{ marginBottom: 8 }}
                    />
                  ))}
                </div>
              </UICol>
            )}
          </UIRow>
        </UICard>
      )}

      {/* Related Data - Timeline */}
      {incident.relatedData?.timeline && incident.relatedData.timeline.length > 0 && (
        <UICard title={t('observability.incidentDetail.eventTimeline', undefined, 'Event Timeline')} style={{ marginBottom: 16 }}>
          <UITimeline mode="left">
            {incident.relatedData.timeline.map((event, idx) => (
              <UITimelineItem
                key={idx}
                color={event.source === 'detector' ? 'red' : event.source === 'logs' ? 'orange' : 'blue'}
                label={formatTime(event.timestamp)}
              >
                <UIBadge
                  variant={event.source === 'detector' ? 'error' : 'info'}
                />{event.source.toUpperCase()}
                <div style={{ marginTop: 4 }}>{event.event}</div>
              </UITimelineItem>
            ))}
          </UITimeline>
        </UICard>
      )}

      {/* Related Data - Error Breakdown (top endpoints with errors) */}
      {incident.relatedData?.logs?.topEndpoints && incident.relatedData.logs.topEndpoints.length > 0 && (
        <UICard title={t('observability.incidentDetail.errorBreakdown', undefined, 'Error Breakdown by Endpoint')} style={{ marginBottom: 16 }}>
          <UITable
            dataSource={incident.relatedData.logs.topEndpoints}
            columns={[
              {
                title: t('observability.incidentDetail.colEndpoint', undefined, 'Endpoint'),
                dataIndex: 'endpoint',
                key: 'endpoint',
                render: (endpoint: string) => <code>{endpoint}</code>,
              },
              {
                title: t('observability.incidentDetail.colErrorCount', undefined, 'Error Count'),
                dataIndex: 'count',
                key: 'count',
                width: 120,
                sorter: (a: any, b: any) => b.count - a.count,
                render: (count: number) => (
                  <UIBadge count={count} style={{ backgroundColor: 'var(--error)' }} />
                ),
              },
              {
                title: t('observability.incidentDetail.colSampleError', undefined, 'Sample Error'),
                dataIndex: 'sample',
                key: 'sample',
                ellipsis: true,
                render: (sample: string) => (
                  <UITooltip title={sample}>
                    <span style={{ color: 'var(--text-secondary)' }}>{sample}</span>
                  </UITooltip>
                ),
              },
            ]}
            pagination={false}
            size="small"
            rowKey={(record: { endpoint: string; count: number; sample: string }) => record.endpoint}
          />
        </UICard>
      )}

      {/* Related Data - Error Logs */}
      {incident.relatedData?.logs && incident.relatedData.logs.sampleErrors.length > 0 && (
        <UICard
          title={t(
            'observability.incidentDetail.errorLogsTitle',
            { count: incident.relatedData.logs.errorCount },
            'Error Logs ({count} total)',
          )}
          style={{ marginBottom: 16 }}
        >
          <UISpace direction="vertical" style={{ width: '100%' }}>
            {incident.relatedData.logs.sampleErrors.map((error, idx) => (
              <UIAlert
                key={idx}
                message={t('observability.incidentDetail.errorItem', { index: idx + 1 }, 'Error {index}')}
                description={<pre style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 12 }}>{error}</pre>}
                variant="error"
                showIcon
              />
            ))}
          </UISpace>
        </UICard>
      )}

      {/* AI Analysis */}
      {analysisLoading && (
        <UICard title={t('observability.incidentDetail.aiAnalysis', undefined, 'AI Analysis')} style={{ marginBottom: 16 }}>
          <UISkeleton active lines={4} />
        </UICard>
      )}

      {analysisError && (
        <UICard title={t('observability.incidentDetail.aiAnalysis', undefined, 'AI Analysis')} style={{ marginBottom: 16 }}>
          <UIAlert
            message={t('observability.incidentDetail.analysisFailed', undefined, 'Analysis Failed')}
            description={(analysisError as Error).message}
            variant="error"
            showIcon
          />
        </UICard>
      )}

      {analysis && !analysisLoading && (
        <UICard
          title={t('observability.incidentDetail.aiAnalysis', undefined, 'AI Analysis')}
          style={{ marginBottom: 16 }}
          extra={
            analysisData?.data.cached && (
              <UIBadge variant="success">{t('observability.incidentDetail.cached', undefined, 'Cached')}</UIBadge>
            )
          }
        >
          {/* Summary */}
          <UIAlert
            message={t('observability.incidentDetail.summary', undefined, 'Summary')}
            description={analysis.summary}
            variant="info"
            showIcon
            icon={<UIIcon name="BulbOutlined" />}
            style={{ marginBottom: 16 }}
          />

          {/* Root Causes */}
          {analysis.rootCauses && analysis.rootCauses.length > 0 && (
            <>
              <UIDivider orientation="left">{t('observability.incidentDetail.rootCauses', undefined, 'Root Causes')}</UIDivider>
              <UISpace direction="vertical" style={{ width: '100%', marginBottom: 16 }}>
                {analysis.rootCauses.map((cause: RootCauseItem, idx: number) => (
                  <div
                    key={idx}
                    style={{
                      padding: '12px 14px',
                      borderRadius: 8,
                      background: 'var(--bg-tertiary)',
                      border: '1px solid var(--border-hairline, var(--border-primary))',
                    }}
                  >
                    <UISpace direction="vertical" style={{ width: '100%' }}>
                      <div>
                        <strong>{cause.factor}</strong>
                        <UIProgress
                          percent={Math.round(cause.confidence * 100)}
                          size="small"
                          style={{ marginTop: 4 }}
                          strokeColor={
                            cause.confidence >= 0.8
                              ? 'var(--success)'
                              : cause.confidence >= 0.5
                              ? 'var(--warning)'
                              : 'var(--error)'
                          }
                        />
                      </div>
                      <div style={{ color: 'var(--text-secondary)', fontSize: 13 }}>{cause.evidence}</div>
                    </UISpace>
                  </div>
                ))}
              </UISpace>
            </>
          )}

          {/* Patterns */}
          {analysis.patterns && analysis.patterns.length > 0 && (
            <>
              <UIDivider orientation="left">{t('observability.incidentDetail.detectedPatterns', undefined, 'Detected Patterns')}</UIDivider>
              <ul style={{ marginBottom: 16 }}>
                {analysis.patterns.map((pattern: string, idx: number) => (
                  <li key={idx}>{pattern}</li>
                ))}
              </ul>
            </>
          )}

          {/* Recommendations */}
          {analysis.recommendations && analysis.recommendations.length > 0 && (
            <>
              <UIDivider orientation="left">{t('observability.incidentDetail.recommendations', undefined, 'Recommendations')}</UIDivider>
              <UISpace direction="vertical" style={{ width: '100%' }}>
                {analysis.recommendations.map((rec: string, idx: number) => (
                  <UIAlert
                    key={idx}
                    message={t('observability.incidentDetail.recommendationItem', { index: idx + 1 }, 'Recommendation {index}')}
                    description={rec}
                    variant="success"
                    showIcon
                  />
                ))}
              </UISpace>
            </>
          )}

          {analysis.rootCauses.length === 0 && analysis.patterns.length === 0 && analysis.recommendations.length === 0 && (
            <UIEmptyState description={t('observability.incidentDetail.noDetailedAnalysis', undefined, 'No detailed analysis available')} />
          )}
        </UICard>
      )}

      {/* Resolve Modal */}
      <UIModal
        title={t('observability.incidentDetail.resolveModalTitle', undefined, 'Resolve Incident')}
        open={resolveModalVisible}
        onOk={handleResolve}
        onCancel={() => setResolveModalVisible(false)}
        confirmLoading={resolveMutation.isPending}
        okText={t('observability.incidentDetail.resolve', undefined, 'Resolve')}
      >
        <UISpace direction="vertical" style={{ width: '100%' }}>
          <p>{t('observability.incidentDetail.resolveModalConfirm', undefined, 'Are you sure you want to mark this incident as resolved?')}</p>
          <UIInputTextArea
            rows={4}
            placeholder={t('observability.incidentDetail.resolveNotesPlaceholder', undefined, 'Resolution notes (optional)')}
            value={resolutionNotes}
            onChange={(e) => setResolutionNotes(e.target.value)}
          />
        </UISpace>
      </UIModal>
    </UIPage>
  );
}
