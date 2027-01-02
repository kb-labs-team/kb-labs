/**
 * UIDiffViewer — renders unified or split git diffs with real `@@` hunk headers,
 * dual old/new line-number gutters, intra-line emphasis, scoped `Mod+F` search,
 * inline action/slot hooks, and optional external syntax tokenization.
 *
 * Shiki syntax highlighting is NOT imported here so the core UI Kit bundle
 * stays lean; `@kb-labs/sdk/studio-code` passes `tokenizeLines`.
 *
 * @demoArgs {"diff":"@@ -1,3 +1,3 @@\n export function greet() {\n-  return 'old';\n+  return 'new';\n }","showLineNumbers":true,"maxHeight":320}
 */

import * as React from 'react';
import { theme } from 'antd';
import clsx from 'clsx';
import {
  buildSplitRows,
  computeUnifiedInlineHighlights,
  detectLanguageFromPath,
  parseUnifiedDiff,
  type InlineRange,
} from './diff-parser';
import styles from './UIDiffViewer.module.css';

export type DiffViewMode = 'unified' | 'split';
export type DiffLineSide = 'old' | 'new' | 'context';

export interface DiffLineTarget {
  side: DiffLineSide;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
  hunkIndex: number;
}

export interface CodeToken {
  content: string;
  color?: string;
  fontStyle?: number;
}

export type CodeTokenLines = readonly (readonly CodeToken[])[];

export type CodeLineTokenizer = (
  lines: string[],
  lang: string | undefined,
  isDark: boolean,
  onUpdate: (tokens: CodeTokenLines) => void,
  signal: AbortSignal,
) => void;

export interface UIDiffViewerProps {
  /** Raw diff string (git diff output) */
  diff: string;
  /** Optional file path for toolbar display and language auto-detection */
  filePath?: string;
  /** Explicit syntax language override */
  language?: string;
  /** Show line numbers (default: true) */
  showLineNumbers?: boolean;
  /** Max height in pixels or CSS length (default: 500) */
  maxHeight?: number | string;
  /** Controlled view mode */
  viewMode?: DiffViewMode;
  /** Initial view mode when uncontrolled (default: 'unified') */
  defaultViewMode?: DiffViewMode;
  /** View mode change callback */
  onViewModeChange?: (mode: DiffViewMode) => void;
  /** Enable scoped Mod+F in-viewer search (default: true) */
  searchable?: boolean;
  /** Show compact toolbar with stats, Unified/Split toggle, and search button (default: true) */
  showToolbar?: boolean;
  /** Callback invoked when clicking the subtle `+` line action button */
  onLineAction?: (target: DiffLineTarget) => void;
  /** Render an inline slot directly underneath a diff line */
  renderInlineSlot?: (target: DiffLineTarget) => React.ReactNode;
  /** Optional line tokenizer injected by `@kb-labs/studio-ui-kit/code` */
  tokenizeLines?: CodeLineTokenizer;
  /** Custom className */
  className?: string;
  /** Custom style */
  style?: React.CSSProperties;
}

function isDarkColor(color: string | undefined): boolean {
  if (!color) {
    return false;
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const raw = hex[1]!;
    const full = raw.length === 3 ? raw.split('').map(c => c + c).join('') : raw;
    const r = Number.parseInt(full.slice(0, 2), 16);
    const g = Number.parseInt(full.slice(2, 4), 16);
    const b = Number.parseInt(full.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
  }
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/i.exec(color);
  if (rgb) {
    const r = Number(rgb[1]);
    const g = Number(rgb[2]);
    const b = Number(rgb[3]);
    return (0.299 * r + 0.587 * g + 0.114 * b) < 128;
  }
  return false;
}

function readDocumentDarkPreference(): boolean | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const el = document.documentElement;
  const attr = el.dataset.theme?.toLowerCase();
  if (attr === 'dark' || el.classList.contains('dark')) {
    return true;
  }
  if (attr === 'light' || el.classList.contains('light')) {
    return false;
  }
  return null;
}

