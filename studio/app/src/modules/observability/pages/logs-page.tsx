import * as React from 'react';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIFilterBar,
  UIIcon,
  UIInput,
  UIKbd,
  UIList,
  UIListItem,
  UIPage,
  UIPageHeader,
  UIPopover,
  UIRangePicker,
  UISegmented,
  UISelect,
  UISkeletonDetail,
  UISpace,
  UIStatusMark,
  type UIStatusMarkTone,
  UITag,
  useKeyboardList,
  useScopedHotkey,
} from '@kb-labs/studio-ui-kit';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useLocale, useViewport } from '@kb-labs/studio-hooks';
import { useLogStream, usePluginsRegistry } from '@kb-labs/studio-data-client';
import type { LogQuerySummary, LogRecord } from '@kb-labs/studio-data-client';
import type { Dayjs } from 'dayjs';
import dayjs from 'dayjs';
import { useDataSources } from '../../../providers/data-sources-provider';
import { useProjectContext } from '../../../providers/project-context-provider';
import { LogRow } from '../components/LogRow';
import { LogInspectorDrawer, type LogFilterKey } from '../components/LogInspectorDrawer';
import { resolveLogTimeRange, TIME_RANGES } from '../log-time-range';
import styles from './logs-page.module.css';

const LEVEL_OPTION_KEYS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'] as const;

type GroupByMode = 'none' | 'trace' | 'execution' | 'plugin' | 'node';

