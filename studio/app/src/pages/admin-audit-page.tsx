/**
 * @module @kb-labs/studio-app/pages/admin-audit-page
 *
 * Unified platform Audit Log page (`/admin/audit`, S-474).
 * Reads directly from the single `logs` store via Gateway `/api/v1/admin/logs`,
 * using Studio UI Kit (`UIFilterBar`, `UISegmented`, `UIInput`, `UISelect`,
 * `UICopyButton`, `UIDrawer`), URL-synced filters, presets, Export JSON with
 * truncation notice, responsive desktop table / mobile inset grouped list,
 * and right inspector drawer featuring compact RBAC diffs, pinned links, and
 * `logs:read`-gated correlated logs.
 */

import * as React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  UIAccordion,
  UIButton,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIInput,
  UIPage,
  UIPageHeader,
  UISelect,
  UITable,
  UITabs,
  UITag,
  type UITableColumn,
} from '@kb-labs/studio-ui-kit';
import { useLocale } from '@kb-labs/studio-hooks';
import type { AdminAuditLogsQuery, LogRecord } from '@kb-labs/studio-data-client';
import { useAuth } from '../auth/auth-provider';
import { authClient } from '../auth/shared-client';
import { getStudioAccess } from '../auth/studio-access';
import { useDataSources } from '../providers/data-sources-provider';
import styles from './admin-audit-page.module.css';

type AuditPreset = 'all' | 'denials' | 'access' | 'plugins';
type TimeRangeKey = '1h' | '24h' | '7d' | '30d' | 'custom';

interface ActorOption {
  id: string;
  label: string;
}

const PRESET_FILTERS: Record<AuditPreset, Pick<AdminAuditLogsQuery, 'event' | 'outcome'>> = {
  all: {},
  denials: { outcome: 'denied' },
  access: { event: 'auth.*,rbac.*,iam.*,owner.*,user.*,automation.*' },
  plugins: { event: 'plugin.*,mcp.*,workflow.*' },
};

const RANGE_MS: Record<Exclude<TimeRangeKey, 'custom'>, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

function renderEventCode(event: string | undefined, fallback?: string): React.ReactNode {
  const code = event || fallback || '—';
  const dot = code.indexOf('.');
  if (dot <= 0 || dot === code.length - 1) {
    return <span className={`${styles.mono} ${styles.eventAction}`}>{code}</span>;
  }
  return (
    <span className={styles.mono}>
      <span className={styles.eventNamespace}>{code.slice(0, dot + 1)}</span>
      <span className={styles.eventAction}>{code.slice(dot + 1)}</span>
    </span>
  );
}

function outcomeTagColor(outcome: string | undefined): 'success' | 'error' | 'warning' | 'default' {
  if (outcome === 'success' || outcome === 'allow') {return 'success';}
  if (outcome === 'denied' || outcome === 'deny' || outcome === 'failure') {return 'error';}
  if (outcome === 'cancelled') {return 'warning';}
  return 'default';
}