function useResolvedIsDark(bgColor: string | undefined): boolean {
  const [docDark, setDocDark] = React.useState<boolean | null>(() => readDocumentDarkPreference());

  React.useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
      return undefined;
    }
    const sync = () => setDocDark(readDocumentDarkPreference());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  return docDark ?? isDarkColor(bgColor);
}

function renderTextWithRanges(
  text: string,
  tokens: readonly CodeToken[] | undefined,
  inlineRange: InlineRange | null | undefined,
  inlineClass: string,
  queryLower: string,
  isActiveMatch: boolean,
): React.ReactNode {
  if (!text) {
    return ' ';
  }

  // When a search query is active, highlight substring matches cleanly over plain text.
  if (queryLower) {
    const lower = text.toLowerCase();
    const parts: React.ReactNode[] = [];
    let cursor = 0;
    let first = true;
    while (cursor < text.length) {
      const idx = lower.indexOf(queryLower, cursor);
      if (idx < 0) {
        parts.push(text.slice(cursor));
        break;
      }
      if (idx > cursor) {
        parts.push(text.slice(cursor, idx));
      }
      parts.push(
        <mark
          key={`${idx}`}
          className={clsx(styles.searchMark, isActiveMatch && first && styles.searchMarkActive)}
        >
          {text.slice(idx, idx + queryLower.length)}
        </mark>,
      );
      first = false;
      cursor = idx + queryLower.length;
    }
    return parts;
  }

  // Intra-line emphasis takes visual priority on changed lines without losing readability.
  if (inlineRange && inlineRange.end > inlineRange.start) {
    return (
      <>
        {renderTokenSlice(text, tokens, 0, inlineRange.start)}
        <span className={inlineClass}>
          {renderTokenSlice(text, tokens, inlineRange.start, inlineRange.end)}
        </span>
        {renderTokenSlice(text, tokens, inlineRange.end, text.length)}
      </>
    );
  }

  if (tokens && tokens.length > 0) {
    return tokens.map((tok, i) => (
      <span
        key={i}
        style={{
          color: tok.color,
          fontStyle: tok.fontStyle && (tok.fontStyle & 1) ? 'italic' : undefined,
          fontWeight: tok.fontStyle && (tok.fontStyle & 2) ? 600 : undefined,
        }}
      >
        {tok.content}
      </span>
    ));
  }

  return text;
}

function renderTokenSlice(
  text: string,
  tokens: readonly CodeToken[] | undefined,
  start: number,
  end: number,
): React.ReactNode {
  if (end <= start) {
    return null;
  }
  if (!tokens || tokens.length === 0) {
    return text.slice(start, end);
  }
  const nodes: React.ReactNode[] = [];
  let offset = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const tokStart = offset;
    const tokEnd = offset + tok.content.length;
    offset = tokEnd;
    if (tokEnd <= start || tokStart >= end) {
      continue;
    }
    const sliceStart = Math.max(0, start - tokStart);
    const sliceEnd = Math.min(tok.content.length, end - tokStart);
    nodes.push(
      <span
        key={i}
        style={{
          color: tok.color,
          fontStyle: tok.fontStyle && (tok.fontStyle & 1) ? 'italic' : undefined,
          fontWeight: tok.fontStyle && (tok.fontStyle & 2) ? 600 : undefined,
        }}
      >
        {tok.content.slice(sliceStart, sliceEnd)}
      </span>,
    );
  }
  return nodes;
}

