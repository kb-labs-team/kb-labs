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
  const [timeRange, setTimeRange] = useState<TimeRange>('10m');

  const colorMap = palette.mapColors([{ type: 'Requests' }, { type: 'Errors' }], 'type');
  const requestsColor = colorMap['Requests'];
  const errorsColor = colorMap['Errors'];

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
    if (!requestsQuery.data || !errorsQuery.data) { return []; }
    return mergeMetricHistory(requestsQuery.data, errorsQuery.data);
  }, [requestsQuery.data, errorsQuery.data]);

  const currentRequests = requestsQuery.data?.[requestsQuery.data.length - 1]?.value;
  const currentErrors = errorsQuery.data?.[errorsQuery.data.length - 1]?.value;

  const config = {
    xField: 'time',
    yField: 'value',
    colorField: 'type',
    height: 250,
    axis: {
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
          <UIAreaChart {...config} data={multiSeriesData} />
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
