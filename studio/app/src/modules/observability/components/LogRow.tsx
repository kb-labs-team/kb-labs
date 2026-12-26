import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, PanelRightOpen } from 'lucide-react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIButton, UITypographyParagraph } from '@kb-labs/studio-ui-kit';
import type { LogRecord } from '@kb-labs/studio-data-client';
import { formatInlineLogError, normalizeLogError, safeJsonStringify } from '../utils/log-error';
import styles from './LogRow.module.css';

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

function formatTimeWithMs(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return timestamp;
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export interface LogRowProps {
  log: LogRecord;
  active?: boolean;
  onInspect?: (log: LogRecord) => void;
}

/**
 * Compact log row — click or press Enter/Space to expand inline JSON (S-270.7).
 * Mutes debug/trace lines so info, warn, and error entries stand out naturally.
 */
export function LogRow({ log, active = false, onInspect }: LogRowProps) {
  const { t } = useLocale();
  const [expanded, setExpanded] = useState(false);
  const levelKey = String(log.level ?? 'info').toLowerCase();
  const levelColor = LEVEL_COLORS[levelKey] ?? 'var(--text-tertiary)';
  const levelLabel = LEVEL_LABELS[levelKey] ?? levelKey.toUpperCase().slice(0, 3);
  const serviceId = typeof log.serviceId === 'string' && log.serviceId ? log.serviceId : undefined;
  const reasonCode = typeof log.reasonCode === 'string' && log.reasonCode ? log.reasonCode : undefined;
  const isQuietLevel = levelKey === 'debug' || levelKey === 'trace';
  const isErrorLevel = levelKey === 'error' || levelKey === 'fatal';
  const normalizedError = normalizeLogError(log.err ?? log.error);
  const inlineError = formatInlineLogError(normalizedError);

  const messageClass = [
    styles.message,
    isQuietLevel ? styles.messageMuted : isErrorLevel ? styles.messageError : '',
  ]
    .filter(Boolean)
    .join(' ');

  const jsonString = useMemo(() => safeJsonStringify(log, 2), [log]);

  const handleToggle = () => setExpanded((v) => !v);

  return (
    <div
      className={styles.rowWrap}
      data-active={active ? 'true' : undefined}
      data-expanded={expanded ? 'true' : undefined}
    >
      <div className={styles.rowLine}>
        <button
          type="button"
          aria-expanded={expanded}
          onClick={handleToggle}
          className={styles.rowButton}
        >
          {expanded ? (
            <ChevronDown size={12} style={{ flexShrink: 0, color: 'var(--text-tertiary)' }} />
          ) : (
            <ChevronRight size={12} style={{ flexShrink: 0, color: 'var(--text-tertiary)' }} />
          )}
          <span className={styles.bar} style={{ background: levelColor }} />
          <span className={styles.time}>{formatTimeWithMs(log.time)}</span>
          <span className={styles.level} style={{ color: levelColor }}>
            {levelLabel}
          </span>
          {serviceId && serviceId !== log.plugin && (
            <span className={styles.serviceBadge}>{serviceId}</span>
          )}
          {log.plugin && <span className={styles.pluginBadge}>[{log.plugin}]</span>}
          {reasonCode && <span className={styles.reasonBadge}>{reasonCode}</span>}
          <span className={messageClass}>
            {String(log.msg || t('observability.logRow.noMessage', undefined, '(no message)'))}
            {inlineError ? ` (${inlineError})` : ''}
          </span>
        </button>

        {onInspect && (
          <UIButton
            variant="text"
            size="small"
            aria-label={t('observability.logRow.inspect', undefined, 'Inspect')}
            title={t('observability.logRow.inspectTitle', undefined, 'Inspect log details')}
            className={styles.inspectBtn}
            icon={<PanelRightOpen size={14} />}
            onClick={(e) => {
              e.stopPropagation();
              onInspect(log);
            }}
          />
        )}
      </div>

      {expanded && (
        <div className={styles.expanded}>
          {onInspect && (
            <div className={styles.expandedActions}>
              <UIButton size="small" onClick={() => onInspect(log)}>
                {t('observability.logRow.openInInspector', undefined, 'Open in Inspector')}
              </UIButton>
            </div>
          )}
          <UITypographyParagraph
            copyable={{ text: jsonString }}
            className={styles.jsonPre}
          >
            {jsonString}
          </UITypographyParagraph>
        </div>
      )}
    </div>
  );
}
