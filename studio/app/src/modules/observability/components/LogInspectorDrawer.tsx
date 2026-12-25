import * as React from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { useCan } from '@/auth/auth-provider';
import {
  UIButton,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIInput,
  UISkeleton,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import type { LogRecord, ObservabilityDataSource } from '@kb-labs/studio-data-client';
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

const CORRELATION_FIELDS: Array<{ key: LogFilterKey; label: string; read: (log: LogRecord) => unknown }> = [
  { key: 'nodeId', label: 'nodeId', read: (l) => l.nodeId },
  { key: 'service', label: 'serviceId', read: (l) => l.serviceId },
  { key: 'plugin', label: 'plugin', read: (l) => l.plugin },
  { key: 'reasonCode', label: 'reasonCode', read: (l) => l.reasonCode },
  { key: 'traceId', label: 'traceId', read: (l) => l.traceId ?? l.trace },
  { key: 'requestId', label: 'requestId', read: (l) => l.requestId },
  { key: 'executionId', label: 'executionId', read: (l) => l.executionId },
  { key: 'runId', label: 'runId', read: (l) => l.runId },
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
  const canViewNodes = useCan(PERMISSIONS.PLATFORM_SETTINGS_READ);
  const [fieldSearch, setFieldSearch] = React.useState('');
  const [stackOpen, setStackOpen] = React.useState(true);
  const [related, setRelated] = React.useState<LogRecord[]>([]);
  const [relatedLoading, setRelatedLoading] = React.useState(false);

  React.useEffect(() => {
    if (!open || !log?.id) {
      setRelated([]);
      return;
    }
    let cancelled = false;
    setRelatedLoading(true);
    source
      .getLog(log.id, true)
      .then((res) => {
        if (!cancelled) {
          const payload = (res as { data?: { related?: LogRecord[] }; related?: LogRecord[] });
          setRelated(payload.related ?? payload.data?.related ?? []);
        }
      })
      .catch(() => {
        if (!cancelled) setRelated([]);
      })
      .finally(() => {
        if (!cancelled) setRelatedLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, log?.id, source]);

  const jsonString = React.useMemo(() => {
    if (!log) return '';
    try {
      return JSON.stringify(log, null, 2);
    } catch {
      return String(log.msg ?? '');
    }
  }, [log]);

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

  const errorDetails = (log.err ?? log.error) as
    | { name?: string; message?: string; stack?: string; code?: string }
    | undefined;
  const levelUpper = String(log.level ?? 'info').toUpperCase();
  const correlationEntries = CORRELATION_FIELDS.map((def) => ({
    ...def,
    value: def.read(log),
  })).filter((entry): entry is typeof entry & { value: string | number } =>
    entry.value !== undefined && entry.value !== null && String(entry.value).length > 0,
  );

  const extraEntries: Array<[string, string]> = [];
  if (typeof log.operation === 'string' && log.operation) extraEntries.push(['operation', log.operation]);
  if (typeof log.diagnosticDomain === 'string' && log.diagnosticDomain) extraEntries.push(['diagnosticDomain', log.diagnosticDomain]);
  if (typeof log.durationMs === 'number') extraEntries.push(['durationMs', `${log.durationMs} ms`]);
  if (typeof log.statusCode === 'number') extraEntries.push(['statusCode', String(log.statusCode)]);

  const allEntries = Object.entries(log).filter(([k, v]) => {
    if (!fieldSearch.trim()) return true;
    const q = fieldSearch.toLowerCase();
    return k.toLowerCase().includes(q) || String(typeof v === 'object' ? JSON.stringify(v) : v).toLowerCase().includes(q);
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
                  <span className={styles.fieldVal}>{strVal}</span>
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
                      <Link
                        to={`/admin/platform/nodes?search=${encodeURIComponent(strVal)}&nodeId=${encodeURIComponent(strVal)}&panel=logs`}
                        aria-label={t('observability.inspector.openNodeAria', undefined, 'Open node logs')}
                      >
                        <UIButton size="small" variant="text">
                          {t('observability.inspector.openNode', undefined, 'Node')}
                        </UIButton>
                      </Link>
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
      <UIInput
        placeholder={t('observability.inspector.searchFieldsPlaceholder', undefined, 'Search fields...')}
        value={fieldSearch}
        onChange={(value: string) => setFieldSearch(value)}
        allowClear
        style={{ marginBottom: 8 }}
      />
      <div className={styles.fieldList}>
        {allEntries.map(([k, v]) => {
          const strVal = typeof v === 'object' ? JSON.stringify(v) : String(v);
          return (
            <div key={k} className={styles.fieldRow}>
              <span className={styles.fieldKey}>{k}</span>
              <span className={styles.fieldVal}>{strVal}</span>
              <UICopyButton value={strVal} size="small" />
            </div>
          );
        })}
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
    <UISkeleton active lines={5} />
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
      {related.map((item, idx) => (
        <button
          key={item.id ?? `${item.time}-${idx}`}
          type="button"
          className={styles.relatedItem}
          onClick={() => onSelectLog(item)}
        >
          <span className={styles.relatedHead}>
            <span>{formatExactTime(item.time)}</span>
            <span>{String(item.level).toUpperCase()}</span>
            {item.serviceId && <span>{item.serviceId}</span>}
            {item.plugin && <span>[{item.plugin}]</span>}
          </span>
          <span>{String(item.msg ?? t('observability.inspector.noMessage', undefined, '(no message)'))}</span>
        </button>
      ))}
    </div>
  );

  const rawTab = (
    <div>
      <div className={styles.actionsRow}>
        <UICopyButton value={jsonString} size="small" label={t('observability.inspector.copyJson', undefined, 'Copy JSON')} />
      </div>
      <pre className={styles.jsonPre}>{jsonString}</pre>
    </div>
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
            {log.reasonCode ? ` · ${log.reasonCode}` : ''}
          </div>
          {errorDetails?.message && <div>{errorDetails.message}</div>}
          {errorDetails?.stack && (
            <>
              <div style={{ marginTop: 8 }}>
                <UIButton size="small" variant="text" onClick={() => setStackOpen((v) => !v)}>
                  {stackOpen
                    ? t('observability.inspector.hideStackTrace', undefined, 'Hide stack trace')
                    : t('observability.inspector.showStackTrace', undefined, 'Show stack trace')}
                </UIButton>
              </div>
              {stackOpen && <pre className={styles.stackPre}>{errorDetails.stack}</pre>}
            </>
          )}
        </div>
      )}

      <div className={styles.actionsRow}>
        <UICopyButton value={jsonString} size="small" label={t('observability.inspector.copyJson', undefined, 'Copy JSON')} />
        {log.id && (
          <Link to={`/observability/logs/${log.id}`}>
            <UIButton size="small">{t('observability.inspector.openFullPage', undefined, 'Open full page')}</UIButton>
          </Link>
        )}
      </div>

      <UITabs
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
