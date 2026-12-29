import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { useCan } from '@/auth/auth-provider';
import {
  UIBox,
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIErrorState,
  UIInput,
  UISkeletonDetail,
  UITabs,
  UITag,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import type { LogRecord, ObservabilityDataSource } from '@kb-labs/studio-data-client';
import {
  buildMiniTrace,
  classifyRelatedLogs,
  normalizeLogError,
  safeJsonStringify,
  windowMiniTrace,
} from '../utils/log-error';
import styles from './LogInspectorDrawer.module.css';

export type LogFilterKey = 'plugin' | 'service' | 'nodeId' | 'traceId' | 'requestId' | 'executionId' | 'runId' | 'reasonCode';

export interface LogInspectorDrawerProps {
  log: LogRecord | null;
  open: boolean;
  source: ObservabilityDataSource;
  onClose: () => void;
  onSelectLog: (log: LogRecord) => void;
  onApplyFilter: (key: LogFilterKey, value: string) => void;
}

function formatExactTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function formatTimeOnly(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

const CORRELATION_FIELDS: Array<{ key: LogFilterKey; labelKey: string; fallbackLabel: string; read: (log: LogRecord) => unknown }> = [
  { key: 'nodeId', labelKey: 'observability.inspector.fieldNodeId', fallbackLabel: 'nodeId', read: (l) => l.nodeId },
  { key: 'service', labelKey: 'observability.inspector.fieldServiceId', fallbackLabel: 'serviceId', read: (l) => l.serviceId },
  { key: 'plugin', labelKey: 'observability.inspector.fieldPlugin', fallbackLabel: 'plugin', read: (l) => l.plugin },
  { key: 'reasonCode', labelKey: 'observability.inspector.fieldReasonCode', fallbackLabel: 'reasonCode', read: (l) => l.reasonCode },
  { key: 'traceId', labelKey: 'observability.inspector.fieldTraceId', fallbackLabel: 'traceId', read: (l) => l.traceId ?? l.trace },
  { key: 'requestId', labelKey: 'observability.inspector.fieldRequestId', fallbackLabel: 'requestId', read: (l) => l.requestId },
  { key: 'executionId', labelKey: 'observability.inspector.fieldExecutionId', fallbackLabel: 'executionId', read: (l) => l.executionId },
  { key: 'runId', labelKey: 'observability.inspector.fieldRunId', fallbackLabel: 'runId', read: (l) => l.runId },
];

export function LogInspectorDrawer({
  log,
  open,
  source,
  onClose,
  onSelectLog,
  onApplyFilter,
}: LogInspectorDrawerProps) {
  const { t } = useLocale();
  const navigate = useNavigate();
  const canViewNodes = useCan(PERMISSIONS.PLATFORM_SETTINGS_READ);
  const [fieldSearch, setFieldSearch] = React.useState('');
  const [stackOpen, setStackOpen] = React.useState(true);
  const [activeTab, setActiveTab] = React.useState('details');
  const [related, setRelated] = React.useState<LogRecord[]>([]);
  const [relatedLoading, setRelatedLoading] = React.useState(false);
  const [relatedError, setRelatedError] = React.useState<Error | null>(null);
  const [relatedRetrySeq, setRelatedRetrySeq] = React.useState(0);
  const [showAllRelated, setShowAllRelated] = React.useState(false);

  // Reset per-log ephemeral UI state when switching rows or closing drawer
  React.useEffect(() => {
    setFieldSearch('');
    setStackOpen(true);
    setActiveTab('details');
    setShowAllRelated(false);
  }, [log?.id, log?.time, open]);

  React.useEffect(() => {
    if (!open || !log?.id) {
      setRelated([]);
      setRelatedError(null);
      return;
    }
    let cancelled = false;
    setRelatedLoading(true);
    setRelatedError(null);
    source
      .getLog(log.id, true)
      .then((res) => {
        if (!cancelled) {
          const payload = res as { data?: { related?: LogRecord[] }; related?: LogRecord[] };
          setRelated(payload.related ?? payload.data?.related ?? []);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setRelated([]);
          setRelatedError(err instanceof Error ? err : new Error(String(err)));
        }
      })
      .finally(() => {
        if (!cancelled) setRelatedLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, log?.id, source, relatedRetrySeq]);

  const jsonString = React.useMemo(() => {
    if (!log) return '';
    return safeJsonStringify(log, 2);
  }, [log]);

  const miniTrace = React.useMemo(() => {
    if (!log) return [];
    return buildMiniTrace(log, related);
  }, [log, related]);

  const relatedClassification = React.useMemo(() => {
    if (!log || related.length === 0) {
      return { mode: 'surrounding' as const, sharedService: undefined };
    }
    return classifyRelatedLogs(log, related);
  }, [log, related]);

  const isRelatedWindowable =
    relatedClassification.mode === 'surrounding'
      ? miniTrace.length > 11
      : miniTrace.length > 20;

  const displayedTrace = React.useMemo(() => {
    if (showAllRelated || !isRelatedWindowable) {
      return { items: miniTrace, hiddenBefore: 0, hiddenAfter: 0 };
    }
    return windowMiniTrace(miniTrace, (m) => m.isAnchor, 4);
  }, [miniTrace, showAllRelated, isRelatedWindowable]);

  if (!log) {
    return (
      <UIDrawer
        open={open}
        onClose={onClose}
        width={580}
        height="88dvh"
        mobileBottomSheet
        title={t('observability.inspector.title', undefined, 'Log Inspector')}
      >
        <UIEmptyState
          title={t('observability.inspector.emptyTitle', undefined, 'No log selected')}
          description={t('observability.inspector.emptyDescription', undefined, 'Select a log entry to inspect its details.')}
        />
      </UIDrawer>
    );
  }

  const errorDetails = normalizeLogError(log.err ?? log.error);
  const levelUpper = String(log.level ?? 'info').toUpperCase();
  const correlationEntries = CORRELATION_FIELDS.map((def) => ({
    ...def,
    label: t(def.labelKey, undefined, def.fallbackLabel),
    value: def.read(log),
  })).filter((entry): entry is typeof entry & { value: string | number } =>
    entry.value !== undefined && entry.value !== null && String(entry.value).length > 0,
  );

  const extraEntries: Array<[string, string]> = [];
  if (typeof log.operation === 'string' && log.operation) {
    extraEntries.push([t('observability.inspector.contextOperation', undefined, 'operation'), log.operation]);
  }
  if (typeof log.diagnosticDomain === 'string' && log.diagnosticDomain) {
    extraEntries.push([t('observability.inspector.contextDomain', undefined, 'diagnosticDomain'), log.diagnosticDomain]);
  }
  if (typeof log.durationMs === 'number') {
    extraEntries.push([
      t('observability.inspector.contextDuration', undefined, 'duration'),
      t('observability.inspector.durationMsValue', { value: log.durationMs }, '{value} ms'),
    ]);
  }
  if (typeof log.statusCode === 'number') {
    extraEntries.push([t('observability.inspector.contextStatusCode', undefined, 'statusCode'), String(log.statusCode)]);
  }

  const allEntries = Object.entries(log).filter(([k, v]) => {
    if (!fieldSearch.trim()) return true;
    const q = fieldSearch.toLowerCase();
    const serialized = typeof v === 'object' && v !== null ? safeJsonStringify(v, 0) : String(v);
    return k.toLowerCase().includes(q) || serialized.toLowerCase().includes(q);
  });

  const detailsTab = (
    <div>
      {correlationEntries.length > 0 && (
        <>
          <div className={styles.sectionHeading}>
            {t('observability.inspector.correlationHeading', undefined, 'Correlation & Filterable Fields')}
          </div>
          <div className={styles.fieldList}>
            {correlationEntries.map((entry) => {
              const strVal = String(entry.value);
              return (
                <div key={entry.key} className={styles.fieldRow}>
                  <span className={styles.fieldKey}>{entry.label}</span>
                  <UITooltip title={strVal}>
                    <span className={styles.fieldVal}>{strVal}</span>
                  </UITooltip>
                  <span className={styles.fieldActions}>
                    <UIButton
                      size="small"
                      variant="text"
                      aria-label={t('observability.inspector.filterAria', { field: entry.label }, 'Filter {field}')}
                      onClick={() => onApplyFilter(entry.key, strVal)}
                    >
                      {t('observability.inspector.filter', undefined, 'Filter')}
                    </UIButton>
                    {entry.key === 'nodeId' && canViewNodes && (
                      <UIButton
                        size="small"
                        variant="text"
                        aria-label={t('observability.inspector.openNodeAria', undefined, 'Open node logs')}
                        onClick={() =>
                          navigate(`/admin/platform/nodes?search=${encodeURIComponent(strVal)}&nodeId=${encodeURIComponent(strVal)}&panel=logs`)
                        }
                      >
                        {t('observability.inspector.openNode', undefined, 'Node')}
                      </UIButton>
                    )}
                    <UICopyButton value={strVal} size="small" />
                  </span>
                </div>
              );
            })}
          </div>
        </>
      )}

      {extraEntries.length > 0 && (
        <>
          <div className={styles.sectionHeading}>
            {t('observability.inspector.contextHeading', undefined, 'Context')}
          </div>
          <div className={styles.fieldList}>
            {extraEntries.map(([k, v]) => (
              <div key={k} className={styles.fieldRow}>
                <span className={styles.fieldKey}>{k}</span>
                <span className={styles.fieldVal}>{v}</span>
                <UICopyButton value={v} size="small" />
              </div>
            ))}
          </div>
        </>
      )}

      <div className={styles.sectionHeading}>
        {t('observability.inspector.allFieldsHeading', { count: Object.keys(log).length }, 'All Fields ({count})')}
      </div>
      <UIBox mb={2}>
        <UIInput
          placeholder={t('observability.inspector.searchFieldsPlaceholder', undefined, 'Search fields...')}
          value={fieldSearch}
          onChange={(value: string) => setFieldSearch(value)}
          allowClear
        />
      </UIBox>
      <div className={styles.fieldList}>
        {allEntries.map(([k, v]) => {
          const strVal = typeof v === 'object' && v !== null ? safeJsonStringify(v, 0) : String(v);
          return (
            <div key={k} className={styles.fieldRow}>
              <span className={styles.fieldKey}>{k}</span>
              <span className={styles.fieldVal}>{strVal}</span>
              <UICopyButton value={strVal} size="small" />
            </div>
          );
        })}
        {allEntries.length === 0 && (
          <div className={styles.emptyFieldMsg}>
            {t('observability.inspector.noMatchingFields', { query: fieldSearch }, 'No fields match “{query}”.')}
          </div>
        )}
      </div>
    </div>
  );

  const relatedTab = !log.id ? (
    <UIEmptyState
      title={t('observability.inspector.relatedUnavailableTitle', undefined, 'Related logs unavailable')}
      description={t(
        'observability.inspector.relatedUnavailableDescription',
        undefined,
        'Live stream entries without a stored ID cannot load correlated records.',
      )}
    />
  ) : relatedLoading ? (
    <UISkeletonDetail
      variant="drawer"
      label={t('observability.logs.loadingDetails', undefined, 'Loading log details…')}
    />
  ) : relatedError ? (
    <UIErrorState
      layout="panel"
      title={t('observability.inspector.relatedErrorTitle', undefined, 'Could not load related logs')}
      description={relatedError.message}
      showRetry
      retryText={t('observability.inspector.retry', undefined, 'Retry')}
      onRetry={() => setRelatedRetrySeq((v) => v + 1)}
    />
  ) : related.length === 0 ? (
    <UIEmptyState
      title={t('observability.inspector.noRelatedTitle', undefined, 'No related logs')}
      description={t(
        'observability.inspector.noRelatedDescription',
        undefined,
        'No other entries share this trace, request, or execution ID within ±1 minute.',
      )}
    />
  ) : (
    <div className={styles.relatedList}>
      <div className={styles.relatedMetaBar}>
        <span className={styles.relatedSubtitle}>
          {relatedClassification.mode === 'correlated'
            ? t('observability.logDetail.sameCorrelationId', undefined, 'Same correlation ID')
            : relatedClassification.sharedService
              ? t(
                  'observability.logDetail.surroundingSubtitleService',
                  { service: relatedClassification.sharedService },
                  '±1 min · {service}',
                )
              : t('observability.logDetail.surroundingSubtitle', undefined, '±1 min · same service')}
        </span>
        {isRelatedWindowable && (
          <UIButton size="small" variant="text" onClick={() => setShowAllRelated((v) => !v)}>
            {showAllRelated
              ? t('observability.logDetail.showWindowRelated', undefined, 'Show ±4 around current')
              : t(
                  'observability.logDetail.showAllRelated',
                  { count: miniTrace.length },
                  'Show all {count} entries',
                )}
          </UIButton>
        )}
      </div>

      {displayedTrace.hiddenBefore > 0 && (
        <div className={styles.relatedHiddenCue}>
          {t('observability.logDetail.hiddenEarlier', { count: displayedTrace.hiddenBefore }, '{count} earlier')}
        </div>
      )}

      {displayedTrace.items.map(({ record: item, isAnchor, delta }, idx) => (
        <button
          key={item.id ?? `${item.time}-${idx}`}
          type="button"
          className={`${styles.relatedItem} ${isAnchor ? styles.relatedItemAnchor : ''}`}
          aria-current={isAnchor ? 'true' : undefined}
          onClick={() => {
            if (!isAnchor) onSelectLog(item);
          }}
        >
          <span className={styles.relatedHead}>
            <span className={styles.relatedMetaLeft}>
              <span>{formatTimeOnly(item.time)}</span>
              <span className={styles.relatedLevel}>{String(item.level).toUpperCase()}</span>
              {item.serviceId && item.serviceId !== relatedClassification.sharedService && (
                <span className={styles.relatedService}>{item.serviceId}</span>
              )}
              {item.plugin && <span className={styles.relatedPlugin}>[{item.plugin}]</span>}
            </span>
            <span className={isAnchor ? styles.relatedCurrentBadge : styles.relatedDelta}>
              {isAnchor ? t('observability.related.current', undefined, 'Current') : delta.label}
            </span>
          </span>
          <span className={styles.relatedMessage}>
            {String(item.msg ?? t('observability.inspector.noMessage', undefined, '(no message)'))}
          </span>
        </button>
      ))}

      {displayedTrace.hiddenAfter > 0 && (
        <div className={styles.relatedHiddenCue}>
          {t('observability.logDetail.hiddenLater', { count: displayedTrace.hiddenAfter }, '{count} later')}
        </div>
      )}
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

  return (
    <UIDrawer
      open={open}
      onClose={onClose}
      width={580}
      height="88dvh"
      mobileBottomSheet
      title={
        <div className={styles.headerMeta}>
          <UITag variant={log.level === 'error' || log.level === 'fatal' ? 'error' : log.level === 'warn' ? 'warning' : 'info'}>
            {levelUpper}
          </UITag>
          <span className={styles.timestamp}>{formatExactTime(log.time)}</span>
        </div>
      }
    >
      <div className={styles.messageBox}>
        {String(log.msg ?? t('observability.inspector.noMessage', undefined, '(no message)'))}
      </div>

      {(errorDetails || log.reasonCode) && (
        <div className={styles.errorBox}>
          <div className={styles.errorTitle}>
            {errorDetails?.name ?? t('observability.inspector.diagnosticFallback', undefined, 'Diagnostic')}
            {errorDetails?.code ? ` · ${errorDetails.code}` : ''}
            {log.reasonCode ? ` · ${log.reasonCode}` : ''}
          </div>
          {errorDetails?.message && <div className={styles.errorMessage}>{errorDetails.message}</div>}
          {errorDetails?.stack && (
            <>
              <UIBox mt={2}>
                <UIButton size="small" variant="text" onClick={() => setStackOpen((v) => !v)}>
                  {stackOpen
                    ? t('observability.inspector.hideStackTrace', undefined, 'Hide stack trace')
                    : t('observability.inspector.showStackTrace', undefined, 'Show stack trace')}
                </UIButton>
              </UIBox>
              {stackOpen && <pre className={styles.stackPre}>{errorDetails.stack}</pre>}
            </>
          )}
        </div>
      )}

      <div className={styles.actionsRow}>
        <UICopyButton value={jsonString} size="small" label={t('observability.inspector.copyJson', undefined, 'Copy JSON')} />
        {log.id && (
          <UIButton size="small" onClick={() => navigate(`/observability/logs/${encodeURIComponent(log.id!)}`)}>
            {t('observability.inspector.openFullPage', undefined, 'Open full page')}
          </UIButton>
        )}
      </div>

      <UITabs
        activeKey={activeTab}
        onChange={setActiveTab}
        items={[
          { key: 'details', label: t('observability.inspector.tabDetails', undefined, 'Details'), children: detailsTab },
          {
            key: 'related',
            label: related.length
              ? t('observability.inspector.tabRelatedCount', { count: related.length }, 'Related ({count})')
              : t('observability.inspector.tabRelated', undefined, 'Related'),
            children: relatedTab,
          },
          { key: 'raw', label: t('observability.inspector.tabRaw', undefined, 'Raw JSON'), children: rawTab },
        ]}
      />
    </UIDrawer>
  );
}