function formatAbsoluteTime(isoOrTs: string | number | undefined): string {
  if (isoOrTs === undefined) {return '—';}
  const d = new Date(isoOrTs);
  if (Number.isNaN(d.getTime())) {return String(isoOrTs);}
  return `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}

function extractDiff(details: unknown): { added: string[]; removed: string[] } | null {
  if (!details || typeof details !== 'object') {return null;}
  const diff = (details as { diff?: unknown }).diff;
  if (!diff || typeof diff !== 'object') {return null;}
  const added = Array.isArray((diff as { added?: unknown }).added)
    ? ((diff as { added: unknown[] }).added.filter((x): x is string => typeof x === 'string'))
    : [];
  const removed = Array.isArray((diff as { removed?: unknown }).removed)
    ? ((diff as { removed: unknown[] }).removed.filter((x): x is string => typeof x === 'string'))
    : [];
  if (added.length === 0 && removed.length === 0) {return null;}
  return { added, removed };
}

function downloadJsonFile(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function buildPinnedUrl(record: LogRecord, currentParams: URLSearchParams): string {
  const evId = record.eventId ?? record.id ?? '';
  const ts = record.timestamp ?? Date.parse(record.time);
  const params = new URLSearchParams(currentParams);
  params.set('eventId', evId);
  if (Number.isFinite(ts)) {
    params.set('from', new Date(ts - 60 * 60 * 1000).toISOString());
    params.set('to', new Date(ts + 60 * 60 * 1000).toISOString());
    params.set('range', 'custom');
  }
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  const pathname = typeof window === 'undefined' ? '/admin/audit' : window.location.pathname;
  return `${origin}${pathname}?${params.toString()}`;
}

function buildRelatedLogsHref(record: LogRecord): string | null {
  const params = new URLSearchParams();
  if (record.projectId) {params.set('projectId', record.projectId);}
  if (record.traceId) {params.set('traceId', record.traceId);}
  else if (record.requestId) {params.set('requestId', record.requestId);}
  else if (record.executionId) {params.set('executionId', record.executionId);}
  else if (record.runId) {params.set('runId', record.runId);}
  else {return null;}
  params.set('range', 'all');
  return `/observability/logs?${params.toString()}`;
}

export function AdminAuditPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);
  const sources = useDataSources();
  const [searchParams, setSearchParams] = useSearchParams();

  const preset = (searchParams.get('preset') as AuditPreset | null) ?? 'all';
  const actorId = searchParams.get('actorId') ?? '';
  const projectFilter = searchParams.get('projectId') ?? '';
  const eventFilter = searchParams.get('event') ?? '';
  const outcomeFilter = searchParams.get('outcome') ?? '';
  const searchQuery = searchParams.get('search') ?? '';
  const fromParam = searchParams.get('from') ?? '';
  const toParam = searchParams.get('to') ?? '';
  const rangeParam = (searchParams.get('range') as TimeRangeKey | null) ?? (fromParam || toParam ? 'custom' : '24h');
  const selectedEventId = searchParams.get('eventId') ?? '';

  const [rows, setRows] = React.useState<LogRecord[]>([]);
  const [hasMore, setHasMore] = React.useState(false);
  const [nextCursor, setNextCursor] = React.useState<string | undefined>(undefined);
  const [mode, setMode] = React.useState<'local' | 'secured'>(access.isLocal ? 'local' : 'secured');
  const [degraded, setDegraded] = React.useState(false);
  const [loading, setLoading] = React.useState(true);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [refreshTick, setRefreshTick] = React.useState(0);

  const [exporting, setExporting] = React.useState(false);
  const [exportNotice, setExportNotice] = React.useState<{ type: 'warning' | 'error'; message: string } | null>(null);

  const [actors, setActors] = React.useState<ActorOption[]>([]);
  const [projects, setProjects] = React.useState<Array<{ id: string; name: string }>>([]);
  const [pinnedRecord, setPinnedRecord] = React.useState<LogRecord | null>(null);
  const [relatedLogs, setRelatedLogs] = React.useState<LogRecord[]>([]);
  const [relatedLoading, setRelatedLoading] = React.useState(false);
  const [relatedError, setRelatedError] = React.useState<string | null>(null);
  const [mobileFiltersOpen, setMobileFiltersOpen] = React.useState(false);

  const isLocalMode = mode === 'local' || access.isLocal;

  const formatActorType = React.useCallback((actorType: string | undefined): string => {
    switch (actorType) {
      case 'system': return t('admin.audit.actorTypes.system', undefined, 'System');
      case 'user': return t('admin.audit.actorTypes.user', undefined, 'User');
      case 'machine': return t('admin.audit.actorTypes.machine', undefined, 'Machine');
      case 'automation': return t('admin.audit.actorTypes.automation', undefined, 'Automation');
      case 'anonymous': return t('admin.audit.actorTypes.anonymous', undefined, 'Anonymous');
      case 'local': return t('admin.audit.actorTypes.local', undefined, 'Local operator');
      default: return actorType ?? '';
    }
  }, [t]);

  const formatOutcome = React.useCallback((outcome: string | undefined): string => {
    switch (outcome) {
      case 'success':
      case 'allow':
        return t('admin.audit.outcomeSuccess', undefined, 'Success');
      case 'denied':
      case 'deny':
        return t('admin.audit.outcomeDenied', undefined, 'Denied');
      case 'failure':
        return t('admin.audit.outcomeFailure', undefined, 'Failure');
      case 'cancelled':
        return t('admin.audit.outcomeCancelled', undefined, 'Cancelled');
      default:
        return outcome || '—';
    }
  }, [t]);

  const actorLabelById = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const actor of actors) {
      map.set(actor.id, actor.label);
    }
    return map;
  }, [actors]);

  const resolveActorDisplay = React.useCallback((row: LogRecord): { primary: string; secondary: string | null } => {
    const localizedType = formatActorType(row.actorType);
    if (row.actorLabel) {
      return { primary: row.actorLabel, secondary: localizedType || null };
    }
    if (row.actorId) {
      const directoryLabel = actorLabelById.get(row.actorId);
      return { primary: directoryLabel || row.actorId, secondary: localizedType || null };
    }
    if (localizedType) {
      return { primary: localizedType, secondary: null };
    }
    return { primary: '—', secondary: null };
  }, [actorLabelById, formatActorType]);

  const activeFilterCount =
    (!isLocalMode && actorId ? 1 : 0) +
    (projectFilter ? 1 : 0) +
    (eventFilter ? 1 : 0) +
    (outcomeFilter ? 1 : 0) +
    (rangeParam !== '24h' ? 1 : 0);

  const hasActiveFilters = Boolean(
    preset !== 'all' ||
      (!isLocalMode && actorId) ||
      projectFilter ||
      eventFilter ||
      outcomeFilter ||
      searchQuery.trim() ||
      fromParam ||
      toParam,
  );

  const updateParams = React.useCallback(
    (patch: Record<string, string | null>) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) {
          if (v === null || v === '') {next.delete(k);}
          else {next.set(k, v);}
        }
        return next;
      }, { replace: true });
    },
    [setSearchParams],
  );

  const resetFilters = React.useCallback(() => {
    setSearchParams(new URLSearchParams(), { replace: true });
  }, [setSearchParams]);

  const buildQuery = React.useCallback(
    (cursor?: string): AdminAuditLogsQuery => {
      const presetSpec = PRESET_FILTERS[preset] ?? PRESET_FILTERS.all;
      const query: AdminAuditLogsQuery = {
        origin: 'platform',
        limit: 50,
      };
      if (eventFilter.trim()) {query.event = eventFilter.trim();}
      else if (presetSpec.event) {query.event = presetSpec.event;}
      if (outcomeFilter.trim()) {query.outcome = outcomeFilter.trim();}
      else if (presetSpec.outcome) {query.outcome = presetSpec.outcome;}
      if (actorId.trim()) {query.actorId = actorId.trim();}
      if (projectFilter.trim()) {query.projectId = projectFilter.trim();}
      if (searchQuery.trim()) {query.search = searchQuery.trim();}
      if (fromParam) {query.from = fromParam;}
      if (toParam) {query.to = toParam;}
      if (!fromParam && !toParam && rangeParam !== 'custom') {
        query.from = new Date(Date.now() - RANGE_MS[rangeParam]).toISOString();
      }
      if (cursor) {query.cursor = cursor;}
      return query;
    },
    [preset, eventFilter, outcomeFilter, actorId, projectFilter, searchQuery, fromParam, toParam, rangeParam],
  );

  // Load accessible projects for optional projectId filter
  React.useEffect(() => {
    const listProjects = sources.projects?.listProjects;
    if (!listProjects) {return;}
    let cancelled = false;
    void (async () => {
      try {
        const list = await listProjects.call(sources.projects);
        if (cancelled || !Array.isArray(list)) {return;}
        setProjects(list.map((p) => ({ id: p.id, name: p.name || p.id })));
      } catch {
        // Optional filter degrades cleanly if projects endpoint unavailable
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sources.projects]);

  // Load actor directory only when caller has `users:read`
  React.useEffect(() => {
    if (!access.canViewUsers || access.isLocal) {return;}
    let cancelled = false;
    void (async () => {
      try {
        const res = await authClient.fetch<{ users?: Array<{ userId: string; displayName?: string; email?: string }> }>('/auth/users');
        if (cancelled || !Array.isArray(res?.users)) {return;}
        setActors(
          res.users.map((u) => ({
            id: u.userId,
            label: u.displayName || u.email || u.userId,
          })),
        );
      } catch {
        // Gracefully fall back to text input if directory call fails
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [access.canViewUsers, access.isLocal]);

  // Fetch initial page whenever filters change
  React.useEffect(() => {
    let cancelled = false;
    const queryFn = sources.observability.queryAdminLogs?.bind(sources.observability);
    if (!queryFn) {
      setLoading(false);
      setDegraded(true);
      setRows([]);
      return;
    }

    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const data = await queryFn(buildQuery());
        if (cancelled) {return;}
        setRows(Array.isArray(data.logs) ? data.logs : []);
        setHasMore(Boolean(data.hasMore));
        setNextCursor(data.nextCursor);
        setMode(data.mode);
        setDegraded(Boolean(data.degraded));
      } catch (err) {
        if (cancelled) {return;}
        setError(err instanceof Error ? err.message : t('admin.audit.loadError', undefined, 'Failed to load audit events'));
        setRows([]);
        setHasMore(false);
        setNextCursor(undefined);
      } finally {
        if (!cancelled) {setLoading(false);}
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [sources.observability, buildQuery, refreshTick, t]);

  const handleLoadMore = async () => {
    const queryFn = sources.observability.queryAdminLogs?.bind(sources.observability);
    if (!queryFn || !nextCursor || loadingMore) {return;}
    setLoadingMore(true);
    try {
      const data = await queryFn(buildQuery(nextCursor));
      setRows((prev) => [...prev, ...(Array.isArray(data.logs) ? data.logs : [])]);
      setHasMore(Boolean(data.hasMore));
      setNextCursor(data.nextCursor);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('admin.audit.loadError', undefined, 'Failed to load audit events'));
    } finally {
      setLoadingMore(false);
    }
  };

  const handleExport = async () => {
    const exportFn = sources.observability.exportAdminLogs?.bind(sources.observability);
    if (!exportFn || exporting) {return;}
    setExporting(true);
    setExportNotice(null);
    try {
      const { limit: _limit, cursor: _cursor, ...exportQuery } = buildQuery();
      const data = await exportFn(exportQuery);
      downloadJsonFile(`audit-logs-${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.json`, data.logs ?? []);
      if (data.truncated) {
        setExportNotice({
          type: 'warning',
          message: t('admin.audit.exportTruncated', { limit: String(data.limit) }, `Export capped at ${data.limit} records. Narrow your filters or time range to export all matching events.`),
        });
      }
    } catch (err) {
      setExportNotice({
        type: 'error',
        message: err instanceof Error ? err.message : t('admin.audit.exportError', undefined, 'Failed to export audit logs'),
      });
    } finally {
      setExporting(false);
    }
  };

  const matchedRow = React.useMemo(
    () => rows.find((r) => (r.eventId ?? r.id) === selectedEventId) ?? null,
    [rows, selectedEventId],
  );

  // Exact lookup fallback when a pinned link references an event outside the loaded 50 rows
  React.useEffect(() => {
    if (!selectedEventId || matchedRow) {
      setPinnedRecord(null);
      return;
    }
    const queryFn = sources.observability.queryAdminLogs?.bind(sources.observability);
    if (!queryFn) {return;}
    let cancelled = false;
    void (async () => {
      try {
        const res = await queryFn({ origin: 'platform', eventId: selectedEventId, limit: 1 });
        if (cancelled) {return;}
        setPinnedRecord(Array.isArray(res.logs) && res.logs.length > 0 ? res.logs[0]! : null);
      } catch {
        if (!cancelled) {setPinnedRecord(null);}
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedEventId, matchedRow, sources.observability]);

  const selectedRecord = matchedRow ?? (pinnedRecord && (pinnedRecord.eventId ?? pinnedRecord.id) === selectedEventId ? pinnedRecord : null);

  // Load correlated technical logs ONLY when drawer open and caller has `logs:read`
  React.useEffect(() => {
    if (!selectedRecord?.id || !access.canViewLogs) {
      setRelatedLogs([]);
      setRelatedError(null);
      setRelatedLoading(false);
      return;
    }
    const relatedFn = sources.observability.getAdminLogRelated?.bind(sources.observability);
    if (!relatedFn) {return;}
    let cancelled = false;
    setRelatedLoading(true);
    setRelatedError(null);
    void (async () => {
      try {
        const res = await relatedFn(selectedRecord.id!);
        if (cancelled) {return;}
        setRelatedLogs(Array.isArray(res.logs) ? res.logs : []);
      } catch (err) {
        if (cancelled) {return;}
        setRelatedError(err instanceof Error ? err.message : t('admin.audit.relatedError', undefined, 'Failed to load correlated logs.'));
      } finally {
        if (!cancelled) {setRelatedLoading(false);}
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedRecord?.id, access.canViewLogs, sources.observability, t]);

  const diff = selectedRecord ? extractDiff(selectedRecord.details) : null;
  const selectedActor = selectedRecord ? resolveActorDisplay(selectedRecord) : null;
  const pinnedUrl = selectedRecord ? buildPinnedUrl(selectedRecord, searchParams) : '';
  const relatedLogsHref = selectedRecord && access.canViewLogs ? buildRelatedLogsHref(selectedRecord) : null;

  const presetItems: Array<{ key: AuditPreset; label: string }> = [
    { key: 'all', label: t('admin.audit.presetAll', undefined, 'All') },
    { key: 'denials', label: t('admin.audit.presetDenials', undefined, 'Denials') },
    { key: 'access', label: t('admin.audit.presetAccess', undefined, 'Access & RBAC') },
    { key: 'plugins', label: t('admin.audit.presetPlugins', undefined, 'Plugins & Tasks') },
  ];

  const tableColumns = React.useMemo<UITableColumn<LogRecord>[]>(
    () => [
      {
        key: 'time',
        title: t('admin.audit.colTime', undefined, 'Time'),
        className: `${styles.mono} ${styles.timeCell}`,
        render: (_, row) => formatAbsoluteTime(row.timestamp ?? row.time),
      },
      {
        key: 'actor',
        title: t('admin.audit.colActor', undefined, 'Actor'),
        render: (_, row) => {
          const actor = resolveActorDisplay(row);
          return (
            <div className={styles.actorCell}>
              <span className={styles.actorPrimary}>{actor.primary}</span>
              {actor.secondary && <span className={styles.actorMeta}>{actor.secondary}</span>}
            </div>
          );
        },
      },
      {
        key: 'event',
        title: t('admin.audit.colEvent', undefined, 'Event'),
        className: styles.eventCell,
        render: (_, row) => renderEventCode(row.event, row.msg),
      },
      {
        key: 'target',
        title: t('admin.audit.colTarget', undefined, 'Target'),
        render: (_, row) => row.targetLabel || row.targetId || '—',
      },
      {
        key: 'outcome',
        title: t('admin.audit.colOutcome', undefined, 'Outcome'),
        render: (_, row) => (
          <UITag color={outcomeTagColor(row.outcome)}>
            {formatOutcome(row.outcome)}
          </UITag>
        ),
      },
    ],
    [t, resolveActorDisplay, formatOutcome],
  );

  const actorControl = isLocalMode ? null : actors.length > 0 ? (
    <UISelect
      className={styles.actorControl}
      popupMatchSelectWidth={false}
      value={actorId || undefined}
      placeholder={t('admin.audit.allActors', undefined, 'All actors')}
      aria-label={t('admin.audit.filterActor', undefined, 'Actor')}
      allowClear
      onChange={(value) => updateParams({ actorId: value ? String(value) : null })}
      options={actors.map((a) => ({ label: a.label, value: a.id }))}
    />
  ) : (
    <UIInput
      className={styles.actorControl}
      value={actorId}
      placeholder={t('admin.audit.actorPlaceholder', undefined, 'Actor ID')}
      onChange={(value: string) => updateParams({ actorId: value || null })}
      allowClear
      aria-label={t('admin.audit.filterActor', undefined, 'Actor')}
    />
  );

  const projectControl = projects.length > 0 ? (
    <UISelect
      className={styles.projectControl}
      popupMatchSelectWidth={false}
      value={projectFilter || undefined}
      placeholder={t('admin.audit.allProjects', undefined, 'All projects')}
      aria-label={t('admin.audit.filterProject', undefined, 'Project')}
      allowClear
      onChange={(value) => updateParams({ projectId: value ? String(value) : null })}
      options={projects.map((p) => ({ label: p.name, value: p.id }))}
    />
  ) : null;

  const eventControl = (
    <UIInput
      className={styles.eventControl}
      value={eventFilter}
      placeholder={t('admin.audit.eventPlaceholder', undefined, 'Event: rbac.*')}
      onChange={(value: string) => updateParams({ event: value || null })}
      allowClear
      aria-label={t('admin.audit.filterEvent', undefined, 'Event')}
    />
  );

  const outcomeControl = (
    <UISelect
      className={styles.outcomeControl}
      value={outcomeFilter || undefined}
      placeholder={t('admin.audit.allOutcomes', undefined, 'All outcomes')}
      aria-label={t('admin.audit.filterOutcome', undefined, 'Outcome')}
      allowClear
      onChange={(value) => updateParams({ outcome: value ? String(value) : null })}
      options={[
        { label: t('admin.audit.outcomeSuccess', undefined, 'Success'), value: 'success' },
        { label: t('admin.audit.outcomeDenied', undefined, 'Denied'), value: 'denied' },
        { label: t('admin.audit.outcomeFailure', undefined, 'Failure'), value: 'failure' },
        { label: t('admin.audit.outcomeCancelled', undefined, 'Cancelled'), value: 'cancelled' },
      ]}
    />
  );

  const rangeControl = (
    <UISelect
      className={styles.rangeSelect}
      value={rangeParam}
      aria-label={t('admin.audit.filterRange', undefined, 'Time range')}
      onChange={(value) => updateParams({ range: value ? String(value) : '24h', from: null, to: null })}
      options={[
        { label: t('admin.audit.range1h', undefined, 'Last 1 hour'), value: '1h' },
        { label: t('admin.audit.range24h', undefined, 'Last 24 hours'), value: '24h' },
        { label: t('admin.audit.range7d', undefined, 'Last 7 days'), value: '7d' },
        { label: t('admin.audit.range30d', undefined, 'Last 30 days'), value: '30d' },
        ...(rangeParam === 'custom'
          ? [{ label: t('admin.audit.rangeCustom', undefined, 'Pinned range'), value: 'custom' }]
          : []),
      ]}
    />
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('admin.audit.title', undefined, 'Audit log')}
        description={t('admin.audit.description', undefined, 'Review who performed sensitive actions, changes, and access denials across the platform.')}
        actions={
          <UIButton
            variant="default"
            onClick={() => void handleExport()}
            disabled={exporting || loading}
          >
            {exporting
              ? t('admin.audit.exporting', undefined, 'Exporting…')
              : t('admin.audit.exportJson', undefined, 'Export JSON')}
          </UIButton>
        }
      />

      <div className={styles.pageBody}>
        {isLocalMode && (
          <div className={styles.noticeStrip} role="status">
            <UIIcon name="info" size="sm" />
            <span className={styles.noticeTitle}>{t('admin.audit.localModeTitle', undefined, 'Local mode')}</span>
            <span className={styles.noticeText}>{t('admin.audit.localModeDescription', undefined, 'Actions are attributed to the local operator; users and RBAC apply in secured mode.')}</span>
          </div>
        )}
        {degraded && (
          <div className={`${styles.noticeStrip} ${styles.noticeStripWarn}`} role="alert">
            <UIIcon name="info" size="sm" />
            <span className={styles.noticeTitle}>{t('admin.audit.degradedTitle', undefined, 'Persistent log store unavailable')}</span>
            <span className={styles.noticeText}>{t('admin.audit.degradedDescription', undefined, 'The Gateway could not access the unified log database. Events may be incomplete until persistence is configured.')}</span>
          </div>
        )}
        {exportNotice && (
          <div
            className={`${styles.noticeStrip} ${exportNotice.type === 'warning' ? styles.noticeStripWarn : styles.noticeStripError}`}
            role="alert"
          >
            <UIIcon name="info" size="sm" />
            <span>{exportNotice.message}</span>
          </div>
        )}

        <div className={styles.toolbar}>
          <div className={styles.viewBar}>
            <UITabs
              className={styles.presetTabs}
              variant="underline"
              activeKey={preset}
              onChange={(key) => updateParams({ preset: key === 'all' ? null : key, event: null, outcome: null })}
              items={presetItems.map((item) => ({
                key: item.key,
                label: item.label,
                children: null,
              }))}
            />
            <div className={styles.desktopRange}>{rangeControl}</div>
          </div>

          <div className={styles.filterRow}>
            <UIInput
              className={styles.searchInput}
              prefix={<UIIcon name="search" size="sm" className={styles.searchIcon} />}
              value={searchQuery}
              placeholder={t('admin.audit.searchPlaceholder', undefined, 'Search ID or message…')}
              onChange={(value: string) => updateParams({ search: value || null })}
              allowClear
              aria-label={t('admin.audit.searchLabel', undefined, 'Search')}
            />

            <div className={styles.desktopFilters}>
              {actorControl}
              {projectControl}
              {eventControl}
              {outcomeControl}
              {hasActiveFilters && (
                <UIButton variant="text" className={styles.resetBtn} onClick={resetFilters}>
                  {t('admin.audit.resetFilters', undefined, 'Reset')}
                </UIButton>
              )}
            </div>

            <UIButton
              variant="default"
              className={styles.mobileFiltersBtn}
              icon={<UIIcon name="sliders-horizontal" size="sm" />}
              onClick={() => setMobileFiltersOpen(true)}
            >
              {activeFilterCount > 0 ? `${t('admin.audit.filters', undefined, 'Filters')} (${activeFilterCount})` : t('admin.audit.filters', undefined, 'Filters')}
            </UIButton>
          </div>
        </div>

        {loading ? (
          <div className={styles.skeletonList} aria-label={t('admin.audit.loading', undefined, 'Loading audit events…')}>
            <div className={styles.skeletonRow} />
            <div className={styles.skeletonRow} />
            <div className={styles.skeletonRow} />
            <div className={styles.skeletonRow} />
          </div>
        ) : error ? (
          <UIErrorState
            layout="panel"
            title={t('admin.audit.loadError', undefined, 'Failed to load audit events')}
            description={error}
            onRetry={() => setRefreshTick((v) => v + 1)}
          />
        ) : rows.length === 0 ? (
          <UIEmptyState
            title={
              hasActiveFilters
                ? t('admin.audit.filteredEmptyTitle', undefined, 'No events match current filters')
                : t('admin.audit.emptyTitle', undefined, 'No audit events recorded')
            }
            description={
              hasActiveFilters
                ? t('admin.audit.filteredEmptyDescription', undefined, 'Adjust the time window, preset, or filter criteria to inspect more events.')
                : t('admin.audit.emptyDescription', undefined, 'Platform security actions, RBAC changes, and task executions will appear here.')
            }
            action={
              hasActiveFilters ? (
                <UIButton onClick={resetFilters}>
                  {t('admin.audit.resetFilters', undefined, 'Reset filters')}
                </UIButton>
              ) : undefined
            }
          />
        ) : (
          <>
            <div className={styles.tableWrap}>
              <UITable<LogRecord>
                ariaLabel={t('admin.audit.title', undefined, 'Audit log')}
                className={styles.table}
                columns={tableColumns}
                dataSource={rows}
                rowKey={(row) => row.eventId ?? row.id ?? `${row.time}-${row.event ?? ''}`}
                pagination={false}
                scroll={{ x: 'max-content' }}
                onRow={(row) => {
                  const isSelected = Boolean(selectedEventId && (row.eventId ?? row.id) === selectedEventId);
                  const rowProps = {
                    'data-testid': 'audit-row',
                    className: `${styles.rowButton} ${isSelected ? styles.rowSelected : ''}`,
                    onClick: () => updateParams({ eventId: row.eventId ?? row.id ?? null }),
                  };
                  return rowProps;
                }}
              />
            </div>

            <div className={styles.mobileGroup} data-testid="audit-mobile-list">
              {rows.map((row) => {
                const rowKey = row.eventId ?? row.id ?? `${row.time}-${row.event ?? ''}`;
                const actor = resolveActorDisplay(row);
                return (
                  <UIButton
                    key={rowKey}
                    variant="text"
                    className={styles.mobileRow}
                    onClick={() => updateParams({ eventId: row.eventId ?? row.id ?? null })}
                  >
                    <div className={styles.mobileRowTop}>
                      <span className={styles.mobileRowEvent}>{renderEventCode(row.event, row.msg)}</span>
                      <UITag color={outcomeTagColor(row.outcome)}>{formatOutcome(row.outcome)}</UITag>
                    </div>
                    <div className={styles.mobileRowMeta}>
                      <span>{actor.primary}</span>
                      {(row.targetLabel || row.targetId) && <span>· {row.targetLabel || row.targetId}</span>}
                    </div>
                    <span className={`${styles.mono} ${styles.actorMeta}`}>{formatAbsoluteTime(row.timestamp ?? row.time)}</span>
                  </UIButton>
                );
              })}
            </div>

            {hasMore && (
              <div className={styles.loadMoreWrap}>
                <UIButton onClick={() => void handleLoadMore()} disabled={loadingMore}>
                  {t('admin.audit.loadMore', undefined, 'Load more')}
                </UIButton>
              </div>
            )}
          </>
        )}
      </div>

      <UIDrawer
        title={t('admin.audit.filters', undefined, 'Filters')}
        placement="bottom"
        height="auto"
        open={mobileFiltersOpen}
        onClose={() => setMobileFiltersOpen(false)}
        mobileBottomSheet
        footer={
          <div className={styles.mobileDrawerFooter}>
            <UIButton variant="default" onClick={() => { resetFilters(); setMobileFiltersOpen(false); }}>
              {t('admin.audit.resetFilters', undefined, 'Reset filters')}
            </UIButton>
            <UIButton variant="primary" onClick={() => setMobileFiltersOpen(false)}>
              {t('admin.audit.done', undefined, 'Done')}
            </UIButton>
          </div>
        }
      >
        <div className={styles.mobileDrawerBody}>
          {actorControl}
          {projectControl}
          {eventControl}
          {outcomeControl}
          {rangeControl}
        </div>
      </UIDrawer>

      <UIDrawer
        open={Boolean(selectedRecord)}
        title={
          selectedRecord
            ? <span className={styles.drawerTitleMono}>{selectedRecord.event || selectedRecord.msg || t('admin.audit.drawerTitle', undefined, 'Event details')}</span>
            : t('admin.audit.drawerTitle', undefined, 'Event details')
        }
        onClose={() => updateParams({ eventId: null })}
        width={520}
      >
        {selectedRecord && (
          <div className={styles.drawerBody} data-testid="audit-inspector-drawer">
            <div className={styles.drawerMetaRow}>
              <div className={styles.drawerStatusGroup}>
                <UITag color={outcomeTagColor(selectedRecord.outcome)}>
                  {formatOutcome(selectedRecord.outcome)}
                </UITag>
                <span className={styles.mono}>{formatAbsoluteTime(selectedRecord.timestamp ?? selectedRecord.time)}</span>
              </div>
              <UICopyButton
                value={pinnedUrl}
                size="small"
                label={t('admin.audit.copyLink', undefined, 'Copy link')}
              />
            </div>

            <div className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('admin.audit.sectionWho', undefined, 'Actor & executor')}</h3>
              <div className={styles.kvGrid}>
                <span className={styles.kvKey}>{t('admin.audit.labelActor', undefined, 'Actor')}</span>
                <span className={styles.kvValue}>
                  {selectedActor?.primary ?? '—'}
                  {selectedRecord.actorLabel && selectedRecord.actorId ? ` (${selectedRecord.actorId})` : ''}
                </span>
                {selectedRecord.actorType && (
                  <>
                    <span className={styles.kvKey}>{t('admin.audit.labelActorType', undefined, 'Actor type')}</span>
                    <span className={styles.kvValue}>{formatActorType(selectedRecord.actorType)}</span>
                  </>
                )}
                {(selectedRecord.executorType || selectedRecord.executorId) && (
                  <>
                    <span className={styles.kvKey}>{t('admin.audit.labelExecutor', undefined, 'Executor')}</span>
                    <span className={`${styles.kvValue} ${styles.mono}`}>
                      {[selectedRecord.executorType, selectedRecord.executorId].filter(Boolean).join(':')}
                    </span>
                  </>
                )}
                {selectedRecord.credentialId && (
                  <>
                    <span className={styles.kvKey}>{t('admin.audit.labelCredential', undefined, 'Credential ID')}</span>
                    <span className={`${styles.kvValue} ${styles.mono}`}>{selectedRecord.credentialId}</span>
                  </>
                )}
              </div>
            </div>

            <div className={styles.section}>
              <h3 className={styles.sectionTitle}>{t('admin.audit.sectionWhat', undefined, 'Target & outcome')}</h3>
              <div className={styles.kvGrid}>
                <span className={styles.kvKey}>{t('admin.audit.labelTarget', undefined, 'Target')}</span>
                <span className={styles.kvValue}>
                  {selectedRecord.targetLabel || selectedRecord.targetId || '—'}
                  {selectedRecord.targetLabel && selectedRecord.targetId ? ` (${selectedRecord.targetId})` : ''}
                </span>
                {selectedRecord.targetType && (
                  <>
                    <span className={styles.kvKey}>{t('admin.audit.labelTargetType', undefined, 'Target type')}</span>
                    <span className={styles.kvValue}>{selectedRecord.targetType}</span>
                  </>
                )}
                {selectedRecord.errorCode && (
                  <>
                    <span className={styles.kvKey}>{t('admin.audit.labelErrorCode', undefined, 'Error code')}</span>
                    <span className={`${styles.kvValue} ${styles.mono}`}>{selectedRecord.errorCode}</span>
                  </>
                )}
              </div>
            </div>

            {(selectedRecord.eventId || selectedRecord.projectId || selectedRecord.requestId || selectedRecord.traceId) && (
              <div className={styles.section}>
                <h3 className={styles.sectionTitle}>{t('admin.audit.sectionContext', undefined, 'Context')}</h3>
                <div className={styles.kvGrid}>
                  {selectedRecord.eventId && (
                    <>
                      <span className={styles.kvKey}>{t('admin.audit.labelEventId', undefined, 'Event ID')}</span>
                      <span className={`${styles.kvValue} ${styles.copyValueRow}`}>
                        <span className={styles.mono}>{selectedRecord.eventId}</span>
                        <UICopyButton value={selectedRecord.eventId} size="small" aria-label={t('admin.audit.labelEventId', undefined, 'Event ID')} />
                      </span>
                    </>
                  )}
                  {selectedRecord.projectId && (
                    <>
                      <span className={styles.kvKey}>{t('admin.audit.labelProject', undefined, 'Project')}</span>
                      <span className={`${styles.kvValue} ${styles.mono}`}>{selectedRecord.projectId}</span>
                    </>
                  )}
                  {selectedRecord.requestId && (
                    <>
                      <span className={styles.kvKey}>{t('admin.audit.labelRequestId', undefined, 'Request ID')}</span>
                      <span className={`${styles.kvValue} ${styles.copyValueRow}`}>
                        <span className={styles.mono}>{selectedRecord.requestId}</span>
                        <UICopyButton value={selectedRecord.requestId} size="small" aria-label={t('admin.audit.labelRequestId', undefined, 'Request ID')} />
                      </span>
                    </>
                  )}
                  {selectedRecord.traceId && (
                    <>
                      <span className={styles.kvKey}>{t('admin.audit.labelTraceId', undefined, 'Trace ID')}</span>
                      <span className={`${styles.kvValue} ${styles.copyValueRow}`}>
                        <span className={styles.mono}>{selectedRecord.traceId}</span>
                        <UICopyButton value={selectedRecord.traceId} size="small" aria-label={t('admin.audit.labelTraceId', undefined, 'Trace ID')} />
                      </span>
                    </>
                  )}
                </div>
              </div>
            )}

            {diff && (
              <div className={styles.section}>
                <h3 className={styles.sectionTitle}>{t('admin.audit.sectionDiff', undefined, 'Permission changes')}</h3>
                <div className={styles.diffGroup}>
                  {diff.added.map((perm) => (
                    <span key={`add-${perm}`} className={styles.diffAdd}>+ {perm}</span>
                  ))}
                  {diff.removed.map((perm) => (
                    <span key={`rem-${perm}`} className={styles.diffRemove}>− {perm}</span>
                  ))}
                </div>
              </div>
            )}

            {selectedRecord.details && (
              <div className={styles.section}>
                <UIAccordion
                  ghost
                  size="small"
                  items={[
                    {
                      key: 'raw-details',
                      label: t('admin.audit.sectionDetails', undefined, 'Raw details'),
                      children: (
                        <pre className={styles.preBlock}>{JSON.stringify(selectedRecord.details, null, 2)}</pre>
                      ),
                    },
                  ]}
                />
              </div>
            )}

            <div className={styles.section}>
              <div className={styles.sectionHeaderRow}>
                <h3 className={styles.sectionTitle}>{t('admin.audit.sectionRelated', undefined, 'Correlated technical logs')}</h3>
                {relatedLogsHref && (
                  <Link className={styles.relatedLink} to={relatedLogsHref}>
                    {t('admin.audit.openRelatedLogs', undefined, 'Open related logs')} →
                  </Link>
                )}
              </div>
              {!access.canViewLogs ? (
                <p className={styles.noteText}>
                  {t('admin.audit.relatedRequiresPermission', undefined, 'Technical logs require the logs:read permission.')}
                </p>
              ) : relatedLoading ? (
                <p className={styles.noteText}>{t('admin.audit.relatedLoading', undefined, 'Loading correlated logs…')}</p>
              ) : relatedError ? (
                <p className={styles.noteText}>{relatedError}</p>
              ) : relatedLogs.length === 0 ? (
                <p className={styles.noteText}>{t('admin.audit.relatedEmpty', undefined, 'No correlated technical logs found for this event.')}</p>
              ) : (
                <div className={styles.relatedList}>
                  {relatedLogs.map((rel, idx) => (
                    <div key={rel.id ?? `${rel.time}-${idx}`} className={styles.relatedItem}>
                      <div className={styles.relatedHeader}>
                        <span className={styles.mono}>{formatAbsoluteTime(rel.timestamp ?? rel.time)}</span>
                        <span className={styles.mono}>{rel.level}</span>
                      </div>
                      <div className={styles.relatedMessage} data-testid="audit-related-log-message">
                        {rel.msg || rel.event || '—'}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </UIDrawer>
    </UIPage>
  );
}
