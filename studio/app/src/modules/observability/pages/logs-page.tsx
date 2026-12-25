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
import { useLocale } from '@kb-labs/studio-hooks';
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

const LEVEL_OPTION_KEYS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

const QUESTION_TEMPLATE_KEYS = [
  { key: 'whatHappened', label: 'What happened?', value: 'What happened in these logs?' },
  { key: 'showErrors', label: 'Show errors', value: 'What errors occurred and what caused them?' },
  { key: 'findPatterns', label: 'Find patterns', value: 'Are there any patterns or repeated issues?' },
  { key: 'performance', label: 'Performance issues', value: 'Are there any performance or latency issues?' },
  { key: 'timeline', label: 'Timeline', value: 'Give me a timeline of key events' },
  { key: 'rootCause', label: 'Root cause', value: 'What is the root cause of the errors?' },
] as const;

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
  const { t } = useLocale();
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
  const levelParam = selectedLevels.join(',');
  const pluginFilter = searchParams.get('plugin');
  const serviceFilter = searchParams.get('service');
  const nodeIdFilter = searchParams.get('nodeId');
  const traceIdFilter = searchParams.get('traceId');
  const requestIdFilter = searchParams.get('requestId');
  const runIdFilter = searchParams.get('runId');
  const executionIdFilter = searchParams.get('executionId');
  const reasonCodeFilter = searchParams.get('reasonCode');
  const timeRange = searchParams.get('range') ?? (runIdFilter ? 'all' : '15m');
  const urlSearch = searchParams.get('search') ?? '';

  const [searchInput, setSearchInput] = useState(urlSearch);
  const [customTimeRange, setCustomTimeRange] = useState<[Dayjs, Dayjs] | null>(null);
  const [groupBy, setGroupBy] = useState<'none' | 'trace' | 'execution' | 'plugin' | 'node'>('none');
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
      levelParam ||
      pluginFilter ||
      serviceFilter ||
      nodeIdFilter ||
      traceIdFilter ||
      requestIdFilter ||
      runIdFilter ||
      executionIdFilter ||
      reasonCodeFilter
        ? {
            level: levelParam || undefined,
            plugin: pluginFilter ?? undefined,
            service: serviceFilter ?? undefined,
            nodeId: nodeIdFilter ?? undefined,
            traceId: traceIdFilter ?? undefined,
            requestId: requestIdFilter ?? undefined,
            runId: runIdFilter ?? undefined,
            executionId: executionIdFilter ?? undefined,
            reasonCode: reasonCodeFilter ?? undefined,
          }
        : undefined,
    [
      levelParam,
      pluginFilter,
      serviceFilter,
      nodeIdFilter,
      traceIdFilter,
      requestIdFilter,
      runIdFilter,
      executionIdFilter,
      reasonCodeFilter,
    ],
  );
  const { logs: streamLogs, isConnected, error: streamError, clearLogs } = useLogStream(
    sources.observability,
    streamFilters,
    Boolean(selectedProjectId) && viewMode === 'live',
  );

  const [historyRefreshToken, setHistoryRefreshToken] = useState(0);
  const [historyPage, setHistoryPage] = useState(1);
  const [historyPageSize, setHistoryPageSize] = useState(50);
  const [historyScanCursor, setHistoryScanCursor] = useState<number | undefined>(undefined);
  const [historyIncomplete, setHistoryIncomplete] = useState(false);
  const [historyNextScanCursor, setHistoryNextScanCursor] = useState<number | undefined>(undefined);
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

  useEffect(() => {
    if (viewMode !== 'history' || !selectedProjectId) return;
    setHistoryPage(1);
    setHistoryScanCursor(undefined);
  }, [
    viewMode,
    levelParam,
    pluginFilter,
    serviceFilter,
    nodeIdFilter,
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
        if (historyScanCursor !== undefined) query.scanCursor = historyScanCursor;
        if (levelParam) query.level = levelParam;
        if (pluginFilter) query.plugin = pluginFilter;
        if (serviceFilter) query.service = serviceFilter;
        if (nodeIdFilter) query.nodeId = nodeIdFilter;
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
          incomplete?: boolean;
          nextScanCursor?: number;
          source?: string;
          stats?: { persistence?: { totalLogs?: number } };
          data?: {
            logs?: LogRecord[];
            total?: number;
            incomplete?: boolean;
            nextScanCursor?: number;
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
        setHistoryIncomplete(Boolean(data.incomplete));
        setHistoryNextScanCursor(
          typeof data.nextScanCursor === 'number' ? data.nextScanCursor : undefined,
        );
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
    nodeIdFilter,
    traceIdFilter,
    requestIdFilter,
    runIdFilter,
    executionIdFilter,
    reasonCodeFilter,
    timeRange,
    customTimeRange,
    urlSearch,
    historyRefreshToken,
    historyScanCursor,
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
    if (nodeIdFilter) filtered = filtered.filter((log) => log.nodeId === nodeIdFilter);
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
    nodeIdFilter,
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
    if (nodeIdFilter) chips.push({ key: 'nodeId', label: `nodeId: ${nodeIdFilter}` });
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
      nodeId: null,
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
    if (groupBy === 'node') return groupLogsByField(filteredLogs, (l) => l.nodeId);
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
          nodeId: nodeIdFilter || undefined,
          runId: runIdFilter || undefined,
          traceId: traceIdFilter || undefined,
          executionId: executionIdFilter || undefined,
        },
        groupBy: groupBy !== 'none' ? groupBy : undefined,
      });
      setSummaryResult(result);
    } catch (err: unknown) {
      UIMessage.error(
        t(
          'observability.logs.summarizeError',
          { error: err instanceof Error ? err.message : String(err) },
          'Failed to generate summary: {error}',
        ),
      );
    } finally {
      setSummarizing(false);
    }
  };

  const severityPreset = levelsToPreset(selectedLevels);

  const levelOptions = useMemo(
    () =>
      LEVEL_OPTION_KEYS.map((lvl) => ({
        value: lvl,
        label: t(
          `observability.logs.level${lvl.charAt(0).toUpperCase()}${lvl.slice(1)}`,
          undefined,
          lvl.charAt(0).toUpperCase() + lvl.slice(1),
        ),
      })),
    [t],
  );

  const timeRangeOptions = useMemo(
    () =>
      Object.entries(TIME_RANGES).map(([key, { label }]) => ({
        value: key,
        label: t(`observability.timeRange.${key}`, undefined, label),
      })),
    [t],
  );

  const timeRangeLabel = (key: string) => {
    const entry = TIME_RANGES[key as keyof typeof TIME_RANGES];
    return entry ? t(`observability.timeRange.${key}`, undefined, entry.label) : key;
  };

  const questionTemplates = useMemo(
    () =>
      QUESTION_TEMPLATE_KEYS.map((item) => ({
        key: item.key,
        label: t(`observability.logs.questions.${item.key}Label`, undefined, item.label),
        value: t(`observability.logs.questions.${item.key}Value`, undefined, item.value),
      })),
    [t],
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.logs.title', undefined, 'Logs')}
        description={t('observability.logs.description', undefined, 'Structured platform logs and live stream')}
        actions={
          <div className={styles.headerActions}>
            <UISegmented
              value={viewMode}
              onChange={(value) => updateParams({ mode: value === 'live' ? 'live' : null })}
              options={[
                { label: t('observability.logs.modeHistory', undefined, 'History'), value: 'history' },
                { label: t('observability.logs.modeLive', undefined, 'Live'), value: 'live' },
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
              {t('observability.logs.aiSummarize', undefined, 'AI Summarize')}
            </UIButton>
          </div>
        }
      />

      <div className={styles.stack}>
        {!isConnected && !streamError && viewMode === 'live' && (
          <UIAlert
            message={t('observability.logs.connecting', undefined, 'Connecting to live log stream...')}
            variant="info"
            showIcon
            icon={<UIIcon name="SyncOutlined" spin />}
          />
        )}

        {streamError && viewMode === 'live' && (
          <UIErrorState
            layout="panel"
            title={t('observability.logs.liveUnavailableTitle', undefined, 'Live log stream unavailable')}
            description={streamError.message}
          />
        )}

        {viewMode === 'history' && historyError && (
          <UIErrorState
            layout="panel"
            title={t('observability.logs.historyUnavailableTitle', undefined, 'Observability logs unavailable')}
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
                  { label: t('observability.logs.presetAll', undefined, 'All'), value: 'all' },
                  { label: t('observability.logs.presetWarn', undefined, 'Warn+'), value: 'warn' },
                  { label: t('observability.logs.presetError', undefined, 'Errors'), value: 'error' },
                ]}
              />
              <UIInput
                value={searchInput}
                onChange={(value: string) => setSearchInput(value)}
                placeholder={viewMode === 'history'
                  ? t('observability.logs.searchHistoryPlaceholder', undefined, 'Search history…')
                  : t('observability.logs.searchLivePlaceholder', undefined, 'Search live logs…')}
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
                placeholder={t('observability.logs.levelsPlaceholder', undefined, 'Levels')}
                allowClear
                maxTagCount="responsive"
                value={selectedLevels}
                onChange={(values) => updateParams({ level: Array.isArray(values) && values.length ? values.join(',') : null })}
                options={levelOptions}
              />
              <UISelect
                style={{ width: '100%', minWidth: 132 }}
                placeholder={t('observability.logs.servicePlaceholder', undefined, 'Service')}
                allowClear
                value={serviceFilter ?? undefined}
                onChange={(v) => updateParams({ service: (v as string) || null })}
                options={serviceOptions}
              />
              <UISelect
                style={{ width: '100%', minWidth: 140 }}
                placeholder={t('observability.logs.pluginPlaceholder', undefined, 'Plugin')}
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
                options={timeRangeOptions}
              />
              <UISelect
                style={{ width: '100%', minWidth: 124 }}
                value={groupBy}
                onChange={(v) => setGroupBy(v as 'none' | 'trace' | 'plugin' | 'execution' | 'node')}
                options={[
                  { label: t('observability.logs.groupNone', undefined, 'No group'), value: 'none' },
                  { label: t('observability.logs.groupTrace', undefined, 'Trace ID'), value: 'trace' },
                  { label: t('observability.logs.groupExecution', undefined, 'Execution'), value: 'execution' },
                  { label: t('observability.logs.groupNode', undefined, 'Node'), value: 'node' },
                  { label: t('observability.logs.groupPlugin', undefined, 'Plugin'), value: 'plugin' },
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
              {t('observability.logs.clearAll', undefined, 'Clear all')}
            </UIButton>
          </div>
        )}

        <div className={styles.summaryBar}>
          <div className={styles.summaryStats}>
            <span>
              <span className={styles.summaryStrong}>
                {(viewMode === 'history' ? historyTotal : filteredLogs.length).toLocaleString()}
              </span>{' '}
              {t('observability.logs.matched', undefined, 'matched')}
            </span>
            <span>·</span>
            <span className={stats.errorCount > 0 ? styles.summaryError : undefined}>
              {t('observability.logs.errorCount', { count: stats.errorCount }, '{count, plural, one {# error} other {# errors}}')}
            </span>
            <span>·</span>
            <span className={stats.warningCount > 0 ? styles.summaryWarning : undefined}>
              {t('observability.logs.warningCount', { count: stats.warningCount }, '{count, plural, one {# warning} other {# warnings}}')}
            </span>
            <span>·</span>
            <span>
              {t('observability.logs.traceCount', { count: stats.uniqueTraces.size }, '{count, plural, one {# trace} other {# traces}}')}
            </span>
            <span>·</span>
            <span>
              {t('observability.logs.executionCount', { count: stats.uniqueExecutions.size }, '{count, plural, one {# execution} other {# executions}}')}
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
                  {isPaused
                    ? t('observability.logs.resume', undefined, 'Resume')
                    : t('observability.logs.pause', undefined, 'Pause')}
                </UIButton>
                <UIButton size="small" variant="text" onClick={clearLogs}>
                  {t('observability.logs.clear', undefined, 'Clear')}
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
                {t('observability.logs.refresh', undefined, 'Refresh')}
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
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center' }}>
                <UIEmptyState
                  title={t('observability.logs.emptyTitle', undefined, 'No logs match current filters')}
                  description={
                    viewMode === 'history'
                      ? historyIncomplete && historyNextScanCursor !== undefined
                        ? t(
                            'observability.logs.emptyScanWindow',
                            undefined,
                            'No matches in the scanned window. Continue searching in older logs.',
                          )
                        : t('observability.logs.emptyHistoryDescription', undefined, 'Adjust filters or widen the time range to see more stored records.')
                      : t('observability.logs.emptyLiveDescription', undefined, 'Waiting for new log records matching the active filters.')
                  }
                />
                {viewMode === 'history' && ((historyIncomplete && historyNextScanCursor !== undefined) || historyScanCursor !== undefined) && (
                  <UISpace>
                    {historyScanCursor !== undefined && (
                      <UIButton
                        size="small"
                        onClick={() => {
                          setHistoryScanCursor(undefined);
                          setHistoryPage(1);
                        }}
                      >
                        {t('observability.logs.backToNewest', undefined, 'Back to newest window')}
                      </UIButton>
                    )}
                    {historyIncomplete && historyNextScanCursor !== undefined && (
                      <UIButton
                        size="small"
                        variant="primary"
                        onClick={() => {
                          setHistoryScanCursor(historyNextScanCursor);
                          setHistoryPage(1);
                        }}
                      >
                        {t('observability.logs.scanOlder', undefined, 'Scan older logs')}
                      </UIButton>
                    )}
                  </UISpace>
                )}
              </div>
            ) : groupBy === 'none' ? (
              <div className={styles.logScroll}>
                {viewMode === 'history' && ((historyIncomplete && historyNextScanCursor !== undefined) || historyScanCursor !== undefined) && (
                  <UIAlert
                    variant="info"
                    showIcon
                    style={{ marginBottom: 12 }}
                    message={t(
                      'observability.logs.incompleteScanNotice',
                      undefined,
                      'Showing results from a partial scan window. More matching records may exist in older logs.',
                    )}
                    action={
                      <UISpace>
                        {historyScanCursor !== undefined && (
                          <UIButton
                            size="small"
                            onClick={() => {
                              setHistoryScanCursor(undefined);
                              setHistoryPage(1);
                            }}
                          >
                            {t('observability.logs.backToNewest', undefined, 'Back to newest window')}
                          </UIButton>
                        )}
                        {historyIncomplete && historyNextScanCursor !== undefined && (
                          <UIButton
                            size="small"
                            onClick={() => {
                              setHistoryScanCursor(historyNextScanCursor);
                              setHistoryPage(1);
                            }}
                          >
                            {t('observability.logs.scanOlder', undefined, 'Scan older logs')}
                          </UIButton>
                        )}
                      </UISpace>
                    }
                  />
                )}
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
                            t(
                              'observability.logs.showingRange',
                              { start: range[0], end: range[1], total },
                              'Showing {start}-{end} of {total} logs',
                            ),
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
                            showTotal: (total: number) =>
                              t('observability.logs.totalLogs', { total }, 'Total {total} logs'),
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
                  label: t(
                    'observability.logs.groupLabel',
                    { key, count: groupLogs.length },
                    '{key} ({count} logs)',
                  ),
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
            <span>{t('observability.logs.modalTitle', undefined, 'AI Log Summarization')}</span>
          </UISpace>
        }
        open={summarizeModalOpen}
        onCancel={() => setSummarizeModalOpen(false)}
        width={800}
        footer={[
          <UIButton key="cancel" onClick={() => setSummarizeModalOpen(false)}>
            {t('observability.logs.cancel', undefined, 'Cancel')}
          </UIButton>,
          <UIButton
            key="summarize"
            variant="primary"
            icon={<UIIcon name="ThunderboltOutlined" />}
            loading={summarizing}
            onClick={handleSummarize}
            disabled={!customQuestion.trim()}
          >
            {t('observability.logs.generateSummary', undefined, 'Generate Summary')}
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
                <UITypographyText type="secondary">{t('observability.logs.logsToAnalyze', undefined, 'Logs to analyze:')}</UITypographyText>
                <div><UITypographyText strong>{filteredLogs.length}</UITypographyText></div>
              </UICol>
              <UICol span={6}>
                <UITypographyText type="secondary">{t('observability.logs.errorsLabel', undefined, 'Errors:')}</UITypographyText>
                <div><UITypographyText type="danger" strong>{stats.errorCount}</UITypographyText></div>
              </UICol>
              <UICol span={6}>
                <UITypographyText type="secondary">{t('observability.logs.warningsLabel', undefined, 'Warnings:')}</UITypographyText>
                <div><UITypographyText type="warning" strong>{stats.warningCount}</UITypographyText></div>
              </UICol>
              <UICol span={6}>
                <UITypographyText type="secondary">{t('observability.logs.timeRangeLabel', undefined, 'Time range:')}</UITypographyText>
                <div><UITypographyText strong>{timeRangeLabel(timeRange)}</UITypographyText></div>
              </UICol>
            </UIRow>
          </div>

          <div>
            <UITypographyText strong>{t('observability.logs.quickQuestions', undefined, 'Quick Questions:')}</UITypographyText>
            <div style={{ marginTop: 8 }}>
              <UISpace wrap>
                {questionTemplates.map((template) => (
                  <UIButton key={template.key} size="small" onClick={() => setCustomQuestion(template.value)}>
                    {template.label}
                  </UIButton>
                ))}
              </UISpace>
            </div>
          </div>

          <UIDivider style={{ margin: '8px 0' }} />

          <div>
            <UITypographyText strong>{t('observability.logs.yourQuestion', undefined, 'Your Question:')}</UITypographyText>
            <UIInputTextArea
              value={customQuestion}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setCustomQuestion(e.target.value)}
              placeholder={t(
                'observability.logs.questionPlaceholder',
                undefined,
                "Ask anything about these logs... (e.g., 'What went wrong in the last 5 minutes?')",
              )}
              rows={3}
              style={{ marginTop: 8 }}
            />
          </div>

          <div>
            <UITypographyText strong>{t('observability.logs.includeInContext', undefined, 'Include in context:')}</UITypographyText>
            <div style={{ marginTop: 8 }}>
              <UISpace direction="vertical">
                <UICheckbox checked={includeContext.errors} onChange={(checked) => setIncludeContext({ ...includeContext, errors: checked })}>
                  {t('observability.logs.includeErrors', undefined, 'Error messages and stack traces')}
                </UICheckbox>
                <UICheckbox checked={includeContext.warnings} onChange={(checked) => setIncludeContext({ ...includeContext, warnings: checked })}>
                  {t('observability.logs.includeWarnings', undefined, 'Warning messages')}
                </UICheckbox>
                <UICheckbox checked={includeContext.info} onChange={(checked) => setIncludeContext({ ...includeContext, info: checked })}>
                  {t('observability.logs.includeInfo', undefined, 'Info-level logs')}
                </UICheckbox>
                <UICheckbox checked={includeContext.metadata} onChange={(checked) => setIncludeContext({ ...includeContext, metadata: checked })}>
                  {t('observability.logs.includeMetadata', undefined, 'Metadata (traceId, executionId, etc.)')}
                </UICheckbox>
                <UICheckbox checked={includeContext.stackTraces} onChange={(checked) => setIncludeContext({ ...includeContext, stackTraces: checked })}>
                  {t('observability.logs.includeStackTraces', undefined, 'Full stack traces')}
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
                  {t('observability.logs.statisticsHeading', undefined, 'Statistics')}
                </div>
                <UIDescriptions column={2} size="small">
                  <UIDescriptionsItem label={t('observability.logs.totalLogsLabel', undefined, 'Total Logs')}>
                    {summaryResult.summary.total}
                  </UIDescriptionsItem>
                  <UIDescriptionsItem label={t('observability.logs.timeRangeSummaryLabel', undefined, 'Time Range')}>
                    {summaryResult.summary.timeRange.from && summaryResult.summary.timeRange.to
                      ? t(
                          'observability.logs.rangeTo',
                          { from: summaryResult.summary.timeRange.from, to: summaryResult.summary.timeRange.to },
                          '{from} to {to}',
                        )
                      : t('observability.timeRange.all', undefined, 'All time')}
                  </UIDescriptionsItem>
                </UIDescriptions>
              </div>
              {summaryResult.aiSummary && (
                <UIAlert
                  variant="info"
                  showIcon
                  icon={<UIIcon name="RobotOutlined" />}
                  message={t('observability.logs.aiAnalysis', undefined, 'AI Analysis')}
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