const VALID_GROUP_BY = new Set<GroupByMode>(['none', 'trace', 'execution', 'plugin', 'node']);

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
  emptyGroupKey: string,
): Map<string, LogRecord[]> {
  const groups = new Map<string, LogRecord[]>();
  for (const log of logs) {
    const key = picker(log) ?? emptyGroupKey;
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
  const { isMobile } = useViewport();
  const [searchParams, setSearchParams] = useSearchParams();
  const { projectId: selectedProjectId, setProjectId } = useProjectContext();
  const sources = useDataSources();
  const registryQuery = usePluginsRegistry(sources.plugins);

  const requestedProjectId = searchParams.get('projectId');
  const appliedRequestedProjectId = useRef<string | null>(null);
  const searchContainerRef = useRef<HTMLDivElement>(null);
  const logScrollRef = useRef<HTMLDivElement>(null);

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
  const originFilter = searchParams.get('origin') === 'platform' ? 'platform' : undefined;
  const defaultRange = runIdFilter ? 'all' : '15m';
  const timeRange = searchParams.get('range') ?? defaultRange;
  const urlSearch = searchParams.get('search') ?? '';
  const urlGroupBy = searchParams.get('groupBy') as GroupByMode | null;
  const groupBy: GroupByMode = urlGroupBy && VALID_GROUP_BY.has(urlGroupBy) ? urlGroupBy : 'none';
  const urlFrom = searchParams.get('from');
  const urlTo = searchParams.get('to');

  const customTimeRange = useMemo<[Dayjs, Dayjs] | null>(() => {
    if (!urlFrom || !urlTo) return null;
    const start = dayjs(urlFrom);
    const end = dayjs(urlTo);
    return start.isValid() && end.isValid() ? [start, end] : null;
  }, [urlFrom, urlTo]);

  const [searchInput, setSearchInput] = useState(urlSearch);
  const [inspectedLog, setInspectedLog] = useState<LogRecord | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [keyboardNavActive, setKeyboardNavActive] = useState(false);

  const updateParams = useCallback(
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

  const {
    logs: streamLogs,
    connectionStatus,
    error: streamError,
    clearLogs,
    reconnect: reconnectStream,
  } = useLogStream(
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
  const [historySummary, setHistorySummary] = useState<LogQuerySummary | null>(null);
  // Start true in history mode so initial render never flashes empty state (S-378.4)
  const [historyLoading, setHistoryLoading] = useState(
    () => viewMode === 'history' && Boolean(selectedProjectId),
  );
  const [historyError, setHistoryError] = useState<Error | null>(null);

  const [isPaused, setIsPaused] = useState(false);
  const [scrolledAway, setScrolledAway] = useState(false);
  const [frozenLogs, setFrozenLogs] = useState<LogRecord[]>([]);
  const [pendingNewCount, setPendingNewCount] = useState(0);
  const lastSeenStreamHeadRef = useRef<LogRecord | null>(null);

  const matchesLiveFilters = useCallback(
    (log: LogRecord): boolean => {
      if (selectedLevels.length > 0 && !selectedLevels.includes(log.level)) return false;
      if (pluginFilter) {
        if (!log.plugin) return false;
        if (log.plugin !== pluginFilter) {
          const targetShort = pluginFilter.includes('/')
            ? pluginFilter.slice(pluginFilter.lastIndexOf('/') + 1)
            : pluginFilter;
          const actualShort = log.plugin.includes('/')
            ? log.plugin.slice(log.plugin.lastIndexOf('/') + 1)
            : log.plugin;
          const aliasMatch =
            (!pluginFilter.includes('/') && actualShort === pluginFilter) ||
            (!log.plugin.includes('/') && targetShort === log.plugin);
          if (!aliasMatch) return false;
        }
      }
      if (serviceFilter && getLogServiceId(log) !== serviceFilter) return false;
      if (nodeIdFilter && log.nodeId !== nodeIdFilter) return false;
      if (traceIdFilter && getLogTraceId(log) !== traceIdFilter) return false;
      if (requestIdFilter && log.requestId !== requestIdFilter) return false;
      if (runIdFilter && log.runId !== runIdFilter) return false;
      if (executionIdFilter && log.executionId !== executionIdFilter) return false;
      if (reasonCodeFilter && log.reasonCode !== reasonCodeFilter) return false;
      if (urlSearch.trim()) {
        const q = urlSearch.trim().toLowerCase();
        const haystack = [
          String(log.msg ?? ''),
          String(log.plugin ?? ''),
          String(log.serviceId ?? ''),
          String(log.reasonCode ?? ''),
          getLogTraceId(log) ?? '',
          String(log.executionId ?? ''),
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    },
    [
      selectedLevels,
      pluginFilter,
      serviceFilter,
      nodeIdFilter,
      traceIdFilter,
      requestIdFilter,
      runIdFilter,
      executionIdFilter,
      reasonCodeFilter,
      urlSearch,
    ],
  );

  useEffect(() => {
    if (viewMode !== 'live' || (!isPaused && !scrolledAway)) {
      setFrozenLogs(streamLogs);
      setPendingNewCount(0);
      lastSeenStreamHeadRef.current = streamLogs[0] ?? null;
      return;
    }

    const prevHead = lastSeenStreamHeadRef.current;
    const nextHead = streamLogs[0] ?? null;
    if (nextHead !== prevHead) {
      let addedMatching = 0;
      for (const item of streamLogs) {
        if (prevHead && item === prevHead) break;
        if (matchesLiveFilters(item)) {
          addedMatching += 1;
        }
      }
      if (addedMatching > 0) {
        setPendingNewCount((c) => c + addedMatching);
      }
      lastSeenStreamHeadRef.current = nextHead;
    }
  }, [viewMode, streamLogs, isPaused, scrolledAway, matchesLiveFilters]);

  const newWhilePausedCount = viewMode === 'live' && (isPaused || scrolledAway) ? pendingNewCount : 0;

  const handleClearLiveLogs = useCallback(() => {
    clearLogs();
    setFrozenLogs([]);
    setPendingNewCount(0);
    lastSeenStreamHeadRef.current = null;
  }, [clearLogs]);

  const handleLogScroll = (event: React.UIEvent<HTMLDivElement>) => {
    if (viewMode !== 'live') return;
    const away = event.currentTarget.scrollTop > 40;
    if (away !== scrolledAway) {
      setScrolledAway(away);
    }
  };

  const handleJumpToLatest = () => {
    setScrolledAway(false);
    setIsPaused(false);
    setFrozenLogs(streamLogs);
    setPendingNewCount(0);
    lastSeenStreamHeadRef.current = streamLogs[0] ?? null;
    logScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  };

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
    originFilter,
    timeRange,
    urlFrom,
    urlTo,
    urlSearch,
    originFilter,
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
        if (originFilter) query.origin = originFilter;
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
          summary?: LogQuerySummary;
          data?: {
            logs?: LogRecord[];
            total?: number;
            incomplete?: boolean;
            nextScanCursor?: number;
            summary?: LogQuerySummary;
          };
        };
        const data = result?.logs ? result : result?.data ?? {};
        if (cancelled) return;

        const nextLogs = Array.isArray(data.logs) ? data.logs : [];
        setHistoryProjectId(requestProjectId);
        setHistoryLogs(nextLogs);
        setHistoryTotal(typeof data.total === 'number' ? data.total : nextLogs.length);
        setHistorySummary(data.summary ?? null);
        setHistoryIncomplete(Boolean(data.incomplete));
        setHistoryNextScanCursor(
          typeof data.nextScanCursor === 'number' ? data.nextScanCursor : undefined,
        );
      } catch (err: unknown) {
        if (cancelled) return;
        setHistoryError(err instanceof Error ? err : new Error(String(err)));
        setHistoryLogs([]);
        setHistoryTotal(0);
        setHistorySummary(null);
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
    originFilter,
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
    : (isPaused || scrolledAway ? frozenLogs : streamLogs);

  const filteredLogs = useMemo(() => {
    if (viewMode === 'history') return rawLogs;
    return rawLogs.filter(matchesLiveFilters);
  }, [rawLogs, viewMode, matchesLiveFilters]);

  const pageStats = useMemo(() => calculateLogStats(filteredLogs), [filteredLogs]);
  const summaryCounts =
    viewMode === 'history' && historySummary
      ? {
          errors: historySummary.errors,
          warnings: historySummary.warnings,
          traces: historySummary.traces,
          executions: historySummary.executions,
          exact: historySummary.exact,
        }
      : {
          errors: pageStats.errorCount,
          warnings: pageStats.warningCount,
          traces: pageStats.uniqueTraces.size,
          executions: pageStats.uniqueExecutions.size,
          exact: true,
        };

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

  const levelLabelMap = useMemo(
    () => new Map(levelOptions.map((item) => [item.value as string, item.label])),
    [levelOptions],
  );

  // Suppress redundant chips for base segmented presets (`All`, `Warn+`, `Errors`)
  const activeChips = useMemo(() => {
    const chips: Array<{ key: string; label: string }> = [];
    if (severityPreset === 'custom' && selectedLevels.length > 0) {
      const formatted = selectedLevels.map((lvl) => levelLabelMap.get(lvl) ?? lvl).join(', ');
      chips.push({
        key: 'level',
        label: `${t('observability.logs.chipLabels.levels', undefined, 'Levels')}: ${formatted}`,
      });
    }
    if (serviceFilter) {
      chips.push({
        key: 'service',
        label: `${t('observability.logs.chipLabels.service', undefined, 'Service')}: ${serviceFilter}`,
      });
    }
    if (nodeIdFilter) {
      chips.push({
        key: 'nodeId',
        label: `${t('observability.logs.chipLabels.nodeId', undefined, 'Node')}: ${nodeIdFilter}`,
      });
    }
    if (pluginFilter) {
      chips.push({
        key: 'plugin',
        label: `${t('observability.logs.chipLabels.plugin', undefined, 'Plugin')}: ${pluginFilter}`,
      });
    }
    if (traceIdFilter) {
      chips.push({
        key: 'traceId',
        label: `${t('observability.logs.chipLabels.traceId', undefined, 'Trace')}: ${traceIdFilter}`,
      });
    }
    if (requestIdFilter) {
      chips.push({
        key: 'requestId',
        label: `${t('observability.logs.chipLabels.requestId', undefined, 'Request')}: ${requestIdFilter}`,
      });
    }
    if (runIdFilter) {
      chips.push({
        key: 'runId',
        label: `${t('observability.logs.chipLabels.runId', undefined, 'Run')}: ${runIdFilter}`,
      });
    }
    if (executionIdFilter) {
      chips.push({
        key: 'executionId',
        label: `${t('observability.logs.chipLabels.executionId', undefined, 'Execution')}: ${executionIdFilter}`,
      });
    }
    if (reasonCodeFilter) {
      chips.push({
        key: 'reasonCode',
        label: `${t('observability.logs.chipLabels.reasonCode', undefined, 'Reason')}: ${reasonCodeFilter}`,
      });
    }
    return chips;
  }, [
    severityPreset,
    selectedLevels,
    levelLabelMap,
    serviceFilter,
    nodeIdFilter,
    pluginFilter,
    traceIdFilter,
    requestIdFilter,
    runIdFilter,
    executionIdFilter,
    reasonCodeFilter,
    t,
  ]);

  const activeFilterCount =
    (selectedLevels.length > 0 ? 1 : 0) +
    (serviceFilter ? 1 : 0) +
    (pluginFilter ? 1 : 0) +
    (nodeIdFilter ? 1 : 0) +
    (traceIdFilter ? 1 : 0) +
    (requestIdFilter ? 1 : 0) +
    (runIdFilter ? 1 : 0) +
    (executionIdFilter ? 1 : 0) +
    (reasonCodeFilter ? 1 : 0) +
    (urlSearch.trim() ? 1 : 0) +
    (timeRange !== defaultRange ? 1 : 0) +
    (groupBy !== 'none' ? 1 : 0);

  const moreActiveCount = (severityPreset === 'custom' ? 1 : 0) + (groupBy !== 'none' ? 1 : 0);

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
      groupBy: null,
      from: null,
      to: null,
      range: null,
    });
  };

  const handleApplyInspectorFilter = (key: LogFilterKey, value: string) => {
    updateParams({ [key]: value });
  };

  const emptyGroupLabel = useMemo(() => {
    switch (groupBy) {
      case 'trace':
        return t('observability.logs.noGroupValue.trace', undefined, 'No trace ID');
      case 'execution':
        return t('observability.logs.noGroupValue.execution', undefined, 'No execution ID');
      case 'node':
        return t('observability.logs.noGroupValue.node', undefined, 'No node ID');
      default:
        return t('observability.logs.noGroupValue.plugin', undefined, 'No plugin');
    }
  }, [groupBy, t]);

  const groupedLogs = useMemo(() => {
    if (groupBy === 'none') return null;
    if (groupBy === 'trace') return groupLogsByField(filteredLogs, getLogTraceId, emptyGroupLabel);
    if (groupBy === 'execution') return groupLogsByField(filteredLogs, (l) => l.executionId, emptyGroupLabel);
    if (groupBy === 'node') return groupLogsByField(filteredLogs, (l) => l.nodeId, emptyGroupLabel);
    return groupLogsByField(filteredLogs, (l) => l.plugin, emptyGroupLabel);
  }, [filteredLogs, groupBy, emptyGroupLabel]);

  // Linear/Raycast keyboard navigation for log rows (active highlight stays keyboard-only)
  const { activeIndex, onKeyDown: onListKeyDown, getItemProps } = useKeyboardList({
    count: groupBy === 'none' ? filteredLogs.length : 0,
    vimKeys: true,
    enabled: !inspectedLog && !moreOpen,
    onEscape: () => {
      if (inspectedLog) setInspectedLog(null);
      else if (moreOpen) setMoreOpen(false);
    },
  });

  const handleListKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'j' || event.key === 'k')
      ) {
        setKeyboardNavActive(true);
      }
      onListKeyDown(event);
    },
    [onListKeyDown],
  );

  const handleListPointer = useCallback(() => {
    setKeyboardNavActive(false);
  }, []);

  // Move DOM focus with activeIndex during keyboard navigation so Enter/Space act on the highlighted row.
  useEffect(() => {
    if (!keyboardNavActive || activeIndex < 0 || groupBy !== 'none') return;
    const targetBtn = logScrollRef.current?.querySelector<HTMLButtonElement>(
      `[data-log-row-index="${activeIndex}"] button[aria-expanded]`,
    );
    if (targetBtn) {
      targetBtn.focus({ preventScroll: true });
      targetBtn.scrollIntoView({ block: 'nearest' });
    }
  }, [keyboardNavActive, activeIndex, groupBy]);

  useEffect(() => {
    setKeyboardNavActive(false);
  }, [historyPage, levelParam, pluginFilter, serviceFilter, urlSearch, timeRange, viewMode]);

  useScopedHotkey(
    '/',
    () => {
      const input = searchContainerRef.current?.querySelector('input');
      input?.focus();
    },
    { enabled: true },
  );

  useScopedHotkey(
    'i',
    () => {
      if (groupBy !== 'none') return;
      const target = filteredLogs[activeIndex >= 0 ? activeIndex : 0];
      if (target) setInspectedLog(target);
    },
    { enabled: !inspectedLog && filteredLogs.length > 0 },
  );

  useScopedHotkey(
    'r',
    () => {
      if (viewMode === 'history') {
        setHistoryRefreshToken((v) => v + 1);
      } else {
        reconnectStream();
      }
    },
    { enabled: true },
  );

  useScopedHotkey(
    'Escape',
    () => {
      if (moreOpen) setMoreOpen(false);
    },
    { enabled: moreOpen },
  );

  const timeRangeOptions = useMemo(
    () =>
      Object.entries(TIME_RANGES).map(([key, { label }]) => ({
        value: key,
        label: t(`observability.timeRange.${key}`, undefined, label),
      })),
    [t],
  );

  const groupByOptions = useMemo(
    () => [
      { label: t('observability.logs.groupNone', undefined, 'No group'), value: 'none' },
      { label: t('observability.logs.groupTrace', undefined, 'Trace ID'), value: 'trace' },
      { label: t('observability.logs.groupExecution', undefined, 'Execution'), value: 'execution' },
      { label: t('observability.logs.groupNode', undefined, 'Node'), value: 'node' },
      { label: t('observability.logs.groupPlugin', undefined, 'Plugin'), value: 'plugin' },
    ],
    [t],
  );

  const liveStatusLabel = useMemo(() => {
    switch (connectionStatus) {
      case 'connected':
        return t('observability.logs.statusLive', undefined, 'Live');
      case 'reconnecting':
        return t('observability.logs.statusReconnecting', undefined, 'Reconnecting');
      case 'error':
        return t('observability.logs.statusError', undefined, 'Disconnected');
      default:
        return t('observability.logs.statusConnecting', undefined, 'Connecting');
    }
  }, [connectionStatus, t]);

  const liveStatusTone: UIStatusMarkTone =
    connectionStatus === 'connected'
      ? 'success'
      : connectionStatus === 'reconnecting'
        ? 'warning'
        : connectionStatus === 'error'
          ? 'error'
          : 'default';

  const morePopoverContent = (
    <div className={styles.morePopoverBody}>
      <div>
        <div className={styles.moreFieldLabel}>
          {t('observability.logs.levelsPlaceholder', undefined, 'Levels')}
        </div>
        <UISelect
          mode="multiple"
          className={styles.moreSelect}
          placeholder={t('observability.logs.levelsPlaceholder', undefined, 'Levels')}
          allowClear
          maxTagCount="responsive"
          value={selectedLevels}
          onChange={(values) =>
            updateParams({ level: Array.isArray(values) && values.length ? values.join(',') : null })
          }
          options={levelOptions}
        />
      </div>
      <div>
        <div className={styles.moreFieldLabel}>
          {t('observability.logs.groupByLabel', undefined, 'Group by')}
        </div>
        <UISelect
          className={styles.moreSelect}
          value={groupBy}
          onChange={(v) => updateParams({ groupBy: v === 'none' ? null : (v as string) })}
          options={groupByOptions}
        />
      </div>
    </div>
  );

  const hasWidenOption = viewMode === 'history' && (timeRange === '5m' || timeRange === '15m');

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.logs.title', undefined, 'Logs')}
        description={t('observability.logs.description', undefined, 'Structured platform logs and live stream')}
        actions={
          <div className={styles.headerActions}>
            <UISegmented
              value={originFilter === 'platform' ? 'actions' : 'all'}
              onChange={(value) => {
                updateParams({ origin: value === 'actions' ? 'platform' : null });
              }}
              options={[
                { label: t('observability.logs.scopeAll', undefined, 'All logs'), value: 'all' },
                { label: t('observability.logs.scopeActions', undefined, 'Actions'), value: 'actions' },
              ]}
            />
            <UISegmented
              value={viewMode}
              onChange={(value) => {
                setScrolledAway(false);
                setIsPaused(false);
                updateParams({ mode: value === 'live' ? 'live' : null });
              }}
              options={[
                { label: t('observability.logs.modeHistory', undefined, 'History'), value: 'history' },
                { label: t('observability.logs.modeLive', undefined, 'Live'), value: 'live' },
              ]}
            />
          </div>
        }
      />

      <div className={styles.stack}>
        {streamError && viewMode === 'live' && connectionStatus === 'error' && (
          <UIErrorState
            layout="panel"
            title={t('observability.logs.liveUnavailableTitle', undefined, 'Live log stream unavailable')}
            description={streamError.message}
            showRetry
            retryText={t('observability.logs.reconnect', undefined, 'Reconnect')}
            onRetry={reconnectStream}
          />
        )}

        {viewMode === 'history' && historyError && (
          <UIErrorState
            layout="panel"
            title={t('observability.logs.historyUnavailableTitle', undefined, 'Observability logs unavailable')}
            description={historyError.message}
            showRetry
            onRetry={() => setHistoryRefreshToken((v) => v + 1)}
          />
        )}

        <UIFilterBar
          className={styles.filterBar}
          activeFilterCount={activeFilterCount}
          onReset={clearAllFilters}
          search={
            <div ref={searchContainerRef} className={styles.searchWrap}>
              <UIInput
                value={searchInput}
                onChange={(value: string) => setSearchInput(value)}
                placeholder={viewMode === 'history'
                  ? t('observability.logs.searchHistoryPlaceholder', undefined, 'Search history…')
                  : t('observability.logs.searchLivePlaceholder', undefined, 'Search live logs…')}
                allowClear
                prefix={<UIIcon name="SearchOutlined" style={{ color: 'var(--text-tertiary)' }} />}
                suffix={!searchInput && !isMobile ? <UIKbd>/</UIKbd> : undefined}
                className={styles.searchInput}
              />
            </div>
          }
          primary={
            <UISegmented
              value={severityPreset === 'custom' ? undefined : severityPreset}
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
          }
          secondary={
            isMobile ? (
              <>
                <UISelect
                  mode="multiple"
                  placeholder={t('observability.logs.levelsPlaceholder', undefined, 'Levels')}
                  allowClear
                  maxTagCount="responsive"
                  value={selectedLevels}
                  onChange={(values) =>
                    updateParams({ level: Array.isArray(values) && values.length ? values.join(',') : null })
                  }
                  options={levelOptions}
                />
                <UISelect
                  placeholder={t('observability.logs.servicePlaceholder', undefined, 'Service')}
                  allowClear
                  value={serviceFilter ?? undefined}
                  onChange={(v) => updateParams({ service: (v as string) || null })}
                  options={serviceOptions}
                />
                <UISelect
                  placeholder={t('observability.logs.pluginPlaceholder', undefined, 'Plugin')}
                  allowClear
                  showSearch
                  value={pluginFilter ?? undefined}
                  onChange={(v) => updateParams({ plugin: (v as string) || null })}
                  options={pluginOptions}
                />
                {viewMode === 'history' && (
                  <UISelect
                    value={timeRange}
                    onChange={(v) => updateParams({ range: (v as string) || null, from: null, to: null })}
                    options={timeRangeOptions}
                  />
                )}
                <UISelect
                  value={groupBy}
                  onChange={(v) => updateParams({ groupBy: v === 'none' ? null : (v as string) })}
                  options={groupByOptions}
                />
              </>
            ) : (
              <>
                {viewMode === 'history' ? (
                  <UISelect
                    className={styles.timeRangeSelect}
                    style={{ width: 184 }}
                    value={timeRange}
                    onChange={(v) => updateParams({ range: (v as string) || null, from: null, to: null })}
                    options={timeRangeOptions}
                  />
                ) : (
                  <div className={styles.liveControls}>
                    <span className={styles.liveStatusPill} role="status" aria-live="polite">
                      <UIStatusMark tone={liveStatusTone} label={liveStatusLabel} />
                    </span>
                    <UIButton
                      size="small"
                      onClick={() => {
                        if (isPaused) {
                          handleJumpToLatest();
                        } else {
                          setIsPaused(true);
                        }
                      }}
                    >
                      {isPaused
                        ? t('observability.logs.resume', undefined, 'Resume')
                        : t('observability.logs.pause', undefined, 'Pause')}
                    </UIButton>
                    <UIButton size="small" variant="text" onClick={handleClearLiveLogs}>
                      {t('observability.logs.clear', undefined, 'Clear')}
                    </UIButton>
                  </div>
                )}
                <UISelect
                  className={styles.compactSelect}
                  style={{ width: 148 }}
                  placeholder={t('observability.logs.servicePlaceholder', undefined, 'Service')}
                  allowClear
                  value={serviceFilter ?? undefined}
                  onChange={(v) => updateParams({ service: (v as string) || null })}
                  options={serviceOptions}
                />
                <UISelect
                  className={styles.pluginSelect}
                  style={{ width: 180 }}
                  placeholder={t('observability.logs.pluginPlaceholder', undefined, 'Plugin')}
                  allowClear
                  showSearch
                  value={pluginFilter ?? undefined}
                  onChange={(v) => updateParams({ plugin: (v as string) || null })}
                  options={pluginOptions}
                />
                <UIPopover
                  open={moreOpen}
                  onOpenChange={setMoreOpen}
                  trigger="click"
                  placement="bottomRight"
                  content={morePopoverContent}
                >
                  <UIButton
                    className={styles.moreBtn}
                    icon={<UIIcon name="sliders-horizontal" size="sm" />}
                    variant={moreActiveCount > 0 ? 'default' : 'default'}
                  >
                    {moreActiveCount > 0
                      ? t('observability.logs.moreFiltersCount', { count: moreActiveCount }, 'More ({count})')
                      : t('observability.logs.moreFilters', undefined, 'More')}
                  </UIButton>
                </UIPopover>
              </>
            )
          }
        />

        {viewMode === 'live' && isMobile && (
          <div className={styles.liveControls}>
            <span className={styles.liveStatusPill} role="status" aria-live="polite">
              <UIStatusMark tone={liveStatusTone} label={liveStatusLabel} />
            </span>
            <UIButton
              size="small"
              onClick={() => (isPaused ? handleJumpToLatest() : setIsPaused(true))}
            >
              {isPaused
                ? t('observability.logs.resume', undefined, 'Resume')
                : t('observability.logs.pause', undefined, 'Pause')}
            </UIButton>
            <UIButton size="small" variant="text" onClick={handleClearLiveLogs}>
              {t('observability.logs.clear', undefined, 'Clear')}
            </UIButton>
          </div>
        )}

        {viewMode === 'history' && timeRange === 'custom' && (
          <div className={styles.customRangeWrap}>
            <UIRangePicker
              showTime
              value={customTimeRange}
              onChange={(dates) => {
                const pair = dates as [Dayjs, Dayjs] | null;
                if (pair?.[0] && pair?.[1]) {
                  updateParams({
                    range: 'custom',
                    from: pair[0].toISOString(),
                    to: pair[1].toISOString(),
                  });
                } else {
                  updateParams({ from: null, to: null });
                }
              }}
            />
          </div>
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
            <span className={summaryCounts.errors > 0 ? styles.summaryError : undefined}>
              {summaryCounts.exact ? '' : '~'}
              {t('observability.logs.errorCount', { count: summaryCounts.errors }, '{count, plural, one {# error} other {# errors}}')}
            </span>
            <span>·</span>
            <span className={summaryCounts.warnings > 0 ? styles.summaryWarning : undefined}>
              {summaryCounts.exact ? '' : '~'}
              {t('observability.logs.warningCount', { count: summaryCounts.warnings }, '{count, plural, one {# warning} other {# warnings}}')}
            </span>
            <span>·</span>
            <span>
              {summaryCounts.exact ? '' : '~'}
              {t('observability.logs.traceCount', { count: summaryCounts.traces }, '{count, plural, one {# trace} other {# traces}}')}
            </span>
            <span>·</span>
            <span>
              {summaryCounts.exact ? '' : '~'}
              {t('observability.logs.executionCount', { count: summaryCounts.executions }, '{count, plural, one {# execution} other {# executions}}')}
            </span>
          </div>
          <div className={styles.summaryRight}>
            <span className={styles.shortcutHints} aria-hidden="true">
              <span className={styles.shortcutHintItem}><UIKbd>J</UIKbd><UIKbd>K</UIKbd> {t('observability.logs.hintNavigate', undefined, 'move')}</span>
              <span className={styles.shortcutHintItem}><UIKbd>I</UIKbd> {t('observability.logs.hintInspect', undefined, 'inspect')}</span>
              <span className={styles.shortcutHintItem}><UIKbd>R</UIKbd> {t('observability.logs.hintRefresh', undefined, 'refresh')}</span>
            </span>
            {viewMode === 'history' && (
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
            <div className={styles.skeletonWrap}>
              <UISkeletonDetail
                variant="code"
                label={t('observability.logs.loading', undefined, 'Loading logs…')}
              />
            </div>
          ) : filteredLogs.length === 0 ? (
            <div className={styles.emptyWrap}>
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
              <UISpace wrap>
                {activeFilterCount > 0 && (
                  <UIButton size="small" onClick={clearAllFilters}>
                    {t('observability.logs.emptyClearFilters', undefined, 'Clear filters')}
                  </UIButton>
                )}
                {hasWidenOption && (
                  <UIButton
                    size="small"
                    onClick={() => updateParams({ range: '1h', from: null, to: null })}
                  >
                    {t('observability.logs.emptyWidenRange', undefined, 'Widen to 1h')}
                  </UIButton>
                )}
                {viewMode === 'history' && historyScanCursor !== undefined && (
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
                {viewMode === 'history' && historyIncomplete && historyNextScanCursor !== undefined && (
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
            </div>
          ) : groupBy === 'none' ? (
            <div
              ref={logScrollRef}
              className={styles.logScroll}
              onScroll={handleLogScroll}
              onKeyDown={handleListKeyDown}
              onPointerDown={handleListPointer}
            >
              {viewMode === 'history' && ((historyIncomplete && historyNextScanCursor !== undefined) || historyScanCursor !== undefined) && (
                <UIAlert
                  variant="info"
                  showIcon
                  className={styles.scanAlert}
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
                renderItem={(log, index) => {
                  const itemProps = getItemProps(index);
                  return (
                    <UIListItem
                      key={log.id ?? `${log.time}-${index}`}
                      data-log-row-index={index}
                      style={{ padding: 0, display: 'block' }}
                      onFocus={itemProps.onFocus}
                    >
                      <LogRow
                        log={log}
                        active={keyboardNavActive && index === activeIndex}
                        onInspect={setInspectedLog}
                      />
                    </UIListItem>
                  );
                }}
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
              {viewMode === 'live' && (scrolledAway || newWhilePausedCount > 0) && (
                <div className={styles.jumpLatestWrap}>
                  <UIButton
                    size="small"
                    variant="primary"
                    className={styles.jumpLatestBtn}
                    icon={<UIIcon name="arrow-down" size="sm" />}
                    onClick={handleJumpToLatest}
                  >
                    {newWhilePausedCount > 0
                      ? t('observability.logs.jumpToLatestCount', { count: newWhilePausedCount }, 'Jump to latest (+{count})')
                      : t('observability.logs.jumpToLatest', undefined, 'Jump to latest')}
                  </UIButton>
                </div>
              )}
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
    </UIPage>
  );
}
