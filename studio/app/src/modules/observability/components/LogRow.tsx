import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { UIButton, UITypographyParagraph } from '@kb-labs/studio-ui-kit';
import type { LogRecord } from '@kb-labs/studio-data-client';

const LEVEL_COLORS: Record<string, string> = {
  error: 'var(--error)',
  warn: 'var(--warning)',
  info: 'var(--info)',
  debug: 'var(--text-tertiary)',
  trace: 'var(--text-tertiary)',
};

function formatTime(timestamp: string): string {
  return new Date(timestamp).toLocaleTimeString();
}

/**
 * Compact, single-line log row — click to expand raw JSON.
 * Replaces the old UIAccordion-per-row rendering (huge padding, generic chevron).
 */
export function LogRow({ log }: { log: LogRecord }) {
  const [expanded, setExpanded] = useState(false);
  const levelColor = LEVEL_COLORS[log.level] ?? 'var(--text-tertiary)';

  const jsonString = useMemo(() => {
    try {
      return JSON.stringify(log, null, 2);
    } catch {
      return JSON.stringify(
        {
          ...log,
          err: log.err
            ? {
                name: String(log.err.name || 'Error'),
                message: String(log.err.message || ''),
                stack: String(log.err.stack || '').split('\n').slice(0, 10).join('\n'),
              }
            : undefined,
        },
        null,
        2
      );
    }
  }, [log]);

  return (
    <div style={{ borderBottom: '1px solid var(--border-primary)' }}>
      <UIButton
        variant="text"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        style={{
          width: '100%',
          height: 'auto',
          justifyContent: 'flex-start',
          textAlign: 'left',
          fontFamily: 'ui-monospace, monospace',
          fontSize: 12,
        }}
      >
        {expanded ? (
          <ChevronDown size={12} style={{ flexShrink: 0, color: 'var(--text-tertiary)' }} />
        ) : (
          <ChevronRight size={12} style={{ flexShrink: 0, color: 'var(--text-tertiary)' }} />
        )}
        <span style={{ width: 3, height: 14, borderRadius: 2, background: levelColor, flexShrink: 0 }} />
        <span style={{ color: 'var(--text-tertiary)', flexShrink: 0 }}>{formatTime(log.time)}</span>
        <span style={{ color: levelColor, fontWeight: 600, flexShrink: 0, minWidth: 44 }}>
          {log.level.toUpperCase()}
        </span>
        {log.plugin && <span style={{ color: 'var(--info)', flexShrink: 0 }}>[{log.plugin}]</span>}
        <span
          style={{
            color: 'var(--text-primary)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
          }}
        >
          {String(log.msg || '(no message)')}
          {log.err ? ` (${String(log.err.name || 'Error')})` : ''}
        </span>
      </UIButton>
      {expanded && (
        <div style={{ background: 'var(--bg-tertiary)', padding: 12 }}>
          <UITypographyParagraph
            copyable={{ text: jsonString }}
            style={{
              marginBottom: 0,
              fontSize: 12,
              fontFamily: 'ui-monospace, monospace',
              whiteSpace: 'pre-wrap',
              maxHeight: 400,
              overflow: 'auto',
            }}
          >
            {jsonString}
          </UITypographyParagraph>
        </div>
      )}
    </div>
  );
}

