import type { HistoricalDataPoint } from '@kb-labs/studio-data-client';

export interface ActivityTimelinePoint {
  timestamp: number;
  time: string;
  Requests?: number;
  Errors?: number;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function mergeMetricHistory(
  requests: HistoricalDataPoint[],
  errors: HistoricalDataPoint[],
): ActivityTimelinePoint[] {
  const data = new Map<number, ActivityTimelinePoint>();

  for (const point of requests) {
    if (!Number.isFinite(point.timestamp) || !Number.isFinite(point.value)) {continue;}
    data.set(point.timestamp, {
      timestamp: point.timestamp,
      time: formatTime(point.timestamp),
      Requests: point.value,
    });
  }

  for (const point of errors) {
    if (!Number.isFinite(point.timestamp) || !Number.isFinite(point.value)) {continue;}
    const existing = data.get(point.timestamp);
    data.set(point.timestamp, {
      timestamp: point.timestamp,
      time: formatTime(point.timestamp),
      ...(existing?.Requests === undefined ? {} : { Requests: existing.Requests }),
      Errors: point.value,
    });
  }

  return Array.from(data.values()).sort((left, right) => left.timestamp - right.timestamp);
}
