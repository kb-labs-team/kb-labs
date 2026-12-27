import React, { useMemo, useRef } from 'react';
import type {
  SourceSyntaxError,
  UnsupportedYamlConstruct,
} from '@kb-labs/workflow-contracts/authoring';
import type { NodeLineRange } from '../graph/layout';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export interface YamlEditorPaneProps {
  open: boolean;
  rawYaml: string;
  parseStatus: 'valid' | 'invalid';
  syntaxErrors: readonly SourceSyntaxError[];
  unsupportedConstructs: readonly UnsupportedYamlConstruct[];
  selectedRange?: NodeLineRange;
  expanded?: boolean;
  t: TranslateFn;
  onChangeYaml: (nextYaml: string) => void;
  onCursorLineChange?: (line: number) => void;
}

const MIN_PANE_HEIGHT = 160;
const MAX_PANE_HEIGHT = 480;
const DEFAULT_PANE_HEIGHT = 240;
const KEYBOARD_STEP = 24;

function clampPaneHeight(height: number): number {
  return Math.max(MIN_PANE_HEIGHT, Math.min(MAX_PANE_HEIGHT, Math.round(height)));
}

export const YamlEditorPane: React.FC<YamlEditorPaneProps> = ({
  open,
  rawYaml,
  parseStatus,
  syntaxErrors,
  unsupportedConstructs,
  selectedRange,
  expanded = false,
  t,
  onChangeYaml,
  onCursorLineChange,
}) => {
  const lines = useMemo(() => rawYaml.split('\n'), [rawYaml]);
  const gutterRef = useRef<HTMLDivElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const resizeStartRef = useRef<{ startY: number; startHeight: number } | null>(null);
  const [paneHeight, setPaneHeight] = React.useState<number | null>(null);
  const [resizing, setResizing] = React.useState(false);

  const stopResizing = React.useCallback(() => {
    activePointerIdRef.current = null;
    resizeStartRef.current = null;
    setResizing(false);
  }, []);

  React.useEffect(() => {
    if (!open || expanded) {
      stopResizing();
    }
  }, [open, expanded, stopResizing]);

  React.useEffect(() => {
    if (!resizing) {
      return;
    }
    const handleMove = (event: PointerEvent) => {
      if (
        activePointerIdRef.current !== null &&
        event.pointerId !== activePointerIdRef.current
      ) {
        return;
      }
      const start = resizeStartRef.current;
      if (!start) {
        return;
      }
      const deltaY = start.startY - event.clientY;
      setPaneHeight(clampPaneHeight(start.startHeight + deltaY));
    };
    const handleEnd = (event: PointerEvent) => {
      if (
        activePointerIdRef.current !== null &&
        event.pointerId !== activePointerIdRef.current
      ) {
        return;
      }
      stopResizing();
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);
    };
  }, [resizing, stopResizing]);

  const errorLines = useMemo(() => {
    const set = new Set<number>();
    for (const err of syntaxErrors) {
      if (typeof err.line === 'number') {
        set.add(err.line);
      }
    }
    return set;
  }, [syntaxErrors]);

  if (!open) {
    return null;
  }

  const currentHeight = paneHeight ?? DEFAULT_PANE_HEIGHT;

  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? KEYBOARD_STEP * 2 : KEYBOARD_STEP;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setPaneHeight((prev) => clampPaneHeight((prev ?? currentHeight) + step));
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setPaneHeight((prev) => clampPaneHeight((prev ?? currentHeight) - step));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setPaneHeight(MIN_PANE_HEIGHT);
    } else if (event.key === 'End') {
      event.preventDefault();
      setPaneHeight(MAX_PANE_HEIGHT);
    }
  };

  const handleCursor = (target: HTMLTextAreaElement) => {
    if (!onCursorLineChange) {
      return;
    }
    const selectionStart = target.selectionStart ?? 0;
    const line = target.value.slice(0, selectionStart).split('\n').length;
    onCursorLineChange(line);
  };

  return (
    <section
      ref={sectionRef}
      className={`${styles.yamlPane} ${expanded ? styles.yamlPaneExpanded : ''}`}
      style={!expanded && paneHeight !== null ? { height: paneHeight, flexBasis: paneHeight } : undefined}
      aria-label={t('yaml.title')}
      data-testid="yaml-editor-pane"
    >
      {!expanded && (
        <div
          role="separator"
          tabIndex={0}
          aria-orientation="horizontal"
          aria-label={t('yaml.resizeHandle', undefined, 'Resize YAML editor')}
          aria-valuemin={MIN_PANE_HEIGHT}
          aria-valuemax={MAX_PANE_HEIGHT}
          aria-valuenow={currentHeight}
          data-testid="yaml-resize-handle"
          className={`${styles.yamlResizeHandle} ${resizing ? styles.yamlResizeHandleActive : ''}`}
          onPointerDown={(e) => {
            e.preventDefault();
            const rectHeight = sectionRef.current?.getBoundingClientRect().height;
            const startHeight =
              rectHeight && rectHeight > 0 ? rectHeight : currentHeight;
            activePointerIdRef.current = e.pointerId;
            resizeStartRef.current = { startY: e.clientY, startHeight };
            e.currentTarget.setPointerCapture?.(e.pointerId);
            setResizing(true);
          }}
          onLostPointerCapture={() => {
            stopResizing();
          }}
          onKeyDown={handleResizeKeyDown}
        />
      )}
      <div className={styles.yamlPaneHeader}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
          <strong>{t('yaml.title')}</strong>
          <span
            className={styles.trustBadge}
            style={{
              color:
                parseStatus === 'valid'
                  ? 'var(--success, #22c55e)'
                  : 'var(--error, #ef4444)',
            }}
            data-testid="yaml-parse-status"
          >
            {parseStatus === 'valid' ? t('yaml.valid') : t('yaml.invalid')}
          </span>
          {selectedRange && (
            <span className={styles.stepSublabel} data-testid="yaml-selected-range">
              {t('yaml.selectedRange', {
                start: selectedRange.startLine,
                end: selectedRange.endLine,
              })}
            </span>
          )}
        </div>
      </div>

      {syntaxErrors.length > 0 && (
        <div
          className={styles.errorBox}
          style={{ borderRadius: 0, borderLeft: 0, borderRight: 0 }}
          role="alert"
          data-testid="yaml-syntax-errors"
        >
          {syntaxErrors.map((err, idx) => (
            <div key={idx}>
              {err.line ? `${t('yaml.lineLabel', { line: err.line })}: ` : ''}
              {err.message}
            </div>
          ))}
        </div>
      )}

      {unsupportedConstructs.length > 0 && (
        <div
          className={styles.noticeBox}
          style={{ borderRadius: 0, borderLeft: 0, borderRight: 0 }}
          role="status"
          data-testid="yaml-unsupported-constructs"
        >
          {unsupportedConstructs.map((item, idx) => (
            <div key={idx}>
              {item.line ? `${t('yaml.lineLabel', { line: item.line })}: ` : ''}
              {t('yaml.unsupportedWarning', { detail: item.message })}
            </div>
          ))}
        </div>
      )}

      <div className={styles.yamlEditorWrap}>
        <div ref={gutterRef} className={styles.yamlGutter} aria-hidden="true">
          {lines.map((_, idx) => {
            const lineNum = idx + 1;
            const isError = errorLines.has(lineNum);
            const isSelected =
              selectedRange !== undefined &&
              lineNum >= selectedRange.startLine &&
              lineNum <= selectedRange.endLine;
            return (
              <div
                key={lineNum}
                className={
                  isError
                    ? styles.yamlGutterLineError
                    : isSelected
                      ? styles.yamlGutterLineActive
                      : undefined
                }
              >
                {lineNum}
              </div>
            );
          })}
        </div>
        <textarea
          aria-label={t('yaml.ariaLabel')}
          className={styles.yamlTextarea}
          spellCheck={false}
          value={rawYaml}
          onChange={(e) => onChangeYaml(e.target.value)}
          onScroll={(e) => {
            if (gutterRef.current) {
              gutterRef.current.scrollTop = e.currentTarget.scrollTop;
            }
          }}
          onClick={(e) => handleCursor(e.currentTarget)}
          onKeyUp={(e) => handleCursor(e.currentTarget)}
          data-testid="yaml-textarea"
        />
      </div>
    </section>
  );
};
