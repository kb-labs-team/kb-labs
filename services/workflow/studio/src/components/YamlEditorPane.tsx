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
      className={`${styles.yamlPane} ${expanded ? styles.yamlPaneExpanded : ''}`}
      aria-label={t('yaml.title')}
      data-testid="yaml-editor-pane"
    >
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
