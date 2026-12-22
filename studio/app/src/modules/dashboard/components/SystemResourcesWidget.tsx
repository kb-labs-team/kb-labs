import React from 'react';
import {
  UICard,
  UIEmptyState,
  UIMetricBand,
  UISkeleton,
  UIStatusMark,
  type UIMetricBandItem,
  type UIStatusMarkTone,
} from '@kb-labs/studio-ui-kit';
import { useHealthStatus } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import styles from './SystemResourcesWidget.module.css';

function formatBytesParts(bytes: number): { value: string; unit: string } {
  if (bytes === 0) { return { value: '0', unit: 'B' }; }
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return {
    value: parseFloat((bytes / Math.pow(k, i)).toFixed(2)).toString(),
    unit: sizes[i]!,
  };
}

function isFiniteReading(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);

  if (days > 0) { return `${days}d ${hours}h ${minutes}m`; }
  if (hours > 0) { return `${hours}h ${minutes}m`; }
  return `${minutes}m`;
}

function readingTone(value: number | undefined, warning: number, critical: number): UIMetricBandItem['tone'] {
  if (!isFiniteReading(value)) { return 'muted'; }
  if (value >= critical) { return 'error'; }
  if (value >= warning) { return 'warning'; }
  return 'default';
}

function healthTone(status: string): UIStatusMarkTone {
  if (status === 'healthy') { return 'success'; }
  if (status === 'degraded') { return 'warning'; }
  return 'error';
}

function formatCollectionState(state: string): string | null {
  if (state === 'ready' || state === 'ok') { return null; }
  if (state === 'insufficient_data') { return 'Warming up'; }
  if (state === 'collecting') { return 'Collecting…'; }
  const normalized = state.replace(/_/g, ' ').trim();
  return normalized ? normalized.charAt(0).toUpperCase() + normalized.slice(1) : null;
}

export function SystemResourcesWidget() {
  const sources = useDataSources();
  const healthQuery = useHealthStatus(sources.system);
  const snapshot = healthQuery.data?.snapshot;
  const resources = snapshot?.snapshot;
  const topOperations = snapshot?.topOperations ?? [];
  const stateLabel = snapshot ? formatCollectionState(snapshot.state ?? 'insufficient_data') : null;

  const metrics: UIMetricBandItem[] = resources && snapshot
    ? [
        {
          key: 'cpu',
          label: 'CPU usage',
          value: isFiniteReading(resources.cpuPercent) ? resources.cpuPercent.toFixed(1) : 'Unavailable',
          unit: isFiniteReading(resources.cpuPercent) ? '%' : undefined,
          tone: readingTone(resources.cpuPercent, 70, 90),
        },
        {
          key: 'rss',
          label: 'RSS',
          ...(isFiniteReading(resources.rssBytes)
            ? formatBytesParts(resources.rssBytes)
            : { value: 'Unavailable', unit: undefined }),
          tone: isFiniteReading(resources.rssBytes) ? 'default' : 'muted',
        },
        {
          key: 'heap',
          label: 'Heap used',
          ...(isFiniteReading(resources.heapUsedBytes)
            ? formatBytesParts(resources.heapUsedBytes)
            : { value: 'Unavailable', unit: undefined }),
          tone: isFiniteReading(resources.heapUsedBytes) ? 'default' : 'muted',
        },
        {
          key: 'uptime',
          label: 'Uptime',
          value: isFiniteReading(snapshot.uptimeSec) ? formatUptime(snapshot.uptimeSec) : 'Unavailable',
          tone: isFiniteReading(snapshot.uptimeSec) ? 'default' : 'muted',
        },
        {
          key: 'lag',
          label: 'Event loop lag',
          value: isFiniteReading(resources.eventLoopLagMs) ? resources.eventLoopLagMs.toFixed(1) : 'Unavailable',
          unit: isFiniteReading(resources.eventLoopLagMs) ? 'ms' : undefined,
          tone: readingTone(resources.eventLoopLagMs, 100, 200),
        },
        {
          key: 'activeOps',
          label: 'Active operations',
          value: isFiniteReading(resources.activeOperations) ? String(resources.activeOperations) : 'Unavailable',
          tone: isFiniteReading(resources.activeOperations) ? 'default' : 'muted',
        },
      ]
    : [];

  return (
    <UICard
      className={styles.card}
      title={(
        <div className={styles.header}>
          <div className={styles.titleGroup}>
            <span className={styles.title}>Gateway Process Resources</span>
            {stateLabel && (
              <span className={styles.collectionState} title="Resource collection state">
                {stateLabel}
              </span>
            )}
          </div>
          {snapshot && (
            <div className={styles.meta}>
              <span className={styles.instanceId}>{snapshot.instanceId}</span>
              <UIStatusMark tone={healthTone(snapshot.status)} label={snapshot.status} />
            </div>
          )}
        </div>
      )}
    >
      {healthQuery.isLoading ? (
        <UISkeleton active lines={4} />
      ) : !snapshot || !resources ? (
        <UIEmptyState
          className={styles.empty}
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          description="Gateway process resource metrics are unavailable"
        />
      ) : (
        <>
          <UIMetricBand items={metrics} />

          <div className={styles.operationsSection}>
            <h3 className={styles.operationsHeading}>Top Operations</h3>
            {topOperations.length > 0 ? (
              topOperations.map((operation) => (
                <div key={operation.operation} className={styles.operationRow}>
                  <span className={styles.operationName} title={operation.operation}>
                    {operation.operation.replace(/^http\./, '')}
                  </span>
                  <span className={styles.operationStat}>
                    {isFiniteReading(operation.count) ? `${operation.count} req` : 'Unavailable'}
                  </span>
                  <span className={styles.operationStat}>
                    {isFiniteReading(operation.avgDurationMs) ? `${operation.avgDurationMs.toFixed(1)} ms avg` : 'Unavailable'}
                  </span>
                </div>
              ))
            ) : (
              <div className={styles.noSamples}>No operation samples available</div>
            )}
          </div>
        </>
      )}
    </UICard>
  );
}
