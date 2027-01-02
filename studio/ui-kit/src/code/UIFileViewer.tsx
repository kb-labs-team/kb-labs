/**
 * UIFileViewer — syntax-highlighted source viewer, sanitized Markdown preview,
 * image preview, highlight line band, scoped `Mod+F` search, wrap/copy controls,
 * and inline slot hooks.
 *
 * Uses `@shikijs/engine-javascript` via `tokenizeLinesTimeSliced`
 * (zero WASM, zero Web Worker).
 */

import * as React from 'react';
import { theme } from 'antd';
import clsx from 'clsx';
import { UIMarkdownViewer } from '../content/UIMarkdownViewer';
import {
  detectLanguageFromPath,
  isImagePath,
  isMarkdownPath,
} from '../content/diff-parser';
import type { CodeTokenLines } from '../content/UIDiffViewer';
import {
  MAX_HIGHLIGHT_BYTES,
  MAX_HIGHLIGHT_LINES,
  tokenizeLinesTimeSliced,
} from './shiki-highlighter';
import styles from './UIFileViewer.module.css';

export interface UIFileViewerProps {
  /** Raw file text content */
  content: string;
  /** Optional file path for header display and auto-detection */
  path?: string;
  /** Explicit syntax language override */
  language?: string;
  /** Render mode (default: 'auto') */
  mode?: 'auto' | 'code' | 'markdown' | 'image';
  /** Image src URL (data/blob/same-origin) used when in image mode */
  imageSrc?: string;
  /** 1-based inclusive line range to highlight and scroll into view */
  highlightLines?: { start: number; end?: number };
  /** Show truncation notice banner */
  truncated?: boolean;
  /** Custom truncation notice text */
  truncatedMessage?: string;
  /** Max height of scrollable viewport */
  maxHeight?: number | string;
  /** Enable scoped Mod+F in-viewer search (default: true) */
  searchable?: boolean;
  /** Initial word wrap state (default: false) */
  defaultWrap?: boolean;
  /** Show top metadata & action bar (default: true) */
  showHeader?: boolean;
  /** Extra action slot rendered inside the header */
  headerExtra?: React.ReactNode;
  /** Callback when a 1-based line number is clicked */
  onLineClick?: (lineNumber: number, lineContent: string) => void;
  /** Render an inline slot directly underneath a 1-based line */
  renderInlineSlot?: (lineNumber: number) => React.ReactNode;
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
    return (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) < 128;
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

export function UIFileViewer({
  content,
  path,
  language,
  mode = 'auto',
  imageSrc,
  highlightLines,
  truncated = false,
  truncatedMessage,
  maxHeight = 600,
  searchable = true,
  defaultWrap = false,
  showHeader = true,
  headerExtra,
  onLineClick,
  renderInlineSlot,
  className,
  style,
}: UIFileViewerProps) {
  const { token } = theme.useToken();
  const isDark = useResolvedIsDark(token.colorBgContainer);

  const rootRef = React.useRef<HTMLDivElement>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);

  const detectedLang = language ?? detectLanguageFromPath(path);
  const supportsMarkdownPreview = mode === 'markdown' || (mode === 'auto' && isMarkdownPath(path));
  const isImage = mode === 'image' || (mode === 'auto' && Boolean(imageSrc) && isImagePath(path));

  const [viewKind, setViewKind] = React.useState<'preview' | 'source'>(() =>
    supportsMarkdownPreview && !highlightLines ? 'preview' : 'source',
  );

  // Follow highlightLines jumps on Markdown files so the target line is visible.
  React.useEffect(() => {
    if (highlightLines && supportsMarkdownPreview) {
      setViewKind('source');
    }
  }, [highlightLines, supportsMarkdownPreview]);

  const [wrap, setWrap] = React.useState(defaultWrap);
  const [copied, setCopied] = React.useState(false);
  const [searchOpen, setSearchOpen] = React.useState(false);
  const [searchQuery, setSearchQuery] = React.useState('');
  const [activeMatchIdx, setActiveMatchIdx] = React.useState(0);

  const lines = React.useMemo(() => {
    if (!content) {
      return [] as string[];
    }
    return content.replace(/\r\n/g, '\n').split('\n');
  }, [content]);

  const isOversized = React.useMemo(
    () => lines.length > MAX_HIGHLIGHT_LINES || content.length > MAX_HIGHLIGHT_BYTES,
    [lines.length, content.length],
  );