export function UIDiffViewer({
  diff,
  filePath,
  language,
  showLineNumbers = true,
  maxHeight = 500,
  viewMode: controlledViewMode,
  defaultViewMode = 'unified',
  onViewModeChange,
  searchable = true,
  showToolbar = true,
  onLineAction,
  renderInlineSlot,
  tokenizeLines,
  className,
  style,
}: UIDiffViewerProps) {
  const { token } = theme.useToken();
  const isDark = useResolvedIsDark(token.colorBgContainer);

  const rootRef = React.useRef<HTMLDivElement>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);

  const [internalMode, setInternalMode] = React.useState<DiffViewMode>(defaultViewMode);
  const mode = controlledViewMode ?? internalMode;
  const setMode = (next: DiffViewMode) => {
    if (controlledViewMode === undefined) {
      setInternalMode(next);
    }
    onViewModeChange?.(next);
  };

  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [activeMatchIdx, setActiveMatchIdx] = React.useState(0);

  const parsed = React.useMemo(() => parseUnifiedDiff(diff), [diff]);
  const displayPath = filePath ?? parsed.newPath ?? parsed.oldPath;
  const resolvedLang = language ?? detectLanguageFromPath(displayPath);

  // Flatten hunk line contents for optional time-sliced syntax tokenization.
  const flatMeta = React.useMemo(() => {
    const contents: string[] = [];
    const hunkLineOffset: number[] = [];
    for (const hunk of parsed.hunks) {
      hunkLineOffset.push(contents.length);
      for (const line of hunk.lines) {
        contents.push(line.type === 'meta' ? '' : line.content);
      }
    }
    return { contents, hunkLineOffset };
  }, [parsed]);

  const [tokenLines, setTokenLines] = React.useState<CodeTokenLines | null>(null);

  React.useEffect(() => {
    setTokenLines(null);
    if (!tokenizeLines || flatMeta.contents.length === 0 || parsed.isBinary) {
      return undefined;
    }
    const controller = new AbortController();
    tokenizeLines(
      flatMeta.contents,
      resolvedLang,
      isDark,
      (nextTokens) => {
        if (!controller.signal.aborted) {
          setTokenLines(nextTokens);
        }
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [tokenizeLines, flatMeta.contents, resolvedLang, isDark, parsed.isBinary]);

  // Build search match index (by flattened line index).
  const queryLower = searchOpen ? searchQuery.trim().toLowerCase() : '';
  const matchKeys = React.useMemo(() => {
    if (!queryLower) {
      return [] as number[];
    }
    const hits: number[] = [];
    flatMeta.contents.forEach((text, idx) => {
      if (text.toLowerCase().includes(queryLower)) {
        hits.push(idx);
      }
    });
    return hits;
  }, [flatMeta.contents, queryLower]);

  React.useEffect(() => {
    setActiveMatchIdx(0);
  }, [queryLower]);

  const activeFlatIndex = matchKeys.length > 0 ? (matchKeys[activeMatchIdx % matchKeys.length] ?? -1) : -1;

  React.useEffect(() => {
    if (activeFlatIndex < 0 || !rootRef.current) {
      return;
    }
    const target = rootRef.current.querySelector(`[data-diff-flat-idx="${activeFlatIndex}"]`);
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ block: 'nearest' });
    }
  }, [activeFlatIndex]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!searchable) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'f' && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(true);
      requestAnimationFrame(() => searchInputRef.current?.focus());
      return;
    }
    if (event.key === 'Escape' && searchOpen) {
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(false);
      setSearchQuery('');
      rootRef.current?.focus();
    }
  };

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && matchKeys.length > 0) {
      event.preventDefault();
      setActiveMatchIdx((prev) =>
        event.shiftKey
          ? (prev - 1 + matchKeys.length) % matchKeys.length
          : (prev + 1) % matchKeys.length,
      );
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(false);
      setSearchQuery('');
      rootRef.current?.focus();
    }
  };

  if (!diff || diff.trim() === '') {
    return (
      <div className={clsx(styles.root, className)} style={style}>
        <div className={styles.emptyState}>No changes to display</div>
      </div>
    );
  }

  if (parsed.isBinary) {
    return (
      <div className={clsx(styles.root, className)} style={style} data-binary="true">
        {showToolbar && displayPath && (
          <div className={styles.toolbar}>
            <div className={styles.toolbarMeta}>
              <span className={styles.filePath}>{displayPath}</span>
            </div>
          </div>
        )}
        <div className={styles.emptyState}>Binary file changed — text diff unavailable.</div>
      </div>
    );
  }

  const maxHeightCss = typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight;

  return (
    <div
      ref={rootRef}
      tabIndex={searchable ? -1 : undefined}
      onKeyDown={handleKeyDown}
      className={clsx(styles.root, className)}
      style={style}
      data-testid="ui-diff-viewer"
      data-view-mode={mode}
    >
      {showToolbar && (
        <div className={styles.toolbar}>
          <div className={styles.toolbarMeta}>
            {displayPath && (
              <span className={styles.filePath} title={displayPath}>
                {displayPath}
              </span>
            )}
            <span className={styles.stats}>
              <span className={styles.statAdd}>+{parsed.additions}</span>
              <span className={styles.statRemove}>-{parsed.deletions}</span>
            </span>
          </div>
          <div className={styles.toolbarActions}>
            <div className={styles.segmented} role="group" aria-label="Diff view mode">
              <button
                type="button"
                className={clsx(styles.segBtn, mode === 'unified' && styles.segBtnActive)}
                aria-pressed={mode === 'unified'}
                onClick={() => setMode('unified')}
              >
                Unified
              </button>
              <button
                type="button"
                className={clsx(styles.segBtn, mode === 'split' && styles.segBtnActive)}
                aria-pressed={mode === 'split'}
                onClick={() => setMode('split')}
              >
                Split
              </button>
            </div>
            {searchable && (
              <button
                type="button"
                className={clsx(styles.iconBtn, searchOpen && styles.iconBtnActive)}
                aria-label="Find in diff"
                aria-pressed={searchOpen}
                onClick={() => {
                  setSearchOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      requestAnimationFrame(() => searchInputRef.current?.focus());
                    } else {
                      setSearchQuery('');
                    }
                    return next;
                  });
                }}
              >
                Find
              </button>
            )}
          </div>
        </div>
      )}

      {searchOpen && (
        <div className={styles.searchBar} role="search">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Find in diff…"
            aria-label="Search query"
            className={styles.searchInput}
          />
          <span className={styles.searchCount} aria-live="polite">
            {matchKeys.length > 0 ? `${(activeMatchIdx % matchKeys.length) + 1} / ${matchKeys.length}` : '0 / 0'}
          </span>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Previous match"
            disabled={matchKeys.length === 0}
            onClick={() => setActiveMatchIdx((prev) => (prev - 1 + matchKeys.length) % matchKeys.length)}
          >
            ↑
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Next match"
            disabled={matchKeys.length === 0}
            onClick={() => setActiveMatchIdx((prev) => (prev + 1) % matchKeys.length)}
          >
            ↓
          </button>
          <button
            type="button"
            className={styles.iconBtn}
            aria-label="Close find"
            onClick={() => {
              setSearchOpen(false);
              setSearchQuery('');
            }}
          >
            ×
          </button>
        </div>
      )}

      <div className={styles.scroller} style={{ maxHeight: maxHeightCss }}>
        {mode === 'unified' ? (
          <div className={styles.table}>
            {parsed.hunks.map((hunk, hunkIdx) => {
              const inlineHighlights = computeUnifiedInlineHighlights(hunk);
              const offset = flatMeta.hunkLineOffset[hunkIdx] ?? 0;
              return (
                <React.Fragment key={hunkIdx}>
                  {hunk.header && (
                    <div
                      className={clsx(styles.hunkHeader, hunkIdx === 0 && styles.hunkHeaderFirst)}
                      data-testid="diff-hunk-header"
                    >
                      {hunk.header}
                    </div>
                  )}
                  {hunk.lines.map((line, lineIdx) => {
                    const flatIdx = offset + lineIdx;
                    const isMatch = queryLower.length > 0 && line.type !== 'meta' && line.content.toLowerCase().includes(queryLower);
                    const isActive = flatIdx === activeFlatIndex;
                    const target: DiffLineTarget = {
                      side: line.type === 'add' ? 'new' : line.type === 'remove' ? 'old' : 'context',
                      oldLineNumber: line.oldLineNumber,
                      newLineNumber: line.newLineNumber,
                      content: line.content,
                      hunkIndex: hunkIdx,
                    };
                    const slot = line.type !== 'meta' ? renderInlineSlot?.(target) : null;
                    const tokens = tokenLines?.[flatIdx];
                    const inlineRange = inlineHighlights.get(lineIdx);
                    const sign = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' ';

                    return (
                      <React.Fragment key={lineIdx}>
                        <div
                          data-diff-flat-idx={flatIdx}
                          data-line-type={line.type}
                          className={clsx(
                            styles.row,
                            line.type === 'add' && styles.rowAdd,
                            line.type === 'remove' && styles.rowRemove,
                            line.type === 'meta' && styles.rowMeta,
                            isMatch && styles.rowMatch,
                            isActive && styles.rowMatchActive,
                          )}
                        >
                          {showLineNumbers && (
                            <span className={styles.gutter} aria-hidden="true">
                              <span className={styles.lineNum} data-gutter="old">
                                {line.oldLineNumber ?? ''}
                              </span>
                              <span className={styles.lineNum} data-gutter="new">
                                {line.newLineNumber ?? ''}
                              </span>
                            </span>
                          )}
                          <span
                            className={clsx(
                              styles.sign,
                              line.type === 'add' && styles.signAdd,
                              line.type === 'remove' && styles.signRemove,
                            )}
                            aria-hidden="true"
                          >
                            {line.type === 'meta' ? '' : sign}
                          </span>
                          {onLineAction && line.type !== 'meta' && (
                            <button
                              type="button"
                              className={styles.lineActionBtn}
                              aria-label="Add inline comment"
                              onClick={() => onLineAction(target)}
                            >
                              +
                            </button>
                          )}
                          <code className={styles.codeCell}>
                            {renderTextWithRanges(
                              line.content,
                              tokens,
                              inlineRange,
                              (line.type === 'add' ? styles.inlineEmAdd : styles.inlineEmRemove) ?? '',
                              queryLower,
                              isActive,
                            )}
                          </code>
                        </div>
                        {slot && <div className={styles.inlineSlot}>{slot}</div>}
                      </React.Fragment>
                    );
                  })}
                </React.Fragment>
              );
            })}
          </div>
        ) : (
          <div className={styles.splitTable}>
            {parsed.hunks.map((hunk, hunkIdx) => {
              const splitRows = buildSplitRows(hunk, hunkIdx);
              const offset = flatMeta.hunkLineOffset[hunkIdx] ?? 0;
              // Map old/new line numbers to flattened line index for token lookup.
              const oldToFlat = new Map<number, number>();
              const newToFlat = new Map<number, number>();
              hunk.lines.forEach((line, idx) => {
                if (line.oldLineNumber !== null && (line.type === 'remove' || line.type === 'context')) {
                  oldToFlat.set(line.oldLineNumber, offset + idx);
                }
                if (line.newLineNumber !== null && (line.type === 'add' || line.type === 'context')) {
                  newToFlat.set(line.newLineNumber, offset + idx);
                }
              });

              return (
                <React.Fragment key={hunkIdx}>
                  {hunk.header && (
                    <div
                      className={clsx(styles.hunkHeader, hunkIdx === 0 && styles.hunkHeaderFirst)}
                      data-testid="diff-hunk-header"
                    >
                      {hunk.header}
                    </div>
                  )}
                  {splitRows.map((srow, rowIdx) => {
                    const leftFlat = srow.left.oldLineNumber !== null ? oldToFlat.get(srow.left.oldLineNumber) : undefined;
                    const rightFlat = srow.right.newLineNumber !== null ? newToFlat.get(srow.right.newLineNumber) : undefined;
                    const leftTarget: DiffLineTarget = {
                      side: srow.left.type === 'remove' ? 'old' : 'context',
                      oldLineNumber: srow.left.oldLineNumber,
                      newLineNumber: srow.left.newLineNumber,
                      content: srow.left.content,
                      hunkIndex: hunkIdx,
                    };
                    const rightTarget: DiffLineTarget = {
                      side: srow.right.type === 'add' ? 'new' : 'context',
                      oldLineNumber: srow.right.oldLineNumber,
                      newLineNumber: srow.right.newLineNumber,
                      content: srow.right.content,
                      hunkIndex: hunkIdx,
                    };
                    const slot =
                      (srow.right.type !== 'empty' ? renderInlineSlot?.(rightTarget) : null) ??
                      (srow.left.type !== 'empty' ? renderInlineSlot?.(leftTarget) : null);

                    const leftActive = leftFlat !== undefined && leftFlat === activeFlatIndex;
                    const rightActive = rightFlat !== undefined && rightFlat === activeFlatIndex;

                    return (
                      <React.Fragment key={rowIdx}>
                        <div className={styles.splitRow} data-testid="diff-split-row">
                          <div
                            data-diff-flat-idx={leftFlat}
                            className={clsx(
                              styles.splitCell,
                              srow.left.type === 'remove' && styles.rowRemove,
                              srow.left.type === 'empty' && styles.splitCellEmpty,
                              leftActive && styles.rowMatchActive,
                            )}
                          >
                            {showLineNumbers && (
                              <span className={styles.gutter} aria-hidden="true">
                                <span className={styles.lineNum} data-gutter="old">
                                  {srow.left.lineNumber ?? ''}
                                </span>
                              </span>
                            )}
                            {onLineAction && srow.left.type !== 'empty' && (
                              <button
                                type="button"
                                className={styles.lineActionBtn}
                                aria-label="Add inline comment"
                                onClick={() => onLineAction(leftTarget)}
                              >
                                +
                              </button>
                            )}
                            <code className={styles.splitCode}>
                              {srow.left.type === 'empty'
                                ? ' '
                                : renderTextWithRanges(
                                    srow.left.content,
                                    leftFlat !== undefined ? tokenLines?.[leftFlat] : undefined,
                                    srow.left.highlight,
                                    styles.inlineEmRemove ?? '',
                                    queryLower,
                                    leftActive,
                                  )}
                            </code>
                          </div>
                          <div
                            data-diff-flat-idx={rightFlat}
                            className={clsx(
                              styles.splitCell,
                              srow.right.type === 'add' && styles.rowAdd,
                              srow.right.type === 'empty' && styles.splitCellEmpty,
                              rightActive && styles.rowMatchActive,
                            )}
                          >
                            {showLineNumbers && (
                              <span className={styles.gutter} aria-hidden="true">
                                <span className={styles.lineNum} data-gutter="new">
                                  {srow.right.lineNumber ?? ''}
                                </span>
                              </span>
                            )}
                            {onLineAction && srow.right.type !== 'empty' && (
                              <button
                                type="button"
                                className={styles.lineActionBtn}
                                aria-label="Add inline comment"
                                onClick={() => onLineAction(rightTarget)}
                              >
                                +
                              </button>
                            )}
                            <code className={styles.splitCode}>
                              {srow.right.type === 'empty'
                                ? ' '
                                : renderTextWithRanges(
                                    srow.right.content,
                                    rightFlat !== undefined ? tokenLines?.[rightFlat] : undefined,
                                    srow.right.highlight,
                                    styles.inlineEmAdd ?? '',
                                    queryLower,
                                    rightActive,
                                  )}
                            </code>
                          </div>
                        </div>
                        {slot && <div className={styles.inlineSlot}>{slot}</div>}
                      </React.Fragment>
                    );
                  })}
                </React.Fragment>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
