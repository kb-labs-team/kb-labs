import type { ServiceObservabilityHealth } from '@kb-labs/core-contracts';
import type {
  StateBrokerStats,
  DevKitHealth,
  PrometheusMetrics,
  SystemEvent,
  LogRecord,
  LogQuery,
  LogQueryResponse,
  AdminAuditLogsQuery,
  AdminAuditLogsResponse,
  AdminAuditExportResponse,
  AdminAuditRelatedResponse,
  LogSummarizeRequest,
  LogSummarizeResponse,
  HistoricalDataPoint,
  HeatmapCell,
  MetricsHistoryQuery,
  MetricsHeatmapQuery,
  Incident,
  IncidentQuery,
  IncidentCreatePayload,
  IncidentsListResponse,
  IncidentDetailResponse,
  IncidentAnalysisResponse,
  StreamConnectionStatus,
} from '../contracts/observability';

/**
 * Observability data source interface
 */
export interface ObservabilityDataSource {
  readonly projectId?: string;
  /**
   * Get State Broker statistics
   */
  getStateBrokerStats(): Promise<StateBrokerStats>;

  /**
   * Get DevKit health snapshot
   */
  getDevKitHealth(): Promise<DevKitHealth>;

  /**
   * Get Prometheus metrics from REST API
   */
  getPrometheusMetrics(): Promise<PrometheusMetrics>;

  /**
   * Get project REST service observability health snapshot (kb.observability/1)
   */
  getProjectRestHealth?(): Promise<ServiceObservabilityHealth>;

  /**
   * Subscribe to system events SSE stream
   * Returns cleanup function
   */
  subscribeToSystemEvents(
    onEvent: (event: SystemEvent) => void,
    onError: (error: Error) => void,
    onStatus?: (status: StreamConnectionStatus) => void,
  ): () => void;

  /**
   * Query logs with filters
   */
  queryLogs(filters: LogQuery): Promise<LogQueryResponse>;

  /**
   * Query platform-wide actor-attributed audit logs via Gateway (/api/v1/admin/logs)
   */
  queryAdminLogs?(filters: AdminAuditLogsQuery): Promise<AdminAuditLogsResponse>;

  /**
   * Export filtered audit logs via Gateway (/api/v1/admin/logs/export)
   */
  exportAdminLogs?(filters: AdminAuditLogsQuery): Promise<AdminAuditExportResponse>;

  /**
   * Fetch correlated technical logs for an audit entry (requires logs:read)
   */
  getAdminLogRelated?(id: string): Promise<AdminAuditRelatedResponse>;

  /**
   * Subscribe to live log stream
   * Returns cleanup function
   */
  subscribeToLogs(
    onLog: (log: LogRecord) => void,
    onError: (error: Error) => void,
    filters?: LogQuery,
    onOpen?: () => void,
    onStatus?: (status: StreamConnectionStatus) => void,
  ): () => void;

  /**
   * Get AI-powered log summarization
   */
  summarizeLogs(request: LogSummarizeRequest): Promise<LogSummarizeResponse>;

  /**
   * Get single log by ID with optional related logs
   */
  getLog(id: string, includeRelated?: boolean): Promise<{ log: LogRecord; related?: LogRecord[] }>;

  /**
   * Get logs related to a specific log (same trace/execution/request)
   */
  getRelatedLogs(id: string): Promise<{ total: number; logs: LogRecord[]; correlationKeys: Record<string, unknown> }>;

  /**
   * Get historical metrics time-series data
   */
  getMetricsHistory(query: MetricsHistoryQuery): Promise<HistoricalDataPoint[]>;

  /**
   * Get metrics heatmap data (7 days × 24 hours)
   */
  getMetricsHeatmap(query: MetricsHeatmapQuery): Promise<HeatmapCell[]>;

  /**
   * Query incident history (DEPRECATED - use listIncidents)
   */
  queryIncidents(query?: IncidentQuery): Promise<Incident[]>;

  /**
   * Create a new incident
   */
  createIncident(payload: IncidentCreatePayload): Promise<Incident>;

  /**
   * Resolve an incident
   */
  resolveIncident(id: string, resolutionNotes?: string): Promise<Incident>;

  /**
   * List incidents with filters and summary stats (NEW)
   */
  listIncidents(query?: IncidentQuery): Promise<IncidentsListResponse>;

  /**
   * Get incident details by ID (NEW)
   */
  getIncident(id: string): Promise<IncidentDetailResponse>;

  /**
   * Analyze incident with AI (NEW)
   */
  analyzeIncident(id: string): Promise<IncidentAnalysisResponse>;

  /**
   * Chat with AI insights
   */
  chatWithInsights(
    question: string,
    context?: {
      includeMetrics?: boolean;
      includeIncidents?: boolean;
      includeHistory?: boolean;
      timeRange?: '1h' | '6h' | '24h' | '7d';
      plugins?: string[];
    }
  ): Promise<{
    answer: string;
    context: string[];
    usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
    };
  }>;
}