  const [tokenLines, setTokenLines] = React.useState<CodeTokenLines | null>(null);

  React.useEffect(() => {
    setTokenLines(null);
    if (isImage || viewKind === 'preview' || lines.length === 0 || isOversized) {
      return undefined;
    }
    const controller = new AbortController();
    tokenizeLinesTimeSliced(
      lines,
      detectedLang,
      isDark,
      (nextTokens) => {
        if (!controller.signal.aborted) {
          setTokenLines(nextTokens);
        }
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [isImage, viewKind, lines, detectedLang, isDark, isOversized]);

  // Scroll highlighted range start line into view.
  React.useEffect(() => {
    if (!highlightLines || viewKind !== 'source' || !rootRef.current) {
      return;
    }
    const el = rootRef.current.querySelector(`[data-line-number="${highlightLines.start}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'center' });
    }
  }, [highlightLines, viewKind]);

  // Scoped search matches.
  const queryLower = searchOpen ? searchQuery.trim().toLowerCase() : '';
  const matchLines = React.useMemo(() => {
    if (!queryLower || viewKind !== 'source') {
      return [] as number[];
    }
    const hits: number[] = [];
    lines.forEach((line, idx) => {
      if (line.toLowerCase().includes(queryLower)) {
        hits.push(idx + 1);
      }
    });
    return hits;
  }, [lines, queryLower, viewKind]);

  React.useEffect(() => {
    setActiveMatchIdx(0);
  }, [queryLower]);

  const activeMatchLine = matchLines.length > 0 ? (matchLines[activeMatchIdx % matchLines.length] ?? -1) : -1;

  React.useEffect(() => {
    if (activeMatchLine < 0 || !rootRef.current) {
      return;
    }
    const el = rootRef.current.querySelector(`[data-line-number="${activeMatchLine}"]`);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeMatchLine]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be blocked in headless or restricted contexts.
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!searchable || isImage) {
      return;
    }
    const mod = event.metaKey || event.ctrlKey;
    if (mod && event.key.toLowerCase() === 'f' && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      if (viewKind === 'preview') {
        setViewKind('source');
      }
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
    if (event.key === 'Enter' && matchLines.length > 0) {
      event.preventDefault();
      setActiveMatchIdx((prev) =>
        event.shiftKey
          ? (prev - 1 + matchLines.length) % matchLines.length
          : (prev + 1) % matchLines.length,
      );
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(false);
      setSearchQuery('');
      rootRef.current?.focus();
    }
  };

  const maxHeightCss = typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight;
  const hlStart = highlightLines?.start;
  const hlEnd = highlightLines?.end ?? highlightLines?.start;

  return (
    <div
      ref={rootRef}
      tabIndex={searchable ? -1 : undefined}
      onKeyDown={handleKeyDown}
      className={clsx(styles.root, className)}
      style={style}
      data-testid="ui-file-viewer"
      data-theme={isDark ? 'dark' : 'light'}
      data-language={detectedLang ?? 'plaintext'}
    >
      {showHeader && (
        <div className={styles.header}>
          <div className={styles.headerMeta}>
            {path && (
              <span className={styles.path} title={path}>
                {path}
              </span>
            )}
            {detectedLang && <span className={styles.badge}>{detectedLang}</span>}
            {!isImage && (
              <span className={styles.badge}>
                {lines.length} {lines.length === 1 ? 'line' : 'lines'}
              </span>
            )}
          </div>
          <div className={styles.headerActions}>
            {supportsMarkdownPreview && (
              <div className={styles.segmented} role="group" aria-label="Markdown view mode">
                <button
                  type="button"
                  className={clsx(styles.segBtn, viewKind === 'preview' && styles.segBtnActive)}
                  aria-pressed={viewKind === 'preview'}
                  onClick={() => setViewKind('preview')}
                >
                  Preview
                </button>
                <button
                  type="button"
                  className={clsx(styles.segBtn, viewKind === 'source' && styles.segBtnActive)}
                  aria-pressed={viewKind === 'source'}
                  onClick={() => setViewKind('source')}
                >
                  Source
                </button>
              </div>
            )}
            {!isImage && viewKind === 'source' && (
              <button
                type="button"
                className={clsx(styles.actionBtn, wrap && styles.actionBtnActive)}
                aria-pressed={wrap}
                onClick={() => setWrap((prev) => !prev)}
              >
                Wrap
              </button>
            )}
            {!isImage && searchable && (
              <button
                type="button"
                className={clsx(styles.actionBtn, searchOpen && styles.actionBtnActive)}
                aria-label="Find in file"
                aria-pressed={searchOpen}
                onClick={() => {
                  setSearchOpen((prev) => {
                    const next = !prev;
                    if (next) {
                      if (viewKind === 'preview') {
                        setViewKind('source');
                      }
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
            {!isImage && (
              <button
                type="button"
                className={styles.actionBtn}
                onClick={() => void handleCopy()}
              >
                {copied ? 'Copied' : 'Copy'}
              </button>
            )}
            {headerExtra}
          </div>
        </div>
      )}

      {truncated && (
        <div className={styles.banner} role="status" data-testid="file-viewer-truncated">
          {truncatedMessage ?? 'File output is truncated for display.'}
        </div>
      )}

      {searchOpen && !isImage && (
        <div className={styles.searchBar} role="search">
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="Find in file…"
            aria-label="Search query"
            className={styles.searchInput}
          />
          <span className={styles.searchCount} aria-live="polite">
            {matchLines.length > 0 ? `${(activeMatchIdx % matchLines.length) + 1} / ${matchLines.length}` : '0 / 0'}
          </span>
          <button
            type="button"
            className={styles.actionBtn}
            aria-label="Previous match"
            disabled={matchLines.length === 0}
            onClick={() => setActiveMatchIdx((prev) => (prev - 1 + matchLines.length) % matchLines.length)}
          >
            ↑
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            aria-label="Next match"
            disabled={matchLines.length === 0}
            onClick={() => setActiveMatchIdx((prev) => (prev + 1) % matchLines.length)}
          >
            ↓
          </button>
          <button
            type="button"
            className={styles.actionBtn}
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
        {isImage && imageSrc ? (
          <div className={styles.imageWrap}>
            <img src={imageSrc} alt={path ?? 'Image preview'} className={styles.imagePreview} />
          </div>
        ) : supportsMarkdownPreview && viewKind === 'preview' ? (
          <div className={styles.markdownPad}>
            <UIMarkdownViewer content={content} />
          </div>
        ) : (
          <div className={clsx(styles.codeBody, wrap && styles.codeBodyWrap)}>
            {lines.map((lineText, idx) => {
              const lineNum = idx + 1;
              const isHighlighted = hlStart !== undefined && hlEnd !== undefined && lineNum >= hlStart && lineNum <= hlEnd;
              const isActiveMatch = lineNum === activeMatchLine;
              const tokens = tokenLines?.[idx];
              const slot = renderInlineSlot?.(lineNum);

              return (
                <React.Fragment key={lineNum}>
                  <div
                    data-line-number={lineNum}
                    data-highlighted={isHighlighted ? 'true' : undefined}
                    className={clsx(
                      styles.line,
                      isHighlighted && styles.lineHighlighted,
                      isActiveMatch && styles.lineMatchActive,
                    )}
                  >
                    {onLineClick ? (
                      <button
                        type="button"
                        className={styles.lineNumBtn}
                        onClick={() => onLineClick(lineNum, lineText)}
                        aria-label={`Line ${lineNum}`}
                      >
                        {lineNum}
                      </button>
                    ) : (
                      <span className={clsx(styles.lineNumBtn, styles.lineNumStatic)} aria-hidden="true">
                        {lineNum}
                      </span>
                    )}
                    <code className={clsx(styles.lineCode, wrap && styles.lineCodeWrap)}>
                      {queryLower
                        ? renderSearchHighlight(lineText, queryLower, isActiveMatch)
                        : tokens && tokens.length > 0
                          ? tokens.map((tok, tokIdx) => (
                              <span
                                key={tokIdx}
                                style={{
                                  color: tok.color,
                                  fontStyle: tok.fontStyle && (tok.fontStyle & 1) ? 'italic' : undefined,
                                  fontWeight: tok.fontStyle && (tok.fontStyle & 2) ? 600 : undefined,
                                }}
                              >
                                {tok.content}
                              </span>
                            ))
                          : lineText || ' '}
                    </code>
                  </div>
                  {slot && <div className={styles.inlineSlot}>{slot}</div>}
                </React.Fragment>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function renderSearchHighlight(
  text: string,
  queryLower: string,
  isActiveMatch: boolean,
): React.ReactNode {
  if (!text) {
    return ' ';
  }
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
