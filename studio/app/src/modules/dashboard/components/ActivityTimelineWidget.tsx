import React, { useState } from 'react';
import { UICard, UISegmented, UISkeletonChart } from '@kb-labs/studio-ui-kit';
import { UIAreaChart, useChartColors } from '@kb-labs/studio-ui-kit';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useMetricsHistory } from '@kb-labs/studio-data-client';
import { mergeMetricHistory } from './activity-timeline-data';

type TimeRange = '1m' | '5m' | '10m' | '30m';

const TIME_RANGE_CONFIG = {
  '1m': { label: '1 min' },
  '5m': { label: '5 min' },
  '10m': { label: '10 min' },
  '30m': { label: '30 min' },
};

export function ActivityTimelineWidget() {
  const sources = useDataSources();
  const palette = useChartColors();
  const [timeRange, setTimeRange] = useState<TimeRange>('10m');

  // Get colors from palette for legend
  const colorMap = palette.mapColors([{ type: 'Requests' }, { type: 'Errors' }], 'type');
  const requestsColor = colorMap['Requests'];
  const errorsColor = colorMap['Errors'];

  // Fetch requests and errors history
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

  // The collector stores cumulative counters. Keep timestamps that appear in
  // either series, but leave a missing series value absent instead of inventing 0.
  const chartData = React.useMemo(() => {
    if (!requestsQuery.data || !errorsQuery.data) {return [];}
    return mergeMetricHistory(requestsQuery.data, errorsQuery.data);
  }, [requestsQuery.data, errorsQuery.data]);

  // Current values for legend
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
            if (num >= 1000) {return `${(num / 1000).toFixed(1)}K`;}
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

  // Transform to multi-series format
  const multiSeriesData = chartData.flatMap(point => [
    ...(point.Requests === undefined ? [] : [{ time: point.time, type: 'Requests', value: point.Requests }]),
    ...(point.Errors === undefined ? [] : [{ time: point.time, type: 'Errors', value: point.Errors }]),
  ]);

  const isLoading = requestsQuery.isLoading || errorsQuery.isLoading;
  const hasError = requestsQuery.isError || errorsQuery.isError;

  return (
    <UICard
      title={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <span>Project REST Request History</span>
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
      }
    >
      {isLoading ? (
        <UISkeletonChart height={250} series={2} label="Loading request metrics" />
      ) : hasError ? (
        <div style={{
          height: 250,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--error)',
        }}>
          Failed to load metrics
        </div>
      ) : chartData.length > 0 ? (
        <div>
          {/* Custom Legend */}
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12, gap: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{
                display: 'inline-block',
                width: 10,
                height: 10,
                borderRadius: '50%',
                backgroundColor: requestsColor,
              }} />
              <span style={{ fontSize: 13, fontWeight: 500 }}>
                Requests (cumulative {currentRequests?.toLocaleString() ?? 'unavailable'})
              </span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{
                display: 'inline-block',
                width: 10,
                height: 10,
                borderRadius: '50%',
                backgroundColor: errorsColor,
              }} />
              <span style={{ fontSize: 13, fontWeight: 500 }}>
                Errors (cumulative {currentErrors?.toLocaleString() ?? 'unavailable'})
              </span>
            </div>
          </div>
          <UIAreaChart {...config} data={multiSeriesData} />
        </div>
      ) : (
        <div style={{
          height: 250,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'var(--text-tertiary)',
        }}>
          No data available
        </div>
      )}
    </UICard>
  );
}
