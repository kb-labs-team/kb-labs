import React, { useState } from 'react';
import {
  UIAreaChart,
  UICard,
  UIEmptyState,
  UIErrorState,
  UISegmented,
  UISkeletonChart,
  useChartColors,
} from '@kb-labs/studio-ui-kit';
import { useTheme } from '@kb-labs/studio-hooks';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useMetricsHistory } from '@kb-labs/studio-data-client';
import { mergeMetricHistory } from './activity-timeline-data';
import styles from './ActivityTimelineWidget.module.css';

type TimeRange = '1m' | '5m' | '10m' | '30m';

const TIME_RANGE_CONFIG: Record<TimeRange, { label: string }> = {
  '1m': { label: '1 min' },
  '5m': { label: '5 min' },
  '10m': { label: '10 min' },
  '30m': { label: '30 min' },
};

export function ActivityTimelineWidget() {
  const sources = useDataSources();
  const palette = useChartColors();
  const { mode } = useTheme();
  const [timeRange, setTimeRange] = useState<TimeRange>('10m');

  const requestsColor = palette.getColor(0);
  const errorsColor = 'var(--error-text)';
  const colorMap: Record<string, string> = {
    Requests: requestsColor,
    Errors: errorsColor,
  };

  const requestsQuery = useMetricsHistory(sources.observability, {
    metric: 'requests',
    range: timeRange,
    interval: '5s',
  });

  const errorsQuery = useMetricsHistory(sources.observability, {
    metric: 'errors',
    range: timeRange,
    interval: '5s',
  });

  const chartData = React.useMemo(() => {
    if (!Array.isArray(requestsQuery.data) || !Array.isArray(errorsQuery.data)) { return []; }
    return mergeMetricHistory(requestsQuery.data, errorsQuery.data);
  }, [requestsQuery.data, errorsQuery.data]);

  const currentRequests = Array.isArray(requestsQuery.data)
    ? requestsQuery.data[requestsQuery.data.length - 1]?.value
    : undefined;
  const currentErrors = Array.isArray(errorsQuery.data)
    ? errorsQuery.data[errorsQuery.data.length - 1]?.value
    : undefined;

  const visibleXTicks = React.useMemo(() => {
    const n = chartData.length;
    if (n <= 5) { return new Set(chartData.map((p) => p.time)); }
    const ticks = new Set<string>();
    for (let i = 0; i < 5; i += 1) {
      const idx = Math.round((i * (n - 1)) / 4);
      const item = chartData[idx];
      if (item) { ticks.add(item.time); }
    }
    return ticks;
  }, [chartData]);

  const config = {
    xField: 'time',
    yField: 'value',
    colorField: 'type',
    height: 250,
    axis: {
      x: {
        labelAutoRotate: false,
        tick: false,
        labelFormatter: (v: string) => {
          if (!visibleXTicks.has(v)) { return ''; }
          return typeof v === 'string' && v.length >= 8 ? v.slice(0, 5) : v;
        },
      },
      y: {
        label: {
          formatter: (v: string) => {
            const num = Number(v);
            if (num >= 1000) { return `${(num / 1000).toFixed(1)}K`; }
            return num.toLocaleString();
          },
        },
      },
    },
    legend: false,
    tooltip: {
      title: (d: { time: string }) => d.time,
      items: [
        (d: { type: string; value?: number }) => ({
          name: d.type,
          value: d.value === undefined || !Number.isFinite(d.value) ? 'Unavailable' : d.value.toLocaleString(),
          color: colorMap[d.type],
        }),
      ],
    },
  };

  const multiSeriesData = chartData.flatMap((point) => [
    ...(point.Requests === undefined ? [] : [{ time: point.time, type: 'Requests', value: point.Requests }]),
    ...(point.Errors === undefined ? [] : [{ time: point.time, type: 'Errors', value: point.Errors }]),
  ]);

  const isLoading = requestsQuery.isLoading || errorsQuery.isLoading;
  const hasError = requestsQuery.isError || errorsQuery.isError;

  return (
    <UICard
      className={styles.card}
      title={(
        <div className={styles.header}>
          <span className={styles.title}>Project REST Request History</span>
          <UISegmented
            options={Object.entries(TIME_RANGE_CONFIG).map(([key, cfg]) => ({
              label: cfg.label,
              value: key,
            }))}
            value={timeRange}
            onChange={(value) => setTimeRange(value as TimeRange)}
            size="small"
          />
        </div>
      )}
    >
      {isLoading ? (
        <UISkeletonChart height={250} series={2} label="Loading request metrics" />
      ) : hasError ? (
        <div className={styles.placeholder}>
          <UIErrorState
            title="Failed to load metrics"
            description="Project request history could not be fetched."
            showRetry
            retryText="Retry"
            onRetry={() => {
              void requestsQuery.refetch();
              void errorsQuery.refetch();
            }}
          />
        </div>
      ) : chartData.length > 0 ? (
        <div>
          <div className={styles.legend}>
            <span className={styles.legendItem}>
              <span className={styles.swatch} style={{ backgroundColor: requestsColor }} aria-hidden="true" />
              Requests (cumulative {currentRequests?.toLocaleString() ?? 'unavailable'})
            </span>
            <span className={styles.legendItem}>
              <span className={styles.swatch} style={{ backgroundColor: errorsColor }} aria-hidden="true" />
              Errors (cumulative {currentErrors?.toLocaleString() ?? 'unavailable'})
            </span>
          </div>
          <UIAreaChart {...config} colors={[requestsColor, errorsColor]} data={multiSeriesData} />
        </div>
      ) : (
        <div className={styles.placeholder}>
          <UIEmptyState
            image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
            description="No data available"
          />
        </div>
      )}
    </UICard>
  );
}
