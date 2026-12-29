import * as React from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useLocale, useShellBack } from '@kb-labs/studio-hooks';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { useCan } from '@/auth/auth-provider';
import {
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIErrorState,
  UIIcon,
  UIInput,
  UIPage,
  UISkeletonDetail,
  UITabs,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import type { LogRecord } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import {
  buildMiniTrace,
  classifyRelatedLogs,
  normalizeLogError,
  safeJsonStringify,
  windowMiniTrace,
} from '../utils/log-error';
import styles from './log-detail-page.module.css';

const LEVEL_COLORS: Record<string, string> = {
  fatal: 'var(--error-text, var(--error))',
  error: 'var(--error-text, var(--error))',
  warn: 'var(--warning-text, var(--warning))',
  info: 'var(--info-text, var(--info))',
  debug: 'var(--text-tertiary)',
  trace: 'var(--text-tertiary)',
};

const LEVEL_LABELS: Record<string, string> = {
  fatal: 'FTL',
  error: 'ERR',
  warn: 'WRN',
  info: 'INF',
  debug: 'DBG',
  trace: 'TRC',
};

function formatDateTime(timestamp: string | number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return String(timestamp);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function formatTimeOnly(timestamp: string | number): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return String(timestamp);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

const CORRELATION_DEFS: Array<{
  param: string;
  labelKey: string;
  fallbackLabel: string;
  read: (l: LogRecord) => unknown;
}> = [
  { param: 'traceId', labelKey: 'observability.inspector.fieldTraceId', fallbackLabel: 'Trace ID', read: (l) => l.traceId ?? l.trace },
  { param: 'requestId', labelKey: 'observability.inspector.fieldRequestId', fallbackLabel: 'Request ID', read: (l) => l.requestId },
  { param: 'executionId', labelKey: 'observability.inspector.fieldExecutionId', fallbackLabel: 'Execution', read: (l) => l.executionId },
  { param: 'runId', labelKey: 'observability.inspector.fieldRunId', fallbackLabel: 'Run', read: (l) => l.runId },
  { param: 'service', labelKey: 'observability.inspector.fieldServiceId', fallbackLabel: 'Service', read: (l) => l.serviceId },
  { param: 'plugin', labelKey: 'observability.inspector.fieldPlugin', fallbackLabel: 'Plugin', read: (l) => l.plugin },
  { param: 'nodeId', labelKey: 'observability.inspector.fieldNodeId', fallbackLabel: 'Node', read: (l) => l.nodeId },
  { param: 'reasonCode', labelKey: 'observability.inspector.fieldReasonCode', fallbackLabel: 'Reason code', read: (l) => l.reasonCode },
];

function isNotFoundError(err: Error | null): boolean {
  if (!err) return false;
  const rec = err as { statusCode?: unknown; status?: unknown; code?: unknown };
  return (
    rec.statusCode === 404 ||
    rec.status === 404 ||
    rec.code === 'LOG_NOT_FOUND' ||
    /not found/i.test(err.message)
  );
}

export function LogDetailPage() {
  const { t } = useLocale();
  // Single shell back button per design-system.md §4.5 & S-378.6
  useShellBack({
    to: '/observability/logs',
    label: t('observability.logDetail.backToLogs', undefined, 'Back to Logs'),
  });
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const sources = useDataSources();
  const canViewNodes = useCan(PERMISSIONS.PLATFORM_SETTINGS_READ);

  const formatRelativeTimeLocalized = (timestamp: string | number): string => {
    const ms = typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime();
    const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (seconds < 60) {
      return t('observability.logDetail.secondsAgo', { count: seconds }, '{count}s ago');
    }
    if (seconds < 3600) {
      return t('observability.logDetail.minutesAgo', { count: Math.floor(seconds / 60) }, '{count}m ago');
    }
    if (seconds < 86400) {
      return t('observability.logDetail.hoursAgo', { count: Math.floor(seconds / 3600) }, '{count}h ago');
    }
    return t('observability.logDetail.daysAgo', { count: Math.floor(seconds / 86400) }, '{count}d ago');
  };

  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<Error | null>(null);
  const [log, setLog] = React.useState<LogRecord | null>(null);
  const [relatedLogs, setRelatedLogs] = React.useState<LogRecord[]>([]);
  const [fieldSearch, setFieldSearch] = React.useState('');
  const [stackOpen, setStackOpen] = React.useState(true);
  const [showAllRelated, setShowAllRelated] = React.useState(false);
  const [retrySeq, setRetrySeq] = React.useState(0);

  // Reset local search/stack/window state when navigating between related logs
  React.useEffect(() => {
    setFieldSearch('');
    setStackOpen(true);
    setShowAllRelated(false);
  }, [id]);

  React.useEffect(() => {
    if (!id) {
      setLog(null);
      setRelatedLogs([]);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    sources.observability
      .getLog(id, true)
      .then((response) => {
        if (cancelled) return;
        const payload = response as {
          log?: LogRecord;
          related?: LogRecord[];
          data?: { log?: LogRecord; related?: LogRecord[] };
        };
        setLog(payload.log ?? payload.data?.log ?? null);
        setRelatedLogs(payload.related ?? payload.data?.related ?? []);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLog(null);
        setRelatedLogs([]);
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, sources.observability, retrySeq]);

  const jsonString = React.useMemo(() => {
    if (!log) return '';
    return safeJsonStringify(log, 2);
  }, [log]);

  const miniTrace = React.useMemo(() => {
    if (!log || relatedLogs.length === 0) return [];
    return buildMiniTrace(log, relatedLogs);
  }, [log, relatedLogs]);

  const relatedClassification = React.useMemo(() => {
    if (!log || relatedLogs.length === 0) {
      return { mode: 'surrounding' as const, sharedService: undefined };
    }
    return classifyRelatedLogs(log, relatedLogs);
  }, [log, relatedLogs]);

  const isWindowable =
    relatedClassification.mode === 'surrounding'
      ? miniTrace.length > 9
      : miniTrace.length > 20;

  const displayedTrace = React.useMemo(() => {
    if (showAllRelated || !isWindowable) {
      return { items: miniTrace, hiddenBefore: 0, hiddenAfter: 0 };
    }
    return windowMiniTrace(miniTrace, (m) => m.isAnchor, 4);
  }, [miniTrace, showAllRelated, isWindowable]);

  if (loading) {
    return (
      <UIPage>
        <div className={styles.pageStack}>
          <section className={styles.surface}>
            <UISkeletonDetail
              variant="drawer"
              label={t('observability.logDetail.loading', undefined, 'Loading log details…')}
            />
          </section>
        </div>
      </UIPage>
    );
  }

  if (error || !log) {
    const notFound = !log && (!error || isNotFoundError(error));
    return (
      <UIPage>
        <div className={styles.pageStack}>
          <UIErrorState
            layout="panel"
            title={
              notFound
                ? t('observability.logDetail.notFoundTitle', undefined, 'Log not found')
                : t('observability.logDetail.loadErrorTitle', undefined, 'Could not load log')
            }
            description={
              notFound
                ? t(
                    'observability.logDetail.notFoundDescription',
                    { id: id ?? '' },
                    'No stored log entry matches ID "{id}".',
                  )
                : error?.message ?? ''
            }
            onRetry={notFound ? () => navigate('/observability/logs') : () => setRetrySeq((v) => v + 1)}
            showRetry
            retryText={
              notFound
                ? t('observability.logDetail.backToLogs', undefined, 'Back to Logs')
                : t('observability.logDetail.retry', undefined, 'Retry')
            }
            secondaryAction={
              !notFound ? (
                <UIButton size="small" onClick={() => navigate('/observability/logs')}>
                  {t('observability.logDetail.backToLogs', undefined, 'Back to Logs')}
                </UIButton>
              ) : undefined
            }
          />
        </div>
      </UIPage>
    );
  }

  const levelKey = String(log.level ?? 'info').toLowerCase();
  const levelColor = LEVEL_COLORS[levelKey] ?? 'var(--text-tertiary)';
  const levelLabel = LEVEL_LABELS[levelKey] ?? levelKey.toUpperCase().slice(0, 3);
  const serviceId = typeof log.serviceId === 'string' && log.serviceId ? log.serviceId : undefined;
  const pluginId = typeof log.plugin === 'string' && log.plugin ? log.plugin : undefined;
  const reasonCode = typeof log.reasonCode === 'string' && log.reasonCode ? log.reasonCode : undefined;
  const errorDetails = normalizeLogError(log.err ?? log.error);
  const resolvedLogId = String(log.id ?? id ?? '');

  const contextItems: Array<{ key: string; label: string; value: string }> = [];
  if (typeof log.statusCode === 'number') {
    contextItems.push({
      key: 'statusCode',
      label: t('observability.inspector.contextStatusCode', undefined, 'statusCode'),
      value: String(log.statusCode),
    });
  }
  if (typeof log.durationMs === 'number') {
    contextItems.push({
      key: 'durationMs',
      label: t('observability.inspector.contextDuration', undefined, 'duration'),
      value: t('observability.inspector.durationMsValue', { value: log.durationMs }, '{value} ms'),
    });
  }
  if (typeof log.operation === 'string' && log.operation) {
    contextItems.push({
      key: 'operation',
      label: t('observability.inspector.contextOperation', undefined, 'operation'),
      value: log.operation,
    });
  }
  if (typeof log.diagnosticDomain === 'string' && log.diagnosticDomain) {
    contextItems.push({
      key: 'diagnosticDomain',
      label: t('observability.inspector.contextDomain', undefined, 'domain'),
      value: log.diagnosticDomain,
    });
  }

  const correlationItems = CORRELATION_DEFS.map((def) => ({
    ...def,
    label: t(def.labelKey, undefined, def.fallbackLabel),
    value: def.read(log),
  })).filter(
    (entry): entry is typeof entry & { value: string | number } =>
      entry.value !== undefined && entry.value !== null && String(entry.value).length > 0,
  );

  const filterTooltip = t('observability.logDetail.filterTooltip', undefined, 'Filter in Logs');
  const filterLabel = t('observability.logDetail.filter', undefined, 'Filter');

  const fieldEntries = Object.entries(log).filter(([k, v]) => {
    if (!fieldSearch.trim()) return true;
    const q = fieldSearch.toLowerCase();
    const serialized = typeof v === 'object' && v !== null ? safeJsonStringify(v, 0) : String(v);
    return k.toLowerCase().includes(q) || serialized.toLowerCase().includes(q);
  });

  const fieldsTab = (
    <div>
      <UIInput
        placeholder={t('observability.logDetail.searchFieldsPlaceholder', undefined, 'Search fields…')}
        value={fieldSearch}
        onChange={(value: string) => setFieldSearch(value)}
        allowClear
      />
      <div className={styles.fieldList}>
        {fieldEntries.map(([k, v]) => {
          const strVal = typeof v === 'object' && v !== null ? safeJsonStringify(v, 0) : String(v);
          return (
            <div key={k} className={styles.fieldRow}>
              <span className={styles.fieldKey}>{k}</span>
              <span className={styles.fieldVal}>{strVal}</span>
              <UICopyButton value={strVal} size="small" />
            </div>
          );
        })}
        {fieldEntries.length === 0 && (
          <div className={styles.fieldRow}>
            <span className={styles.surfaceSubtitle}>
              {t(
                'observability.logDetail.noMatchingFields',
                { query: fieldSearch },
                'No fields match “{query}”.',
              )}
            </span>
          </div>
        )}
      </div>
    </div>
  );

  const rawTab = (
    <UICodeBlock
      code={jsonString}
      language="json"
      wrappable
      copyable={false}
      maxHeight={520}
    />
  );

  const isCorrelated = relatedClassification.mode === 'correlated';
  const sharedService = relatedClassification.sharedService;
  const relatedTitle = isCorrelated
    ? t('observability.logDetail.relatedLogs', undefined, 'Related logs')
    : t('observability.logDetail.surroundingLogs', undefined, 'Surrounding logs');
  const relatedSubtitle = isCorrelated
    ? t('observability.logDetail.sameCorrelationId', undefined, 'Same correlation ID')
    : sharedService
      ? t(
          'observability.logDetail.surroundingSubtitleService',
          { service: sharedService },
          '±1 min · {service}',
        )
      : t('observability.logDetail.surroundingSubtitle', undefined, '±1 min · same service');

  return (
    <UIPage>
      <div className={styles.pageStack}>
        {/* Calm on-canvas header */}
        <header className={styles.header}>
          <div className={styles.eyebrow}>
            <span className={styles.levelPill} style={{ color: levelColor }}>
              <span className={styles.levelBar} style={{ background: levelColor }} />
              {levelLabel}
            </span>
            <span className={styles.timestamp}>{formatDateTime(log.time)}</span>
            <span className={styles.eyebrowDot} aria-hidden="true">·</span>
            <span className={styles.relative}>{formatRelativeTimeLocalized(log.time)}</span>
            {serviceId && serviceId !== pluginId && (
              <span className={styles.serviceBadge}>{serviceId}</span>
            )}
            {pluginId && <span className={styles.pluginBadge}>[{pluginId}]</span>}
            {reasonCode && <span className={styles.reasonBadge}>{reasonCode}</span>}
          </div>

          <div className={styles.headerMain}>
            <h1 className={styles.title}>
              {String(log.msg ?? t('observability.logDetail.noMessage', undefined, '(no message)'))}
            </h1>
            <div className={styles.headerActions}>
              <UICopyButton
                variant="default"
                size="small"
                value={window.location.href}
                label={t('observability.logDetail.copyLink', undefined, 'Copy link')}
              />
              <UICopyButton
                variant="default"
                size="small"
                value={jsonString}
                label={t('observability.logDetail.copyJson', undefined, 'Copy JSON')}
              />
            </div>
          </div>
        </header>

        {/* Diagnostic / Error callout (only when present) */}
        {errorDetails && (
          <section className={styles.errorBlock}>
            <div className={styles.errorHead}>
              <span className={styles.errorName}>
                {errorDetails.name ?? t('observability.inspector.diagnosticFallback', undefined, 'Diagnostic')}
                {errorDetails.code ? ` · ${errorDetails.code}` : ''}
              </span>
              {errorDetails.stack && (
                <UIButton size="small" variant="text" onClick={() => setStackOpen((v) => !v)}>
                  {stackOpen
                    ? t('observability.logDetail.hideStack', undefined, 'Hide stack')
                    : t('observability.logDetail.showStack', undefined, 'Show stack')}
                </UIButton>
              )}
            </div>
            {errorDetails.message && <div className={styles.errorMessage}>{errorDetails.message}</div>}
            {errorDetails.stack && stackOpen && (
              <div className={styles.stackBlock}>
                <UICodeBlock
                  code={errorDetails.stack}
                  language="text"
                  wrappable
                  copyable
                  maxHeight={320}
                />
              </div>
            )}
          </section>
        )}

        {/* 2-column detail workspace */}
        <div className={styles.workspace}>
          <div className={styles.mainCol}>
            {/* Surface 1 — Structured fields & raw JSON first above the fold */}
            <section className={styles.payloadSurface}>
              <UITabs
                items={[
                  {
                    key: 'fields',
                    label: t(
                      'observability.logDetail.tabFields',
                      { count: Object.keys(log).length },
                      'Fields ({count})',
                    ),
                    children: fieldsTab,
                  },
                  {
                    key: 'raw',
                    label: t('observability.logDetail.tabRaw', undefined, 'Raw JSON'),
                    children: rawTab,
                  },
                ]}
              />
            </section>

            {/* Surface 2 — Related or surrounding chronological mini-trace */}
            {miniTrace.length > 0 && (
              <section className={styles.surface}>
                <div className={styles.surfaceHeader}>
                  <div className={styles.surfaceTitleGroup}>
                    <h2 className={styles.surfaceTitle}>{relatedTitle}</h2>
                    <span className={styles.surfaceCount}>{relatedLogs.length}</span>
                  </div>
                  <div className={styles.surfaceHeaderRight}>
                    <span className={styles.surfaceSubtitle}>{relatedSubtitle}</span>
                    {isWindowable && (
                      <UIButton
                        size="small"
                        variant="text"
                        onClick={() => setShowAllRelated((v) => !v)}
                      >
                        {showAllRelated
                          ? t(
                              'observability.logDetail.showWindowRelated',
                              undefined,
                              'Show ±4 around current',
                            )
                          : t(
                              'observability.logDetail.showAllRelated',
                              { count: miniTrace.length },
                              'Show all {count} entries',
                            )}
                      </UIButton>
                    )}
                  </div>
                </div>

                <div className={styles.relatedScroll}>
                  {displayedTrace.hiddenBefore > 0 && (
                    <div className={styles.hiddenCue}>
                      {t(
                        'observability.logDetail.hiddenEarlier',
                        { count: displayedTrace.hiddenBefore },
                        '{count} earlier',
                      )}
                    </div>
                  )}

                  {displayedTrace.items.map(({ record: rl, isAnchor, delta }, idx) => {
                    const rlLevel = String(rl.level ?? 'info').toLowerCase();
                    const rlColor = LEVEL_COLORS[rlLevel] ?? 'var(--text-tertiary)';
                    const rlLabel = LEVEL_LABELS[rlLevel] ?? rlLevel.toUpperCase().slice(0, 3);
                    const rlQuiet = rlLevel === 'debug' || rlLevel === 'trace';
                    const rlService = typeof rl.serviceId === 'string' && rl.serviceId ? rl.serviceId : undefined;
                    const rlPlugin = typeof rl.plugin === 'string' && rl.plugin ? rl.plugin : undefined;
                    const showServiceBadge = Boolean(rlService && rlService !== sharedService && rlService !== rlPlugin);

                    const content = (
                      <>
                        <span className={styles.levelBar} style={{ background: rlColor }} />
                        <span className={styles.relatedTime}>{formatTimeOnly(rl.time)}</span>
                        <span className={styles.relatedLevel} style={{ color: rlColor }}>
                          {rlLabel}
                        </span>
                        {showServiceBadge && (
                          <span className={styles.serviceBadge}>{rlService}</span>
                        )}
                        {rlPlugin && <span className={styles.pluginBadge}>[{rlPlugin}]</span>}
                        <span className={`${styles.relatedMsg} ${rlQuiet ? styles.relatedMsgMuted : ''}`}>
                          {String(rl.msg ?? t('observability.logDetail.noMessage', undefined, '(no message)'))}
                        </span>
                        <span className={isAnchor ? styles.relatedCurrentBadge : styles.relatedDelta}>
                          {isAnchor ? t('observability.related.current', undefined, 'Current') : delta.label}
                        </span>
                      </>
                    );

                    return rl.id && !isAnchor ? (
                      <Link
                        key={rl.id}
                        to={`/observability/logs/${encodeURIComponent(rl.id)}`}
                        className={styles.relatedRow}
                      >
                        {content}
                      </Link>
                    ) : (
                      <div
                        key={rl.id ?? `${rl.time}-${idx}`}
                        className={`${styles.relatedRow} ${isAnchor ? styles.relatedRowCurrent : ''}`}
                        aria-current={isAnchor ? 'true' : undefined}
                      >
                        {content}
                      </div>
                    );
                  })}

                  {displayedTrace.hiddenAfter > 0 && (
                    <div className={styles.hiddenCue}>
                      {t(
                        'observability.logDetail.hiddenLater',
                        { count: displayedTrace.hiddenAfter },
                        '{count} later',
                      )}
                    </div>
                  )}
                </div>
              </section>
            )}
          </div>

          {/* Right sticky metadata & correlation rail */}
          <aside className={styles.metaRail}>
            <div className={styles.railSurface}>
              <div className={styles.railSectionHeading}>
                {t('observability.logDetail.sectionMetadata', undefined, 'Metadata')}
              </div>

              <div className={styles.railItem}>
                <div className={styles.railItemTop}>
                  <span className={styles.railLabel}>
                    {t('observability.logDetail.fieldLogId', undefined, 'Log ID')}
                  </span>
                  <UICopyButton value={resolvedLogId} size="small" />
                </div>
                <span className={styles.railValue}>{resolvedLogId}</span>
              </div>

              {contextItems.map((item) => (
                <div key={item.key} className={styles.railItem}>
                  <div className={styles.railItemTop}>
                    <span className={styles.railLabel}>{item.label}</span>
                    <UICopyButton value={item.value} size="small" />
                  </div>
                  <span className={styles.railValue}>{item.value}</span>
                </div>
              ))}

              {correlationItems.length > 0 && (
                <div className={styles.railDividerGroup}>
                  <div className={styles.railSectionHeading}>
                    {t('observability.logDetail.sectionCorrelation', undefined, 'Correlation')}
                  </div>

                  {correlationItems.map((item) => {
                    const strVal = String(item.value);
                    const filterUrl = `/observability/logs?mode=history&${encodeURIComponent(item.param)}=${encodeURIComponent(strVal)}`;
                    const nodeUrl = `/admin/platform/nodes?search=${encodeURIComponent(strVal)}&nodeId=${encodeURIComponent(strVal)}&panel=logs`;
                    return (
                      <div key={item.param} className={styles.railItem}>
                        <div className={styles.railItemTop}>
                          <span className={styles.railLabel}>{item.label}</span>
                          <span className={styles.railActions}>
                            <UITooltip title={`${filterTooltip} · ${item.label}`}>
                              <Link
                                to={filterUrl}
                                className={styles.railActionLink}
                                aria-label={`${filterTooltip}: ${item.label}`}
                              >
                                <UIIcon name="filter" size="xs" />
                                <span>{filterLabel}</span>
                              </Link>
                            </UITooltip>
                            {item.param === 'nodeId' && canViewNodes && (
                              <Link
                                to={nodeUrl}
                                className={styles.railActionLink}
                                aria-label={t('observability.inspector.openNodeAria', undefined, 'Open node logs')}
                              >
                                {t('observability.logDetail.openNode', undefined, 'Node')}
                              </Link>
                            )}
                            <UICopyButton value={strVal} size="small" />
                          </span>
                        </div>
                        <Link to={filterUrl} className={styles.railValueLink}>
                          {strVal}
                        </Link>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>
    </UIPage>
  );
}
