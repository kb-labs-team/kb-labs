import * as React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIBox,
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIInput,
  UISegmented,
  UISelect,
  UISkeletonDetail,
  UIStatusBadge,
  UITag,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { authClient } from '@/auth/shared-client';
import { safeJsonStringify } from '../observability/utils/log-error';
import type { HostNodeRecord, HostNodeStatus } from './nodes-admin-page';
import styles from './platform-views.module.css';

export interface HostNodeLogItem {
  id: string;
  time: string;
  level: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  msg: string;
  source?: string;
  commitSeq?: number;
  logOrigin?: string;
  logKind?: string;
  projectId?: string;
  pluginId?: string;
  executionId?: string;
  leaseId?: string;
  leaseEpoch?: number;
  dispatchAttemptId?: string;
  reasonCode?: string;
  redactedByRbac?: boolean;
  [key: string]: unknown;
}

export interface NodeLogsDrawerProps {
  node: HostNodeRecord | null;
  open: boolean;
  projectNameById: Map<string, string>;
  onClose: () => void;
}

type LogOriginFilter = 'all' | 'host-agent' | 'execution' | 'gateway';
type LogLevelFilter = 'all' | 'warn' | 'error';
type StreamState = 'idle' | 'connecting' | 'connected' | 'reconnecting';

function formatCompactId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

function formatLogClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function statusBadgeVariant(status: HostNodeStatus): 'success' | 'warning' | 'default' {
  if (status === 'online') return 'success';
  if (status === 'draining' || status === 'reconnecting') return 'warning';
  return 'default';
}

function levelTagVariant(level: HostNodeLogItem['level']): 'error' | 'warning' | 'info' | 'default' {
  if (level === 'error' || level === 'fatal') return 'error';
  if (level === 'warn') return 'warning';
  if (level === 'info') return 'info';
  return 'default';
}

function resolveOrigin(item: HostNodeLogItem): 'host-agent' | 'execution' | 'gateway' {
  if (item.logOrigin === 'execution' || item.logKind === 'execution') return 'execution';
  if (item.logOrigin === 'host-agent' || item.source === 'host-agent') return 'host-agent';
  return 'gateway';
}

