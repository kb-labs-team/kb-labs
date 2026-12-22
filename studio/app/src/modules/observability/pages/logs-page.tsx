import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIBadge,
  UIButton,
  UICard,
  UICheckbox,
  UICol,
  UIDescriptions,
  UIDescriptionsItem,
  UIDivider,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIIcon,
  UIInput,
  UIInputTextArea,
  UIList,
  UIListItem,
  UIMessage,
  UIModal,
  UIPage,
  UIPageHeader,
  UIRangePicker,
  UIRow,
  UISegmented,
  UISelect,
  UISkeleton,
  UISpace,
  UITag,
  UITypographyParagraph,
  UITypographyText,
} from '@kb-labs/studio-ui-kit';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLogStream, usePluginsRegistry } from '@kb-labs/studio-data-client';
import type { LogRecord, LogSummarizeResponse } from '@kb-labs/studio-data-client';
import type { Dayjs } from 'dayjs';
import dayjs from 'dayjs';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useProjectContext } from '../../../providers/project-context-provider';
import { LogRow } from '../components/LogRow';
import { LogInspectorDrawer, type LogFilterKey } from '../components/LogInspectorDrawer';
import { resolveLogTimeRange, TIME_RANGES } from '../log-time-range';
import styles from './logs-page.module.css';

const LEVEL_OPTIONS = [
  { label: 'Trace', value: 'trace' },
  { label: 'Debug', value: 'debug' },
  { label: 'Info', value: 'info' },
  { label: 'Warn', value: 'warn' },
  { label: 'Error', value: 'error' },
  { label: 'Fatal', value: 'fatal' },
];

const QUESTION_TEMPLATES = [
  { label: 'What happened?', value: 'What happened in these logs?' },
  { label: 'Show errors', value: 'What errors occurred and what caused them?' },
  { label: 'Find patterns', value: 'Are there any patterns or repeated issues?' },
  { label: 'Performance issues', value: 'Are there any performance or latency issues?' },
  { label: 'Timeline', value: 'Give me a timeline of key events' },
  { label: 'Root cause', value: 'What is the root cause of the errors?' },
];

