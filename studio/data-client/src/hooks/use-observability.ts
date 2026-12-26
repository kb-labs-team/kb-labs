/**
 * @module @kb-labs/studio-data-client/hooks/use-observability
 * React Query hooks for observability data
 */

import { useQuery } from '@tanstack/react-query';
import { useState, useEffect, useCallback } from 'react';
import type { ObservabilityDataSource } from '../sources/observability-source';
import type {
  SystemEvent,
  LogRecord,
  LogQuery,
  MetricsHistoryQuery,
  MetricsHeatmapQuery,
  IncidentQuery,
  StreamConnectionStatus,
} from '../contracts/observability';

/**
 * Hook to fetch State Broker statistics
 *
 * Auto-refreshes every 5 seconds to show real-time cache metrics
 */
export function useStateBrokerStats(source: ObservabilityDataSource) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'state-broker'],
    queryFn: () => source.getStateBrokerStats(),
    refetchInterval: 5000, // Auto-refresh every 5s for real-time updates
    staleTime: 3000, // Consider data stale after 3s
    retry: 2, // Retry failed requests twice
  });
}

/**
 * Hook to fetch DevKit health snapshot
 *
 * Caches for 1 minute as DevKit health doesn't change frequently
 */
export function useDevKitHealth(source: ObservabilityDataSource) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'devkit'],
    queryFn: () => source.getDevKitHealth(),
    staleTime: 60000, // Cache for 1 minute
    gcTime: 300000, // Keep in cache for 5 minutes (React Query v5)
    retry: 1, // DevKit can be slow, only retry once
  });
}

/**
 * Hook to fetch Prometheus metrics from REST API
 *
 * Auto-refreshes every 10 seconds to show near real-time metrics
 */
export function usePrometheusMetrics(source: ObservabilityDataSource) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'prometheus-metrics'],
    queryFn: () => source.getPrometheusMetrics(),
    refetchInterval: 10000, // Auto-refresh every 10s
    staleTime: 8000, // Consider data stale after 8s
    retry: 2, // Retry failed requests twice
  });
}

/**
 * Hook to fetch project REST kb.observability/1 health snapshot
 */
export function useProjectRestHealth(source: ObservabilityDataSource) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'project-rest-health'],
    queryFn: () => {
      if (!source.getProjectRestHealth) {
        return Promise.resolve(null);
      }
      return source.getProjectRestHealth();
    },
    enabled: Boolean(source.projectId && source.getProjectRestHealth),
    refetchInterval: 10000,
    staleTime: 8000,
    retry: 1,
  });
}

/**
 * Hook to connect to system events SSE stream
 *
 * Uses ObservabilityDataSource to subscribe to real-time system events
 */
export function useSystemEvents(source: ObservabilityDataSource) {
  const [events, setEvents] = useState<SystemEvent[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<StreamConnectionStatus>('connecting');
  const [error, setError] = useState<Error | null>(null);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  useEffect(() => {
    setConnectionStatus('connecting');
    setError(null);

    const cleanup = source.subscribeToSystemEvents(
      (event) => {
        setConnectionStatus('connected');
        setError(null);
        setEvents((prev) => [event, ...prev].slice(0, 100)); // Keep last 100 events
      },
      (err) => {
        setError(err);
      },
      (status) => {
        setConnectionStatus(status);
        if (status === 'connected') {
          setError(null);
        }
      },
    );

    return () => {
      cleanup();
      setConnectionStatus('closed');
    };
  }, [source, reconnectSeq]);

  const reconnect = useCallback(() => {
    setReconnectSeq((prev) => prev + 1);
  }, []);

  const clearEvents = useCallback(() => {
    setEvents([]);
  }, []);

  return {
    events,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
    error,
    reconnect,
    clearEvents,
  };
}

/**
 * Hook to connect to live log stream
 *
 * Uses ObservabilityDataSource to subscribe to real-time logs
 *
 * @param source - Observability data source
 * @param filters - Optional log filters
 */
export function useLogStream(source: ObservabilityDataSource, filters?: LogQuery, enabled = true) {
  const [logs, setLogs] = useState<LogRecord[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<StreamConnectionStatus>(enabled ? 'connecting' : 'closed');
  const [error, setError] = useState<Error | null>(null);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setConnectionStatus('closed');
      return;
    }
    setLogs([]);
    setConnectionStatus('connecting');
    setError(null);

    const cleanup = source.subscribeToLogs(
      (log) => {
        setConnectionStatus('connected');
        setError(null);
        // Add log to beginning (most recent first), deduplicating by id
        setLogs((prev) => {
          if (log.id && prev.some((item) => item.id === log.id)) {
            return prev;
          }
          return [log, ...prev].slice(0, 500);
        });
      },
      (err) => {
        setError(err);
      },
      filters,
      () => {
        setConnectionStatus('connected');
        setError(null);
      },
      (status) => {
        setConnectionStatus(status);
        if (status === 'connected') {
          setError(null);
        }
      },
    );

    return () => {
      cleanup();
      setConnectionStatus('closed');
    };
  }, [source, filters, enabled, reconnectSeq]);

  const clearLogs = useCallback(() => setLogs([]), []);
  const reconnect = useCallback(() => setReconnectSeq((prev) => prev + 1), []);

  return {
    logs,
    isConnected: connectionStatus === 'connected',
    connectionStatus,
    error,
    clearLogs,
    reconnect,
  };
}

/**
 * Hook to fetch historical metrics time-series data
 *
 * Auto-refreshes every 5 seconds for near real-time charts
 */
export function useMetricsHistory(source: ObservabilityDataSource, query: MetricsHistoryQuery) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'metrics-history', query.metric, query.range, query.interval],
    queryFn: () => source.getMetricsHistory(query),
    refetchInterval: 5000, // Auto-refresh every 5s
    staleTime: 3000, // Consider data stale after 3s
    retry: 2,
  });
}

/**
 * Hook to fetch metrics heatmap data
 *
 * Caches for 1 minute as heatmap data changes slowly
 */
export function useMetricsHeatmap(source: ObservabilityDataSource, query: MetricsHeatmapQuery) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'metrics-heatmap', query.metric, query.days],
    queryFn: () => source.getMetricsHeatmap(query),
    staleTime: 60000, // Cache for 1 minute
    gcTime: 300000, // Keep in cache for 5 minutes
    retry: 2,
  });
}

/**
 * Hook to query incident history
 *
 * Auto-refreshes every 30 seconds to show new incidents
 */
export function useIncidents(source: ObservabilityDataSource, query?: IncidentQuery) {
  return useQuery({
    queryKey: ['observability', source.projectId, 'incidents', query],
    queryFn: () => source.queryIncidents(query),
    refetchInterval: 30000, // Auto-refresh every 30s
    staleTime: 20000, // Consider data stale after 20s
    retry: 2,
  });
}
