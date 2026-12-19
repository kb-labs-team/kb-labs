import * as React from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import {
  UIButton,
  UICopyButton,
  UIErrorState,
  UIInput,
  UIPage,
  UISkeleton,
  UITabs,
} from '@kb-labs/studio-ui-kit';
import type { LogRecord } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import styles from './log-detail-page.module.css';

const LEVEL_COLORS: Record<string, string> = {
  fatal: 'var(--error)',
  error: 'var(--error)',
  warn: 'var(--warning)',
  info: 'var(--info)',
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

function formatRelativeTime(timestamp: string | number): string {
  const ms = typeof timestamp === 'number' ? timestamp : new Date(timestamp).getTime();
  const seconds = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

const CORRELATION_DEFS: Array<{ param: string; label: string; read: (l: LogRecord) => unknown }> = [
  { param: 'traceId', label: 'traceId', read: (l) => l.traceId ?? l.trace },
  { param: 'requestId', label: 'requestId', read: (l) => l.requestId },
  { param: 'executionId', label: 'executionId', read: (l) => l.executionId },
  { param: 'runId', label: 'runId', read: (l) => l.runId },
  { param: 'service', label: 'serviceId', read: (l) => l.serviceId },
  { param: 'plugin', label: 'plugin', read: (l) => l.plugin },
  { param: 'reasonCode', label: 'reasonCode', read: (l) => l.reasonCode },
];

export function LogDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const sources = useDataSources();

  const [loading, setLoading] = React.useState(true);
  const [error, setError] = React.useState<Error | null>(null);
  const [log, setLog] = React.useState<LogRecord | null>(null);
  const [relatedLogs, setRelatedLogs] = React.useState<LogRecord[]>([]);
  const [fieldSearch, setFieldSearch] = React.useState('');
  const [stackOpen, setStackOpen] = React.useState(true);

  React.useEffect(() => {
    if (!id) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    sources.observability
      .getLog(id, true)
      .then((response) => {
        if (cancelled) return;
        const payload = response as { log?: LogRecord; related?: LogRecord[]; data?: { log?: LogRecord; related?: LogRecord[] } };
        setLog(payload.log ?? payload.data?.log ?? null);
        setRelatedLogs(payload.related ?? payload.data?.related ?? []);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id, sources.observability]);

  const jsonString = React.useMemo(() => {
    if (!log) return '';
    try {
      return JSON.stringify(log, null, 2);
    } catch {
      return String(log.msg ?? '');
    }
  }, [log]);

  if (loading) {
    return (
      <UIPage style={{ maxWidth: 1120 }}>
        <div className={styles.pageStack}>
          <div className={styles.topBar}>
            <Link to="/observability/logs" className={styles.backLink}>
              <ArrowLeft size={14} />
              <span>Logs</span>
            </Link>
          </div>
          <section className={styles.surface}>
            <UISkeleton active lines={6} />
          </section>
        </div>
      </UIPage>
    );
  }

  if (error || !log) {
    return (
      <UIPage style={{ maxWidth: 1120 }}>
        <div className={styles.pageStack}>
          <div className={styles.topBar}>
            <Link to="/observability/logs" className={styles.backLink}>
              <ArrowLeft size={14} />
              <span>Logs</span>
            </Link>
          </div>
          <UIErrorState
            layout="panel"
            title={error ? 'Could not load log' : 'Log not found'}
            description={error ? error.message : `No stored log entry matches ID "${id ?? ''}".`}
            onRetry={() => navigate('/observability/logs')}
            retryLabel="Back to Logs"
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
  const errorDetails = (log.err ?? log.error) as
    | { name?: string; message?: string; stack?: string; code?: string }
    | undefined;

  const correlationItems = CORRELATION_DEFS.map((def) => ({
    ...def,
    value: def.read(log),
  })).filter((entry): entry is typeof entry & { value: string | number } =>
    entry.value !== undefined && entry.value !== null && String(entry.value).length > 0,
  );

  const hasTraceCorrelation = Boolean(log.traceId || log.trace || log.requestId || log.executionId);

  const fieldEntries = Object.entries(log).filter(([k, v]) => {
    if (!fieldSearch.trim()) return true;
    const q = fieldSearch.toLowerCase();
    return (
      k.toLowerCase().includes(q) ||
      String(typeof v === 'object' ? JSON.stringify(v) : v).toLowerCase().includes(q)
    );
  });

  const fieldsTab = (
    <div>
      <UIInput
        placeholder="Search fields…"
        value={fieldSearch}
        onChange={(value: string) => setFieldSearch(value)}
        allowClear
      />
      <div className={styles.fieldList}>
        {fieldEntries.map(([k, v]) => {
          const strVal = typeof v === 'object' ? JSON.stringify(v) : String(v);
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
            <span className={styles.surfaceSubtitle}>No fields match &ldquo;{fieldSearch}&rdquo;.</span>
          </div>
        )}
      </div>
    </div>
  );

  const rawTab = (
    <div className={styles.jsonWrap}>
      <pre className={styles.jsonPre}>{jsonString}</pre>
    </div>
  );

  return (
    <UIPage style={{ maxWidth: 1120 }}>
      <div className={styles.pageStack}>
        {/* Compact navigation bar */}
        <header className={styles.topBar}>
          <div className={styles.topLeft}>
            <Link to="/observability/logs" className={styles.backLink}>
              <ArrowLeft size={14} />
              <span>Logs</span>
            </Link>
            <span className={styles.topSlash}>/</span>
            <span className={styles.logId}>{log.id ?? id}</span>
          </div>
          <div className={styles.topActions}>
            <UICopyButton value={window.location.href} size="small" label="Copy link" />
            <UICopyButton value={jsonString} size="small" label="Copy JSON" />
          </div>
        </header>

        {/* Surface 1 — Log entry summary */}
        <section className={styles.surface}>
          <div className={styles.metaLine}>
            <span className={styles.levelPill} style={{ color: levelColor }}>
              <span className={styles.levelBar} style={{ background: levelColor }} />
              {levelLabel}
            </span>
            <span className={styles.timestamp}>{formatDateTime(log.time)}</span>
            <span className={styles.relative}>({formatRelativeTime(log.time)})</span>
            {serviceId && serviceId !== pluginId && (
              <span className={styles.serviceBadge}>{serviceId}</span>
            )}
            {pluginId && <span className={styles.pluginBadge}>[{pluginId}]</span>}
            {reasonCode && <span className={styles.reasonBadge}>{reasonCode}</span>}
          </div>

          <h1 className={styles.message}>{String(log.msg ?? '(no message)')}</h1>

          {errorDetails && (
            <div className={styles.errorBlock}>
              <div className={styles.errorHead}>
                <span className={styles.errorName}>
                  {errorDetails.name || 'Error'}
                  {errorDetails.code ? ` · ${errorDetails.code}` : ''}
                </span>
                {errorDetails.stack && (
                  <div style={{ display: 'inline-flex', gap: 6 }}>
                    <UIButton size="small" variant="text" onClick={() => setStackOpen((v) => !v)}>
                      {stackOpen ? 'Hide stack' : 'Show stack'}
                    </UIButton>
                    <UICopyButton value={errorDetails.stack} size="small" />
                  </div>
                )}
              </div>
              {errorDetails.message && <div className={styles.errorMessage}>{errorDetails.message}</div>}
              {errorDetails.stack && stackOpen && (
                <pre className={styles.stackPre}>{errorDetails.stack}</pre>
              )}
            </div>
          )}

          {correlationItems.length > 0 && (
            <div className={styles.correlationSection}>
              <div className={styles.correlationGrid}>
                {correlationItems.map((item) => {
                  const strVal = String(item.value);
                  const filterUrl = `/observability/logs?mode=history&${encodeURIComponent(item.param)}=${encodeURIComponent(strVal)}`;
                  return (
                    <div key={item.param} className={styles.corrItem}>
                      <div className={styles.corrText}>
                        <span className={styles.corrLabel}>{item.label}</span>
                        <span className={styles.corrValue} title={strVal}>{strVal}</span>
                      </div>
                      <div className={styles.corrActions}>
                        <Link to={filterUrl} className={styles.filterLink}>Filter</Link>
                        <UICopyButton value={strVal} size="small" />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>

        {/* Surface 2 — Related logs */}
        {relatedLogs.length > 0 && (
          <section className={styles.surface}>
            <div className={styles.surfaceHeader}>
              <div className={styles.surfaceTitleGroup}>
                <h2 className={styles.surfaceTitle}>Related logs</h2>
                <span className={styles.surfaceCount}>{relatedLogs.length}</span>
              </div>
              <span className={styles.surfaceSubtitle}>
                {hasTraceCorrelation ? 'Same correlation ID' : '±1 min around this entry'}
              </span>
            </div>

            <div className={styles.relatedScroll}>
              {relatedLogs.map((rl, idx) => {
                const rlLevel = String(rl.level ?? 'info').toLowerCase();
                const rlColor = LEVEL_COLORS[rlLevel] ?? 'var(--text-tertiary)';
                const rlLabel = LEVEL_LABELS[rlLevel] ?? rlLevel.toUpperCase().slice(0, 3);
                const rlQuiet = rlLevel === 'debug' || rlLevel === 'trace';
                const rlService = typeof rl.serviceId === 'string' && rl.serviceId ? rl.serviceId : undefined;
                const rlPlugin = typeof rl.plugin === 'string' && rl.plugin ? rl.plugin : undefined;
                const isCurrent = rl.id === id;

                const content = (
                  <>
                    <span className={styles.levelBar} style={{ background: rlColor }} />
                    <span className={styles.relatedTime}>{formatTimeOnly(rl.time)}</span>
                    <span className={styles.relatedLevel} style={{ color: rlColor }}>{rlLabel}</span>
                    {rlService && rlService !== rlPlugin && (
                      <span className={styles.serviceBadge}>{rlService}</span>
                    )}
                    {rlPlugin && <span className={styles.pluginBadge}>[{rlPlugin}]</span>}
                    <span className={`${styles.relatedMsg} ${rlQuiet ? styles.relatedMsgMuted : ''}`}>
                      {String(rl.msg ?? '(no message)')}
                    </span>
                  </>
                );

                return rl.id && !isCurrent ? (
                  <Link
                    key={rl.id}
                    to={`/observability/logs/${rl.id}`}
                    className={styles.relatedRow}
                  >
                    {content}
                  </Link>
                ) : (
                  <div
                    key={rl.id ?? `${rl.time}-${idx}`}
                    className={`${styles.relatedRow} ${isCurrent ? styles.relatedRowCurrent : ''}`}
                  >
                    {content}
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Surface 3 — Structured fields & raw JSON */}
        <section className={styles.surface}>
          <UITabs
            items={[
              { key: 'fields', label: `Fields (${Object.keys(log).length})`, children: fieldsTab },
              { key: 'raw', label: 'Raw JSON', children: rawTab },
            ]}
          />
        </section>
      </div>
    </UIPage>
  );
}