export function NodeLogsDrawer({
  node,
  open,
  projectNameById,
  onClose,
}: NodeLogsDrawerProps) {
  const { t } = useLocale();
  const navigate = useNavigate();
  const [mode, setMode] = React.useState<'history' | 'live'>('history');
  const [originFilter, setOriginFilter] = React.useState<LogOriginFilter>('all');
  const [levelFilter, setLevelFilter] = React.useState<LogLevelFilter>('all');
  const [searchQuery, setSearchQuery] = React.useState('');
  const [logs, setLogs] = React.useState<HostNodeLogItem[]>([]);
  const [accessibleProjectIds, setAccessibleProjectIds] = React.useState<string[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [hasMore, setHasMore] = React.useState(false);
  const [incomplete, setIncomplete] = React.useState(false);
  const [windowTotal, setWindowTotal] = React.useState(0);
  const [currentScanCursor, setCurrentScanCursor] = React.useState<number | undefined>(undefined);
  const [nextOffset, setNextOffset] = React.useState(0);
  const [nextScanCursor, setNextScanCursor] = React.useState<number | undefined>(undefined);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshTick, setRefreshTick] = React.useState(0);
  const [expandedId, setExpandedId] = React.useState<string | null>(null);
  const [streamState, setStreamState] = React.useState<StreamState>('idle');
  const [autoScrollPaused, setAutoScrollPaused] = React.useState(false);
  const [pendingNewCount, setPendingNewCount] = React.useState(0);
  const [selectedProjectJump, setSelectedProjectJump] = React.useState<string | undefined>(undefined);

  const listRef = React.useRef<HTMLDivElement | null>(null);
  const autoScrollPausedRef = React.useRef(false);
  autoScrollPausedRef.current = autoScrollPaused;
  const latestCommitSeqRef = React.useRef<number>(0);
  const requestGenerationRef = React.useRef<number>(0);
  const loadMoreControllerRef = React.useRef<AbortController | null>(null);

  const resetAndFetchDeps = `${node?.hostId ?? ''}|${originFilter}|${levelFilter}|${searchQuery}`;

  React.useEffect(() => {
    requestGenerationRef.current += 1;
    loadMoreControllerRef.current?.abort();
    loadMoreControllerRef.current = null;
    setLogs([]);
    setExpandedId(null);
    setPendingNewCount(0);
    setAutoScrollPaused(false);
    setSelectedProjectJump(undefined);
    setHasMore(false);
    setIncomplete(false);
    setWindowTotal(0);
    setCurrentScanCursor(undefined);
    setNextOffset(0);
    setNextScanCursor(undefined);
    setLoadingMore(false);
    latestCommitSeqRef.current = 0;
  }, [node?.hostId]);

  const fetchHistory = React.useCallback(async (
    signal?: AbortSignal,
    opts?: { append?: boolean; offset?: number; scanCursor?: number },
  ) => {
    if (!node) return;
    const isAppend = Boolean(opts?.append);
    let reqGeneration: number;
    if (isAppend) {
      reqGeneration = requestGenerationRef.current;
      setLoadingMore(true);
    } else {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
      reqGeneration = requestGenerationRef.current + 1;
      requestGenerationRef.current = reqGeneration;
      setLoadingMore(false);
      setLoading(true);
    }
    setError(null);
    try {
      const requestOffset = opts?.offset ?? 0;
      const params = new URLSearchParams({ limit: '100', offset: String(requestOffset) });
      if (opts?.scanCursor !== undefined) params.set('scanCursor', String(opts.scanCursor));
      if (originFilter !== 'all') params.set('origin', originFilter);
      if (levelFilter === 'warn') params.set('level', 'warn,error,fatal');
      if (levelFilter === 'error') params.set('level', 'error,fatal');
      if (searchQuery.trim()) params.set('search', searchQuery.trim());

      const payload = await authClient.fetch<{
        data?: {
          logs?: HostNodeLogItem[];
          total?: number;
          hasMore?: boolean;
          incomplete?: boolean;
          nextScanCursor?: number;
          accessibleProjects?: Array<{ projectId: string }>;
        };
        logs?: HostNodeLogItem[];
        total?: number;
        hasMore?: boolean;
        incomplete?: boolean;
        nextScanCursor?: number;
        accessibleProjects?: Array<{ projectId: string }>;
      }>(`/hosts/${encodeURIComponent(node.hostId)}/logs?${params.toString()}`, { signal });
      if (signal?.aborted || reqGeneration !== requestGenerationRef.current) {
        return;
      }
      const inner = payload?.data ?? payload ?? {};
      const items = Array.isArray(inner.logs) ? inner.logs : [];
      const projects = Array.isArray(inner.accessibleProjects)
        ? inner.accessibleProjects.map((entry) => entry.projectId).filter(Boolean)
        : [];
      setLogs((prev) => {
        if (!isAppend) return items;
        const seen = new Set(prev.map((existing) => existing.id));
        const next = [...prev];
        for (const item of items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            next.push(item);
          }
        }
        return next;
      });
      setAccessibleProjectIds((prev) =>
        isAppend ? Array.from(new Set([...prev, ...projects])) : projects,
      );
      const totalInWindow = typeof inner.total === 'number' ? inner.total : requestOffset + items.length;
      setWindowTotal(totalInWindow);
      setCurrentScanCursor(opts?.scanCursor);
      setHasMore(Boolean(inner.hasMore));
      setIncomplete(Boolean(inner.incomplete));
      setNextScanCursor(typeof inner.nextScanCursor === 'number' ? inner.nextScanCursor : undefined);
      setNextOffset(requestOffset + items.length);
      for (const item of items) {
        if (typeof item.commitSeq === 'number' && item.commitSeq > latestCommitSeqRef.current) {
          latestCommitSeqRef.current = item.commitSeq;
        }
      }
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError' || signal?.aborted || reqGeneration !== requestGenerationRef.current) {
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqGeneration === requestGenerationRef.current) {
        if (isAppend) {
          setLoadingMore(false);
        } else {
          setLoading(false);
        }
      }
    }
  }, [node, originFilter, levelFilter, searchQuery]);

  const handleLoadMore = React.useCallback(() => {
    if (!node || loading || loadingMore) return;
    loadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    loadMoreControllerRef.current = controller;
    if (nextOffset < windowTotal) {
      void fetchHistory(controller.signal, {
        append: true,
        offset: nextOffset,
        scanCursor: currentScanCursor,
      });
      return;
    }
    if (incomplete && nextScanCursor !== undefined) {
      void fetchHistory(controller.signal, {
        append: true,
        offset: 0,
        scanCursor: nextScanCursor,
      });
      return;
    }
    void fetchHistory(controller.signal, {
      append: true,
      offset: nextOffset,
      scanCursor: currentScanCursor,
    });
  }, [node, loading, loadingMore, nextOffset, windowTotal, currentScanCursor, incomplete, nextScanCursor, fetchHistory]);

  React.useEffect(() => {
    if (!open || !node) return;
    const controller = new AbortController();
    void fetchHistory(controller.signal);
    return () => {
      controller.abort();
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
    };
  }, [open, node, resetAndFetchDeps, refreshTick, fetchHistory]);

  // Live SSE via same-origin cookie session (no token in query string).
  React.useEffect(() => {
    if (!open || !node || mode !== 'live') {
      setStreamState('idle');
      return;
    }

    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let activeController: AbortController | null = null;

    const connect = async (isReconnect: boolean): Promise<void> => {
      if (closed) return;
      setStreamState(isReconnect ? 'reconnecting' : 'connecting');
      const controller = new AbortController();
      activeController = controller;
      const params = new URLSearchParams();
      if (originFilter !== 'all') params.set('origin', originFilter);
      if (levelFilter === 'warn') params.set('level', 'warn');
      if (levelFilter === 'error') params.set('level', 'error');

      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (latestCommitSeqRef.current > 0) {
        headers['Last-Event-ID'] = String(latestCommitSeqRef.current);
      }

      try {
        // Use the same `/api` Gateway proxy prefix as `authClient` and verify SSE Content-Type.
        const res = await fetch(
          `/api/hosts/${encodeURIComponent(node.hostId)}/logs/stream?${params.toString()}`,
          { headers, credentials: 'same-origin', signal: controller.signal },
        );
        const contentType = res.headers.get('content-type') ?? '';
        if (!res.ok || !res.body || !contentType.includes('text/event-stream')) {
          throw new Error(`Unexpected SSE response (HTTP ${res.status})`);
        }
        setStreamState('connected');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            let dataLine = '';
            for (const line of frame.split('\n')) {
              if (line.startsWith('id:')) {
                const parsed = Number.parseInt(line.slice(3).trim(), 10);
                if (Number.isFinite(parsed) && parsed > latestCommitSeqRef.current) {
                  latestCommitSeqRef.current = parsed;
                }
              } else if (line.startsWith('data:')) {
                dataLine += line.slice(5).trim();
              }
            }
            if (!dataLine) continue;
            try {
              const incoming = JSON.parse(dataLine) as HostNodeLogItem;
              if (searchQuery.trim()) {
                const needle = searchQuery.trim().toLowerCase();
                const hay = incoming.redactedByRbac
                  ? `${incoming.executionId ?? ''} ${incoming.projectId ?? ''}`.toLowerCase()
                  : `${incoming.msg} ${incoming.executionId ?? ''} ${incoming.projectId ?? ''} ${incoming.pluginId ?? ''}`.toLowerCase();
                if (!hay.includes(needle)) continue;
              }
              setLogs((prev) => {
                if (prev.some((existing) => existing.id === incoming.id)) {
                  return prev;
                }
                return [incoming, ...prev].slice(0, 300);
              });
              if (autoScrollPausedRef.current) {
                setPendingNewCount((count) => count + 1);
              }
            } catch {
              // Ignore malformed SSE event payload.
            }
          }
        }
      } catch {
        // Reconnect below unless closed.
      }
      if (!closed && !controller.signal.aborted) {
        setStreamState('reconnecting');
        reconnectTimer = setTimeout(() => {
          void connect(true);
        }, 2000);
      }
    };

    void connect(false);

    return () => {
      closed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      activeController?.abort();
    };
  }, [open, node, mode, originFilter, levelFilter, searchQuery]);

  const statusLabel = (status: HostNodeStatus): string => {
    switch (status) {
      case 'online':
        return t('admin.nodes.status.online', undefined, 'Online');
      case 'draining':
        return t('admin.nodes.status.draining', undefined, 'Draining');
      case 'reconnecting':
        return t('admin.nodes.status.reconnecting', undefined, 'Reconnecting');
      case 'offline':
      default:
        return t('admin.nodes.status.offline', undefined, 'Offline');
    }
  };

  const originLabel = (origin: 'host-agent' | 'execution' | 'gateway'): string => {
    if (origin === 'host-agent') return t('admin.nodes.logs.originAgent', undefined, 'Agent');
    if (origin === 'execution') return t('admin.nodes.logs.originExecution', undefined, 'Execution');
    return t('admin.nodes.logs.originGateway', undefined, 'Gateway');
  };

  const handleListScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const isAtTop = el.scrollTop < 24;
    if (isAtTop) {
      setAutoScrollPaused(false);
      setPendingNewCount(0);
    } else if (!autoScrollPaused && mode === 'live') {
      setAutoScrollPaused(true);
    }
  };

  const renderProjectJumpCta = () => {
    if (!node) return null;
    if (accessibleProjectIds.length === 1) {
      const pid = accessibleProjectIds[0]!;
      const label = projectNameById.get(pid) ?? formatCompactId(pid);
      return (
        <UIButton
          size="sm"
          variant="primary"
          icon={<UIIcon name="scroll-text" size="xs" />}
          onClick={() =>
            navigate(`/observability/logs?projectId=${encodeURIComponent(pid)}&nodeId=${encodeURIComponent(node.hostId)}`)
          }
        >
          {t('admin.nodes.logs.openProjectLogs', { project: label }, `Open ${label} logs`)}
        </UIButton>
      );
    }
    if (accessibleProjectIds.length > 1) {
      const options = accessibleProjectIds.map((pid) => ({
        value: pid,
        label: projectNameById.get(pid) ?? formatCompactId(pid),
      }));
      return (
        <div className={styles.logsHeaderActions}>
          <UISelect
            aria-label={t('admin.nodes.logs.openProjectLogsMenu', undefined, 'Open project logs')}
            placeholder={t('admin.nodes.logs.openProjectLogsMenu', undefined, 'Open project logs')}
            value={selectedProjectJump}
            onChange={(val) => setSelectedProjectJump(val ? String(val) : undefined)}
            options={options}
            style={{ minWidth: 160 }}
          />
          {selectedProjectJump && (
            <UIButton
              size="sm"
              variant="primary"
              aria-label={t('admin.nodes.logs.openProjectLogsMenu', undefined, 'Open project logs')}
              icon={<UIIcon name="scroll-text" size="sm" />}
              onClick={() =>
                navigate(`/observability/logs?projectId=${encodeURIComponent(selectedProjectJump)}&nodeId=${encodeURIComponent(node.hostId)}`)
              }
            />
          )}
        </div>
      );
    }
    return (
      <UITooltip
        title={t(
          'admin.nodes.logs.noAccessibleProjectsTooltip',
          undefined,
          'No accessible project logs exist for this node yet. Platform lifecycle events remain available here.',
        )}
      >
        <span>
          <UIButton size="small" disabled>
            {t('admin.nodes.logs.openProjectLogsMenu', undefined, 'Open project logs')}
          </UIButton>
        </span>
      </UITooltip>
    );
  };

  return (
    <UIDrawer
      open={open && node !== null}
      onClose={onClose}
      width={680}
      height="88dvh"
      mobileBottomSheet
      title={t('admin.nodes.logs.title', undefined, 'Node logs')}
    >
      {node && (
        <div className={styles.logsDrawerBody}>
          <div className={styles.logsHeaderMeta}>
            <div className={styles.logsHeaderIdentity}>
              <div className={styles.logEntryTop}>
                <span className={styles.nodeName}>{node.name}</span>
                <UIStatusBadge
                  status={node.status}
                  variant={statusBadgeVariant(node.status)}
                  label={statusLabel(node.status)}
                />
              </div>
              <div className={styles.nodeSubline}>
                <code className={styles.monoId}>{node.hostId}</code>
                <UICopyButton value={node.hostId} size="small" />
              </div>
            </div>
            {renderProjectJumpCta()}
          </div>

          <div className={styles.logsToolbar}>
            <UISegmented
              value={mode}
              onChange={(val) => setMode(val === 'live' ? 'live' : 'history')}
              options={[
                { value: 'history', label: t('admin.nodes.logs.modeHistory', undefined, 'History') },
                { value: 'live', label: t('admin.nodes.logs.modeLive', undefined, 'Live') },
              ]}
            />
            <UISelect
              aria-label={t('admin.nodes.logs.originAll', undefined, 'All origins')}
              value={originFilter}
              onChange={(val) => setOriginFilter((val as LogOriginFilter) || 'all')}
              style={{ minWidth: 132 }}
              options={[
                { value: 'all', label: t('admin.nodes.logs.originAll', undefined, 'All origins') },
                { value: 'host-agent', label: t('admin.nodes.logs.originAgent', undefined, 'Agent') },
                { value: 'execution', label: t('admin.nodes.logs.originExecution', undefined, 'Execution') },
                { value: 'gateway', label: t('admin.nodes.logs.originGateway', undefined, 'Gateway') },
              ]}
            />
            <UISelect
              aria-label={t('admin.nodes.logs.levelAll', undefined, 'All levels')}
              value={levelFilter}
              onChange={(val) => setLevelFilter((val as LogLevelFilter) || 'all')}
              style={{ minWidth: 132 }}
              options={[
                { value: 'all', label: t('admin.nodes.logs.levelAll', undefined, 'All levels') },
                { value: 'warn', label: t('admin.nodes.logs.levelWarn', undefined, 'Warnings+') },
                { value: 'error', label: t('admin.nodes.logs.levelError', undefined, 'Errors') },
              ]}
            />
            <UIInput
              className={styles.logsSearchInput}
              value={searchQuery}
              onChange={(val: string) => setSearchQuery(val)}
              placeholder={t('admin.nodes.logs.searchPlaceholder', undefined, 'Search messages and IDs…')}
              allowClear
              prefix={<UIIcon name="search" size="sm" color="tertiary" />}
            />
            <UIButton
              size="small"
              variant="text"
              loading={loading}
              onClick={() => setRefreshTick((v) => v + 1)}
              aria-label={t('admin.nodes.refresh', undefined, 'Refresh')}
            >
              <UIIcon name="refresh" size="sm" />
            </UIButton>
          </div>

          {(node.status === 'offline' || node.status === 'draining' || mode === 'live' || autoScrollPaused) && (
            <div className={styles.logsStatusBanner}>
              <span>
                {mode === 'live'
                  ? streamState === 'connected'
                    ? t('admin.nodes.logs.streamConnected', undefined, 'Connected')
                    : streamState === 'reconnecting'
                      ? t('admin.nodes.logs.streamReconnecting', undefined, 'Reconnecting…')
                      : t('admin.nodes.logs.streamConnecting', undefined, 'Connecting…')
                  : node.status === 'offline'
                    ? t('admin.nodes.logs.offlineHint', undefined, 'Node is offline — showing persisted platform history.')
                    : t('admin.nodes.logs.drainingHint', undefined, 'Node is draining — showing in-flight tasks and lifecycle events.')}
              </span>
              {autoScrollPaused && pendingNewCount > 0 && (
                <UIButton
                  size="small"
                  variant="text"
                  onClick={() => {
                    setAutoScrollPaused(false);
                    setPendingNewCount(0);
                    if (listRef.current) listRef.current.scrollTop = 0;
                  }}
                >
                  {t('admin.nodes.logs.pausedAutoScroll', { count: pendingNewCount }, `${pendingNewCount} new`)}
                </UIButton>
              )}
            </div>
          )}

          {error && (
            <UIErrorState
              layout="panel"
              title={t('admin.nodes.logs.loadErrorTitle', undefined, 'Failed to load node logs')}
              description={error}
              onRetry={() => setRefreshTick((v) => v + 1)}
            />
          )}

          {loading && logs.length === 0 ? (
            <UISkeletonDetail variant="code" label={t('admin.nodes.logs.loading', undefined, 'Loading node logs…')} />
          ) : logs.length === 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'center' }}>
              <UIEmptyState
                title={t('admin.nodes.logs.emptyTitle', undefined, 'No events yet')}
                description={
                  incomplete && nextScanCursor !== undefined
                    ? t('admin.nodes.logs.emptyScanWindow', undefined, 'No matches in the scanned window. Load older logs to continue searching.')
                    : t('admin.nodes.logs.emptyDescription', undefined, 'No lifecycle or execution events match the active filters for this node.')
                }
              />
              {mode === 'history' && incomplete && nextScanCursor !== undefined && (
                <UIButton size="small" loading={loadingMore} onClick={handleLoadMore}>
                  {t('admin.nodes.logs.scanOlder', undefined, 'Scan older logs')}
                </UIButton>
              )}
            </div>
          ) : (
            <div
              ref={listRef}
              className={styles.logsList}
              onScroll={handleListScroll}
            >
              {logs.map((item) => {
                const origin = resolveOrigin(item);
                const isExpanded = expandedId === item.id;
                const projectName = item.projectId
                  ? projectNameById.get(item.projectId) ?? formatCompactId(item.projectId)
                  : undefined;
                return (
                  <div key={item.id} className={styles.logEntryCard}>
                    <div className={styles.logEntryTop}>
                      <span className={styles.logTime}>{formatLogClock(item.time)}</span>
                      <UITag variant={levelTagVariant(item.level)}>{item.level.toUpperCase()}</UITag>
                      <UITag variant={origin === 'execution' ? 'info' : 'default'}>
                        {originLabel(origin)}
                      </UITag>
                      {projectName && <span className={styles.mutedText}>{projectName}</span>}
                      {item.pluginId && !item.redactedByRbac && (
                        <code className={styles.monoId}>{item.pluginId}</code>
                      )}
                    </div>
                    <div className={item.redactedByRbac ? styles.logMessageRedacted : styles.logMessage}>
                      {item.redactedByRbac
                        ? t('admin.nodes.logs.rbacRedacted', undefined, 'Content hidden by project or plugin access policy.')
                        : item.msg}
                    </div>
                    <div className={styles.logEntryMeta}>
                      <div className={styles.logEntryLinks}>
                        {item.executionId && (
                          <code className={styles.monoId}>{formatCompactId(item.executionId)}</code>
                        )}
                        {item.executionId && item.projectId && accessibleProjectIds.includes(item.projectId) && (
                          <Link
                            to={`/observability/logs?projectId=${encodeURIComponent(item.projectId)}&executionId=${encodeURIComponent(item.executionId)}&nodeId=${encodeURIComponent(node.hostId)}`}
                          >
                            {t('admin.nodes.logs.openExecutionLogs', undefined, 'Open execution in Logs')}
                          </Link>
                        )}
                      </div>
                      <UIButton
                        size="small"
                        variant="text"
                        onClick={() => setExpandedId(isExpanded ? null : item.id)}
                      >
                        {t('admin.nodes.logs.detailsToggle', undefined, 'Details')}
                      </UIButton>
                    </div>
                    {isExpanded && (
                      <div className={styles.logDetailsBlock}>
                        <UICodeBlock
                          title={t('admin.nodes.logs.rawJsonTitle', undefined, 'Log record JSON')}
                          language="json"
                          code={safeJsonStringify(item, 2)}
                          copyable
                          defaultWrap
                        />
                      </div>
                    )}
                  </div>
                );
              })}
              {mode === 'history' && (nextOffset < windowTotal || hasMore || (incomplete && nextScanCursor !== undefined)) && (
                <UIBox pt={2} pb={2} style={{ display: 'flex', justifyContent: 'center' }}>
                  <UIButton size="small" loading={loadingMore} onClick={handleLoadMore}>
                    {nextOffset < windowTotal
                      ? t('admin.nodes.logs.loadMore', undefined, 'Load more')
                      : incomplete && nextScanCursor !== undefined
                        ? t('admin.nodes.logs.scanOlder', undefined, 'Scan older logs')
                        : t('admin.nodes.logs.loadMore', undefined, 'Load more')}
                  </UIButton>
                </UIBox>
              )}
            </div>
          )}
        </div>
      )}
    </UIDrawer>
  );
}