function getLogTraceId(log: LogRecord): string | undefined {
  const val = log.traceId ?? log.trace;
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function getLogServiceId(log: LogRecord): string | undefined {
  const val = log.serviceId;
  return typeof val === 'string' && val.length > 0 ? val : undefined;
}

function groupLogsByField(
  logs: LogRecord[],
  picker: (log: LogRecord) => string | undefined,
): Map<string, LogRecord[]> {
  const groups = new Map<string, LogRecord[]>();
  for (const log of logs) {
    const key = picker(log) ?? 'unknown';
    const existing = groups.get(key);
    if (existing) {
      existing.push(log);
    } else {
      groups.set(key, [log]);
    }
  }
  return groups;
}

function calculateLogStats(logs: LogRecord[]) {
  const stats = {
    total: logs.length,
    errorCount: 0,
    warningCount: 0,
    uniqueTraces: new Set<string>(),
    uniqueExecutions: new Set<string>(),
  };

  for (const log of logs) {
    if (log.level === 'error' || log.level === 'fatal') stats.errorCount++;
    if (log.level === 'warn') stats.warningCount++;
    const traceId = getLogTraceId(log);
    if (traceId) stats.uniqueTraces.add(traceId);
    if (log.executionId) stats.uniqueExecutions.add(log.executionId);
  }

  return stats;
}

function levelsToPreset(levels: string[]): 'all' | 'warn' | 'error' | 'custom' {
  if (levels.length === 0) return 'all';
  const sorted = [...levels].sort().join(',');
  if (sorted === 'error,fatal,warn') return 'warn';
  if (sorted === 'error,fatal') return 'error';
  return 'custom';
}

export function LogsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const { projectId: selectedProjectId, setProjectId } = useProjectContext();
  const sources = useDataSources();
  const registryQuery = usePluginsRegistry(sources.plugins);

  const requestedProjectId = searchParams.get('projectId');
  const appliedRequestedProjectId = useRef<string | null>(null);

  const viewMode: 'live' | 'history' = searchParams.get('mode') === 'live' ? 'live' : 'history';
  const selectedLevels = useMemo(
    () => (searchParams.get('level') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    [searchParams],
  );
  const pluginFilter = searchParams.get('plugin');
  const serviceFilter = searchParams.get('service');
  const traceIdFilter = searchParams.get('traceId');
  const requestIdFilter = searchParams.get('requestId');
  const runIdFilter = searchParams.get('runId');
  const executionIdFilter = searchParams.get('executionId');
  const reasonCodeFilter = searchParams.get('reasonCode');
  const timeRange = searchParams.get('range') ?? (runIdFilter ? 'all' : '15m');
  const urlSearch = searchParams.get('search') ?? '';

  const [searchInput, setSearchInput] = useState(urlSearch);
  const [customTimeRange, setCustomTimeRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [groupBy, setGroupBy] = useState<'none' | 'trace' | 'execution' | 'plugin'>('none');
  const [inspectedLog, setInspectedLog] = useState<LogRecord | null>(null);

  const updateParams = React.useCallback(
    (patch: Record<string, string | null | undefined>) => {
      const next = new URLSearchParams(searchParams);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined || value === '') {
          next.delete(key);
        } else {
          next.set(key, value);
        }
      }
      setSearchParams(next, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  // Keep search input synced when URL changes externally (e.g. drill-down from Metrics)
  useEffect(() => {
    setSearchInput(urlSearch);
  }, [urlSearch]);

  // Debounce search updates written into URL (250ms)
  useEffect(() => {
    if (searchInput === urlSearch) return;
    const handle = setTimeout(() => {
      updateParams({ search: searchInput.trim() || null });
    }, 250);
    return () => clearTimeout(handle);
  }, [searchInput, urlSearch, updateParams]);

  useEffect(() => {
    if (requestedProjectId && appliedRequestedProjectId.current !== requestedProjectId) {
      appliedRequestedProjectId.current = requestedProjectId;
      setProjectId(requestedProjectId);
    } else if (!requestedProjectId) {
      appliedRequestedProjectId.current = null;
    }
  }, [requestedProjectId, setProjectId]);

  const streamFilters = useMemo(
    () =>
      runIdFilter || executionIdFilter
        ? { runId: runIdFilter ?? undefined, executionId: executionIdFilter ?? undefined }
        : undefined,
    [runIdFilter, executionIdFilter],
  );
  const { logs: streamLogs, isConnected, error: streamError, clearLogs } = useLogStream(
    sources.observability,
    streamFilters,
    Boolean(selectedProjectId) && viewMode === 'live',
  );

  const [historyRefreshToken, setHistoryRefreshToken] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPageSize, setHistoryPageSize] = useState(50);
  const [historyLogs, setHistoryLogs] = useState<LogRecord[]>([]);
  const [historyProjectId, setHistoryProjectId] = useState<string | null>(null);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<Error | null>(null);
  const [historySource, setHistorySource] = useState<string | undefined>(undefined);
  const [historyStats, setHistoryStats] = useState<{ persistence?: { totalLogs?: number } } | null>(null);

  const [isPaused, setIsPaused] = useState(false);
  const [frozenLogs, setFrozenLogs] = useState<LogRecord[]>([]);

  useEffect(() => {
    if (!isPaused) {
      setFrozenLogs(streamLogs);
    }
  }, [streamLogs, isPaused]);

  // AI Summarize Modal state
  const [summarizeModalOpen, setSummarizeModalOpen] = useState(false);
  const [customQuestion, setCustomQuestion] = useState('');
  const [includeContext, setIncludeContext] = useState({
    errors: true,
    warnings: true,
    info: false,
    metadata: true,
    stackTraces: true,
  });
  const [summarizing, setSummarizing] = useState(false);
  const [summaryResult, setSummaryResult] = useState<LogSummarizeResponse | null>(null);

  const levelParam = selectedLevels.join(',');

  useEffect(() => {
    if (viewMode !== 'history' || !selectedProjectId) return;
    setHistoryPage(1);
  }, [
    viewMode,
    levelParam,
    pluginFilter,
    serviceFilter,
    traceIdFilter,
    requestIdFilter,
    runIdFilter,
    executionIdFilter,
    reasonCodeFilter,
    timeRange,
    customTimeRange,
    urlSearch,
    selectedProjectId,
  ]);

  useEffect(() => {
    if (viewMode !== 'history' || !selectedProjectId) return;

    let cancelled = false;
    const requestProjectId = selectedProjectId;

    const fetchHistory = async () => {
      setHistoryLoading(true);
      setHistoryError(null);

      try {
        const query: Record<string, string | number> = {
          limit: historyPageSize,
          offset: (historyPage - 1) * historyPageSize,
        };
        if (levelParam) query.level = levelParam;
        if (pluginFilter) query.plugin = pluginFilter;
        if (serviceFilter) query.service = serviceFilter;
        if (traceIdFilter) query.traceId = traceIdFilter;
        if (requestIdFilter) query.requestId = requestIdFilter;
        if (runIdFilter) query.runId = runIdFilter;
        if (executionIdFilter) query.executionId = executionIdFilter;
        if (reasonCodeFilter) query.reasonCode = reasonCodeFilter;
        if (urlSearch.trim()) query.search = urlSearch.trim();

        const selectedTimeRange = resolveLogTimeRange(timeRange, customTimeRange);
        if (selectedTimeRange) {
          query.from = selectedTimeRange.from;
          query.to = selectedTimeRange.to;
        }

        const result = (await sources.observability.queryLogs(query)) as unknown as {
          logs?: LogRecord[];
          total?: number;
          source?: string;
          stats?: { persistence?: { totalLogs?: number } };
          data?: {
            logs?: LogRecord[];
            total?: number;
            source?: string;
            stats?: { persistence?: { totalLogs?: number } };
          };
        };
        const data = result?.logs ? result : result?.data ?? {};
        if (cancelled) return;

        const nextLogs = Array.isArray(data.logs) ? data.logs : [];
        setHistoryProjectId(requestProjectId);
        setHistoryLogs(nextLogs);
        setHistoryTotal(typeof data.total === 'number' ? data.total : nextLogs.length);
        setHistorySource(typeof data.source === 'string' ? data.source : undefined);
        setHistoryStats(data.stats ?? null);
      } catch (err: unknown) {
        if (cancelled) return;
        setHistoryError(err instanceof Error ? err : new Error(String(err)));
        setHistoryLogs([]);
        setHistoryTotal(0);
      } finally {
        if (!cancelled) setHistoryLoading(false);
      }
    };

    void fetchHistory();
    return () => {
      cancelled = true;
    };
  }, [
    viewMode,
    historyPage,
    historyPageSize,
    levelParam,
    pluginFilter,
    serviceFilter,
    traceIdFilter,
    requestIdFilter,
    runIdFilter,
    executionIdFilter,
    reasonCodeFilter,
    timeRange,
    customTimeRange,
    urlSearch,
    historyRefreshToken,
    sources.observability,
    selectedProjectId,
  ]);

  const rawLogs = viewMode === 'history'
    ? (historyProjectId === selectedProjectId ? historyLogs : [])
    : (isPaused ? frozenLogs : streamLogs);

  const filteredLogs = useMemo(() => {
    if (viewMode === 'history') return rawLogs;
    let filtered = [...rawLogs];
    if (selectedLevels.length > 0) {
      const set = new Set(selectedLevels);
      filtered = filtered.filter((log) => set.has(log.level));
    }
    if (pluginFilter) filtered = filtered.filter((log) => log.plugin === pluginFilter);
    if (serviceFilter) filtered = filtered.filter((log) => getLogServiceId(log) === serviceFilter);
    if (traceIdFilter) filtered = filtered.filter((log) => getLogTraceId(log) === traceIdFilter);
    if (requestIdFilter) filtered = filtered.filter((log) => log.requestId === requestIdFilter);
    if (runIdFilter) filtered = filtered.filter((log) => log.runId === runIdFilter);
    if (executionIdFilter) filtered = filtered.filter((log) => log.executionId === executionIdFilter);
    if (reasonCodeFilter) filtered = filtered.filter((log) => log.reasonCode === reasonCodeFilter);

    if (timeRange === 'custom') {
      if (customTimeRange) {
        const [start, end] = customTimeRange;
        filtered = filtered.filter((log) => {
          const t = dayjs(log.time);
          return t.isAfter(start) && t.isBefore(end);
        });
      }
    } else if (timeRange !== 'all') {
      const mins = TIME_RANGES[timeRange as keyof typeof TIME_RANGES]?.minutes ?? 15;
      const cutoff = Date.now() - mins * 60 * 1000;
      filtered = filtered.filter((log) => new Date(log.time).getTime() >= cutoff);
    }

    if (urlSearch.trim()) {
      const q = urlSearch.trim().toLowerCase();
      filtered = filtered.filter((log) =>
        [
          String(log.msg ?? ''),
          String(log.plugin ?? ''),
          String(log.serviceId ?? ''),
          String(log.reasonCode ?? ''),
          getLogTraceId(log) ?? '',
          String(log.executionId ?? ''),
        ]
          .join(' ')
          .toLowerCase()
          .includes(q),
      );
    }

    return filtered;
  }, [
    rawLogs,
    viewMode,
    selectedLevels,
    pluginFilter,
    serviceFilter,
    traceIdFilter,
    requestIdFilter,
    runIdFilter,
    executionIdFilter,
    reasonCodeFilter,
    timeRange,
    customTimeRange,
    urlSearch,
  ]);

  const stats = useMemo(() => calculateLogStats(filteredLogs), [filteredLogs]);

  const pluginOptions = useMemo(() => {
    const names = new Set<string>();
    for (const log of [...streamLogs, ...historyLogs]) {
      if (log.plugin) names.add(log.plugin);
    }
    for (const entry of registryQuery.data?.manifests ?? []) {
      const entryAny = entry as { pluginId?: string; id?: string; manifest?: { id?: string } };
      if (entryAny.pluginId) names.add(entryAny.pluginId);
      if (entryAny.manifest?.id) names.add(entryAny.manifest.id);
    }
    return Array.from(names).sort().map((p) => ({ label: p, value: p }));
  }, [streamLogs, historyLogs, registryQuery.data]);

  const serviceOptions = useMemo(() => {
    const names = new Set<string>();
    for (const log of [...streamLogs, ...historyLogs]) {
      const svc = getLogServiceId(log);
      if (svc) names.add(svc);
    }
    return Array.from(names).sort().map((s) => ({ label: s, value: s }));
  }, [streamLogs, historyLogs]);

  const activeChips = useMemo(() => {
    const chips: Array<{ key: string; label: string }> = [];
    if (levelParam) chips.push({ key: 'level', label: `level: ${levelParam}` });
    if (serviceFilter) chips.push({ key: 'service', label: `service: ${serviceFilter}` });
    if (pluginFilter) chips.push({ key: 'plugin', label: `plugin: ${pluginFilter}` });
    if (traceIdFilter) chips.push({ key: 'traceId', label: `traceId: ${traceIdFilter}` });
    if (requestIdFilter) chips.push({ key: 'requestId', label: `requestId: ${requestIdFilter}` });
    if (runIdFilter) chips.push({ key: 'runId', label: `runId: ${runIdFilter}` });
    if (executionIdFilter) chips.push({ key: 'executionId', label: `executionId: ${executionIdFilter}` });
    if (reasonCodeFilter) chips.push({ key: 'reasonCode', label: `reasonCode: ${reasonCodeFilter}` });
    return chips;
  }, [
    levelParam,
    serviceFilter,
    pluginFilter,
    traceIdFilter,
    requestIdFilter,
    runIdFilter,
    executionIdFilter,
    reasonCodeFilter,
  ]);

  const clearAllFilters = () => {
    setSearchInput('');
    updateParams({
      level: null,
      service: null,
      plugin: null,
      traceId: null,
      requestId: null,
      runId: null,
      executionId: null,
      reasonCode: null,
      search: null,
    });
  };

  const handleApplyInspectorFilter = (key: LogFilterKey, value: string) => {
    updateParams({ [key]: value });
  };

  const groupedLogs = useMemo(() => {
    if (groupBy === 'none') return null;
    if (groupBy === 'trace') return groupLogsByField(filteredLogs, getLogTraceId);
    if (groupBy === 'execution') return groupLogsByField(filteredLogs, (l) => l.executionId);
    return groupLogsByField(filteredLogs, (l) => l.plugin);
  }, [filteredLogs, groupBy]);

  const handleSummarize = async () => {
    setSummarizing(true);
    setSummaryResult(null);
    try {
      const result = await sources.observability.summarizeLogs({
        question: customQuestion,
        includeContext,
        timeRange: resolveLogTimeRange(timeRange, customTimeRange),
        filters: {
          level: levelParam || undefined,
          plugin: pluginFilter || undefined,
          runId: runIdFilter || undefined,
          traceId: traceIdFilter || undefined,
          executionId: executionIdFilter || undefined,
        },
        groupBy: groupBy !== 'none' ? groupBy : undefined,
      });
      setSummaryResult(result);
    } catch (err: unknown) {
      UIMessage.error('Failed to generate summary: ' + (err instanceof Error ? err.message : String(err)));
    } finally {
      setSummarizing(false);
    }
  };

  const severityPreset = levelsToPreset(selectedLevels);

  return (
    <UIPage>
      <UIPageHeader
        title="Logs"
        description="Structured platform logs and live stream"
        actions={
          <div className={styles.headerActions}>
            <UISegmented
              value={viewMode}
              onChange={(value) => updateParams({ mode: value === 'live' ? 'live' : null })}
              options={[
                { label: 'History', value: 'history' },
                { label: 'Live', value: 'live' },
              ]}
            />
            <UIButton
              variant="primary"
              icon={<UIIcon name="RobotOutlined" />}
              onClick={() => {
                setSummarizeModalOpen(true);
                setSummaryResult(null);
                setCustomQuestion('');
              }}
              disabled={filteredLogs.length === 0}
            >
              AI Summarize
            </UIButton>
          </div>
        }
      />

      <div className={styles.stack}>
        {!isConnected && !streamError && viewMode === 'live' && (
          <UIAlert
            message="Connecting to live log stream..."
            variant="info"
            showIcon
            icon={<UIIcon name="SyncOutlined" spin />}
          />
        )}

        {streamError && viewMode === 'live' && (
          <UIErrorState
            layout="panel"
            title="Live log stream unavailable"
            description={streamError.message}
          />
        )}

        {viewMode === 'history' && historyError && (
          <UIErrorState
            layout="panel"
            title="Observability logs unavailable"
            description={historyError.message}
            onRetry={() => setHistoryRefreshToken((v) => v + 1)}
          />
        )}

        <UIFilterBar
          activeFilterCount={
            (selectedLevels.length > 0 ? 1 : 0) +
            (serviceFilter ? 1 : 0) +
            (pluginFilter ? 1 : 0) +
            (timeRange !== (runIdFilter ? 'all' : '15m') ? 1 : 0) +
            (groupBy !== 'none' ? 1 : 0)
          }
          onReset={() => {
            clearAllFilters();
            setGroupBy('none');
          }}
          primary={
            <>
              <UISegmented
                value={severityPreset}
                onChange={(value) => {
                  if (value === 'all') updateParams({ level: null });
                  else if (value === 'warn') updateParams({ level: 'warn,error,fatal' });
                  else if (value === 'error') updateParams({ level: 'error,fatal' });
                }}
                options={[
                  { label: 'All', value: 'all' },
                  { label: 'Warn+', value: 'warn' },
                  { label: 'Errors', value: 'error' },
                ]}
              />
              <UIInput
                value={searchInput}
                onChange={(value: string) => setSearchInput(value)}
                placeholder={viewMode === 'history' ? 'Search history…' : 'Search live logs…'}
                allowClear
                prefix={<UIIcon name="SearchOutlined" style={{ color: 'var(--text-tertiary)' }} />}
                className={styles.searchInput}
              />
            </>
          }
          secondary={
            <>
              <UISelect
                mode="multiple"
                style={{ width: '100%', minWidth: 118 }}
                placeholder="Levels"
                allowClear
                maxTagCount="responsive"
                value={selectedLevels}
                onChange={(values) => updateParams({ level: Array.isArray(values) && values.length ? values.join(',') : null })}
                options={LEVEL_OPTIONS}
              />
              <UISelect
                style={{ width: '100%', minWidth: 132 }}
                placeholder="Service"
                allowClear
                value={serviceFilter ?? undefined}
                onChange={(v) => updateParams({ service: (v as string) || null })}
                options={serviceOptions}
              />
              <UISelect
                style={{ width: '100%', minWidth: 140 }}
                placeholder="Plugin"
                allowClear
                showSearch
                value={pluginFilter ?? undefined}
                onChange={(v) => updateParams({ plugin: (v as string) || null })}
                options={pluginOptions}
              />
              <UISelect
                style={{ width: '100%', minWidth: 118 }}
                value={timeRange}
                onChange={(v) => updateParams({ range: (v as string) || null })}
                options={Object.entries(TIME_RANGES).map(([key, { label }]) => ({ label, value: key }))}
              />
              <UISelect
                style={{ width: '100%', minWidth: 124 }}
                value={groupBy}
                onChange={(v) => setGroupBy(v as 'none' | 'trace' | 'plugin' | 'execution')}
                options={[
                  { label: 'No group', value: 'none' },
                  { label: 'Trace ID', value: 'trace' },
                  { label: 'Execution', value: 'execution' },
                  { label: 'Plugin', value: 'plugin' },
                ]}
              />
            </>
          }
        />

        {timeRange === 'custom' && (
          <UIRangePicker
            showTime
            style={{ width: 340 }}
            onChange={(dates) => setCustomTimeRange(dates as [Dayjs, Dayjs] | null)}
          />
        )}

        {activeChips.length > 0 && (
          <div className={styles.chipBar}>
            {activeChips.map((chip) => (
              <UITag
                key={chip.key}
                closable
                onClose={() => updateParams({ [chip.key]: null })}
              >
                {chip.label}
              </UITag>
            ))}
            <UIButton size="small" variant="text" onClick={clearAllFilters}>
              Clear all
            </UIButton>
          </div>
        )}

        <div className={styles.summaryBar}>
          <div className={styles.summaryStats}>
            <span>
              <span className={styles.summaryStrong}>
                {(viewMode === 'history' ? historyTotal : filteredLogs.length).toLocaleString()}
              </span>{' '}
              matched
            </span>
            <span>·</span>
            <span className={stats.errorCount > 0 ? styles.summaryError : undefined}>
              {stats.errorCount} {stats.errorCount === 1 ? 'error' : 'errors'}
            </span>
            <span>·</span>
            <span className={stats.warningCount > 0 ? styles.summaryWarning : undefined}>
              {stats.warningCount} {stats.warningCount === 1 ? 'warning' : 'warnings'}
            </span>
            <span>·</span>
            <span>
              {stats.uniqueTraces.size} {stats.uniqueTraces.size === 1 ? 'trace' : 'traces'}
            </span>
            <span>·</span>
            <span>
              {stats.uniqueExecutions.size} {stats.uniqueExecutions.size === 1 ? 'execution' : 'executions'}
            </span>
          </div>
          <div className={styles.summaryRight}>
            {viewMode === 'live' ? (
              <>
                <UIButton
                  size="small"
                  icon={isPaused ? <UIIcon name="SyncOutlined" /> : <UIIcon name="ClockCircleOutlined" />}
                  onClick={() => setIsPaused(!isPaused)}
                  variant={isPaused ? 'primary' : 'default'}
                >
                  {isPaused ? 'Resume' : 'Pause'}
                </UIButton>
                <UIButton size="small" variant="text" onClick={clearLogs}>
                  Clear
                </UIButton>
              </>
            ) : (
              <UIButton
                size="small"
                variant="text"
                icon={<UIIcon name="ReloadOutlined" />}
                loading={historyLoading}
                onClick={() => setHistoryRefreshToken((v) => v + 1)}
              >
                Refresh
              </UIButton>
            )}
          </div>
        </div>

        <div className={styles.logPanel}>
            {viewMode === 'history' && historyLoading ? (
              <div style={{ padding: 24 }}>
                <UISkeleton active lines={5} />
              </div>
            ) : filteredLogs.length === 0 ? (
              <UIEmptyState
                title="No logs match current filters"
                description={
                  viewMode === 'history'
                    ? 'Adjust filters or widen the time range to see more stored records.'
                    : 'Waiting for new log records matching the active filters.'
                }
              />
            ) : groupBy === 'none' ? (
              <div className={styles.logScroll}>
                <UIList
                  split={false}
                  dataSource={filteredLogs}
                  renderItem={(log, index) => (
                    <UIListItem style={{ padding: 0, display: 'block' }}>
                      <LogRow
                        key={log.id ?? `${log.time}-${index}`}
                        log={log}
                        onInspect={setInspectedLog}
                      />
                    </UIListItem>
                  )}
                  pagination={
                    viewMode === 'history'
                      ? {
                          current: historyPage,
                          total: historyTotal,
                          pageSize: historyPageSize,
                          showSizeChanger: true,
                          pageSizeOptions: ['25', '50', '100', '200'],
                          showTotal: (total: number, range: [number, number]) =>
                            `Showing ${range[0]}-${range[1]} of ${total} logs`,
                          onChange: (page: number, pageSize: number) => {
                            if (pageSize !== historyPageSize) {
                              setHistoryPageSize(pageSize);
                              setHistoryPage(1);
                            } else {
                              setHistoryPage(page);
                            }
                          },
                        }
                      : filteredLogs.length > 50
                        ? {
                            pageSize: 50,
                            showSizeChanger: true,
                            showTotal: (total: number) => `Total ${total} logs`,
                            pageSizeOptions: ['25', '50', '100', '200'],
                          }
                        : false
                  }
                />
              </div>
            ) : (
              <UIAccordion
                ghost
                items={Array.from(groupedLogs?.entries() ?? []).map(([key, groupLogs]) => ({
                  key,
                  label: `${key} (${groupLogs.length} logs)`,
                  children: (
                    <div>
                      {groupLogs.map((log, index) => (
                        <LogRow
                          key={log.id ?? `${log.time}-${index}`}
                          log={log}
                          onInspect={setInspectedLog}
                        />
                      ))}
                    </div>
                  ),
                }))}
              />
            )}
          </div>
      </div>

      <LogInspectorDrawer
        log={inspectedLog}
        open={Boolean(inspectedLog)}
        source={sources.observability}
        onClose={() => setInspectedLog(null)}
        onSelectLog={setInspectedLog}
        onApplyFilter={handleApplyInspectorFilter}
      />

      <UIModal
        title={
          <UISpace>
            <UIIcon name="RobotOutlined" />
            <span>AI Log Summarization</span>
          </UISpace>
        }
        open={summarizeModalOpen}
        onCancel={() => setSummarizeModalOpen(false)}
        width={800}
        footer={[
          <UIButton key="cancel" onClick={() => setSummarizeModalOpen(false)}>
            Cancel
          </UIButton>,
          <UIButton
            key="summarize"
            variant="primary"
            icon={<UIIcon name="ThunderboltOutlined" />}
            loading={summarizing}
            onClick={handleSummarize}
            disabled={!customQuestion.trim()}
          >
            Generate Summary
          </UIButton>,
        ]}
      >
        <UISpace direction="vertical" style={{ width: '100%' }} size="large">
          <div
            style={{
              backgroundColor: 'var(--bg-tertiary)',
              borderRadius: 8,
              border: '1px solid var(--border-hairline, var(--border-primary))',
              padding: '12px 14px',
            }}
          >
            <UIRow gutter={16}>
              <UICol span={6}>
                <UITypographyText type="secondary">Logs to analyze:</UITypographyText>
                <div><UITypographyText strong>{filteredLogs.length}</UITypographyText></div>
              </UICol>
              <UICol span={6}>
                <UITypographyText type="secondary">Errors:</UITypographyText>
                <div><UITypographyText type="danger" strong>{stats.errorCount}</UITypographyText></div>
              </UICol>
              <UICol span={6}>
                <UITypographyText type="secondary">Warnings:</UITypographyText>
                <div><UITypographyText type="warning" strong>{stats.warningCount}</UITypographyText></div>
              </UICol>
              <UICol span={6}>
                <UITypographyText type="secondary">Time range:</UITypographyText>
                <div><UITypographyText strong>{TIME_RANGES[timeRange as keyof typeof TIME_RANGES]?.label ?? timeRange}</UITypographyText></div>
              </UICol>
            </UIRow>
          </div>

          <div>
            <UITypographyText strong>Quick Questions:</UITypographyText>
            <div style={{ marginTop: 8 }}>
              <UISpace wrap>
                {QUESTION_TEMPLATES.map((template) => (
                  <UIButton key={template.label} size="small" onClick={() => setCustomQuestion(template.value)}>
                    {template.label}
                  </UIButton>
                ))}
              </UISpace>
            </div>
          </div>

          <UIDivider style={{ margin: '8px 0' }} />

          <div>
            <UITypographyText strong>Your Question:</UITypographyText>
            <UIInputTextArea
              value={customQuestion}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setCustomQuestion(e.target.value)}
              placeholder="Ask anything about these logs... (e.g., 'What went wrong in the last 5 minutes?')"
              rows={3}
              style={{ marginTop: 8 }}
            />
          </div>

          <div>
            <UITypographyText strong>Include in context:</UITypographyText>
            <div style={{ marginTop: 8 }}>
              <UISpace direction="vertical">
                <UICheckbox checked={includeContext.errors} onChange={(checked) => setIncludeContext({ ...includeContext, errors: checked })}>
                  Error messages and stack traces
                </UICheckbox>
                <UICheckbox checked={includeContext.warnings} onChange={(checked) => setIncludeContext({ ...includeContext, warnings: checked })}>
                  Warning messages
                </UICheckbox>
                <UICheckbox checked={includeContext.info} onChange={(checked) => setIncludeContext({ ...includeContext, info: checked })}>
                  Info-level logs
                </UICheckbox>
                <UICheckbox checked={includeContext.metadata} onChange={(checked) => setIncludeContext({ ...includeContext, metadata: checked })}>
                  Metadata (traceId, executionId, etc.)
                </UICheckbox>
                <UICheckbox checked={includeContext.stackTraces} onChange={(checked) => setIncludeContext({ ...includeContext, stackTraces: checked })}>
                  Full stack traces
                </UICheckbox>
              </UISpace>
            </div>
          </div>

          {summarizing && (
            <div style={{ padding: '16px 0' }}>
              <UISkeleton active lines={4} />
            </div>
          )}

          {summaryResult && !summarizing && (
            <UISpace direction="vertical" size="middle" style={{ width: '100%', marginTop: 16 }}>
              <div
                style={{
                  backgroundColor: 'var(--bg-tertiary)',
                  borderRadius: 8,
                  border: '1px solid var(--border-hairline, var(--border-primary))',
                  padding: '12px 14px',
                }}
              >
                <div
                  style={{
                    fontSize: 11,
                    fontWeight: 500,
                    letterSpacing: '0.05em',
                    textTransform: 'uppercase',
                    color: 'var(--text-tertiary)',
                    marginBottom: 8,
                  }}
                >
                  Statistics
                </div>
                <UIDescriptions column={2} size="small">
                  <UIDescriptionsItem label="Total Logs">{summaryResult.summary.total}</UIDescriptionsItem>
                  <UIDescriptionsItem label="Time Range">
                    {summaryResult.summary.timeRange.from && summaryResult.summary.timeRange.to
                      ? `${summaryResult.summary.timeRange.from} to ${summaryResult.summary.timeRange.to}`
                      : 'All time'}
                  </UIDescriptionsItem>
                </UIDescriptions>
              </div>
              {summaryResult.aiSummary && (
                <UIAlert
                  variant="info"
                  showIcon
                  icon={<UIIcon name="RobotOutlined" />}
                  message="AI Analysis"
                  description={summaryResult.aiSummary}
                />
              )}
              {!summaryResult.aiSummary && summaryResult.message && (
                <UIAlert message={summaryResult.message} variant="info" showIcon />
              )}
            </UISpace>
          )}
        </UISpace>
      </UIModal>
    </UIPage>
  );
}
