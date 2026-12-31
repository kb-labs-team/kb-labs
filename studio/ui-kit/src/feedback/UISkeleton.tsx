/**
 * UISkeleton component - Loading skeleton
 *
 * Wraps Ant Design Skeleton with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"loading":true,"avatar":true,"avatarShape":"circle","title":true,"active":true,"lines":3}
 */

import * as React from 'react';
import { Skeleton as AntSkeleton } from 'antd';
import clsx from 'clsx';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UISkeleton.module.css';

export interface UISkeletonProps {
  /** Show loading state */
  loading?: boolean;
  /** Content to show when not loading */
  children?: React.ReactNode;
  /** Show avatar */
  avatar?: boolean;
  /** Avatar shape */
  avatarShape?: 'circle' | 'square';
  /** Number of paragraph lines */
  lines?: number;
  /** Show title */
  title?: boolean;
  /** Active animation */
  active?: boolean;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

/**
 * UISkeleton - Loading skeleton
 *
 * @example
 * ```tsx
 * <UISkeleton loading={isLoading}>
 *   <div>Content</div>
 * </UISkeleton>
 *
 * <UISkeleton avatar lines={3} active />
 *
 * <UISkeleton
 *   loading={isLoading}
 *   avatar
 *   avatarShape="circle"
 *   title
 *   lines={2}
 * >
 *   <ProfileCard />
 * </UISkeleton>
 * ```
 */
export function UISkeleton({
  loading = true,
  children,
  avatar,
  avatarShape = 'circle',
  lines = 3,
  title = true,
  active = true,
  className,
  style,
}: UISkeletonProps) {
  return (
    <AntSkeleton
      loading={loading}
      avatar={avatar ? { shape: avatarShape } : false}
      paragraph={{ rows: lines }}
      title={title}
      active={active}
      className={clsx(styles.skeleton, className)}
      style={style}
    >
      {children}
    </AntSkeleton>
  );
}

/**
 * UISkeletonButton - Button skeleton
 */
export function UISkeletonButton(props: React.ComponentProps<typeof AntSkeleton.Button>) {
  return <AntSkeleton.Button {...props} />;
}

/**
 * UISkeletonInput - Input skeleton
 */
export function UISkeletonInput(props: React.ComponentProps<typeof AntSkeleton.Input>) {
  return <AntSkeleton.Input {...props} />;
}

/**
 * UISkeletonImage - Image skeleton
 */
export function UISkeletonImage(props: React.ComponentProps<typeof AntSkeleton.Image>) {
  return <AntSkeleton.Image {...props} />;
}

/**
 * UISkeletonNode - Custom node skeleton
 */
export function UISkeletonNode(props: React.ComponentProps<typeof AntSkeleton.Node>) {
  return <AntSkeleton.Node {...props} />;
}

export interface UISkeletonTextProps {
  /**
   * Width of the text line(s). Can be a number (px), string ('100%', '8ch'), or
   * an array to render multiple lines with different widths.
   * @default '100%'
   */
  width?: number | string | Array<number | string>;
  /**
   * Height / font-size of the shimmer block — matches the surrounding text size.
   * @default '1em'
   */
  height?: number | string;
  /** Gap between lines when width is an array */
  gap?: number | string;
  /** Additional CSS class */
  className?: string;
  /** Additional styles applied to the wrapper */
  style?: React.CSSProperties;
}

/**
 * UISkeletonText - Inline text shimmer placeholder
 *
 * Renders a shimmer block that matches the height of surrounding text.
 * Uses Ant Design's native skeleton animation so it respects the theme.
 *
 * @example
 * // Single line, full width
 * <UISkeletonText />
 *
 * // Single line, fixed width
 * <UISkeletonText width={120} height="1em" />
 *
 * // Multiple lines with varying widths (like a paragraph)
 * <UISkeletonText width={['100%', '85%', '60%']} height="14px" gap={8} />
 *
 * // Match a specific font size
 * <UISkeletonText width="8ch" height="20px" />
 */
export function UISkeletonText({
  width = '100%',
  height = '1em',
  gap = 6,
  className,
  style,
}: UISkeletonTextProps) {
  const isArray = Array.isArray(width);
  const widths = isArray ? width : [width];
  const outerWidth = isArray ? '100%' : (typeof width === 'number' ? `${width}px` : width);

  return (
    <span
      className={className}
      style={{ display: 'inline-flex', flexDirection: 'column', gap, width: outerWidth, ...style }}
    >
      {widths.map((w, i) => (
        <span
          key={i}
          className={clsx(styles.skeletonText)}
          style={{
            display: 'block',
            width: isArray ? (typeof w === 'number' ? `${w}px` : w) : '100%',
            height: typeof height === 'number' ? `${height}px` : height,
            borderRadius: 3,
            flexShrink: 0,
          }}
        />
      ))}
    </span>
  );
}

export interface UISkeletonTableProps {
  /** Grid column widths. Numbers are relative fractions, strings are CSS widths. */
  columns?: Array<number | string>;
  /** Number of placeholder rows. */
  rows?: number;
  /** Render the muted table header. */
  showHeader?: boolean;
  /** Wrap the table silhouette in a hairline bordered surface. */
  bordered?: boolean;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

export interface UISkeletonChartProps {
  /** Placeholder height. */
  height?: number | string;
  /** Number of muted series markers above the plot. */
  series?: number;
  /** Number of silhouettes in the plot. */
  bars?: number;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

const DEFAULT_TABLE_COLUMNS: Array<number | string> = ['100px', '2fr', '100px', '120px', '110px'];

function renderTableSilhouette(
  columns: Array<number | string>,
  rows: number,
  showHeader: boolean,
  bordered: boolean,
  className?: string,
  style?: React.CSSProperties,
) {
  const gridTemplateColumns = columns
    .map((column) => typeof column === 'number' ? `${column}fr` : column)
    .join(' ');
  const gridStyle = { '--table-columns': gridTemplateColumns, ...style } as React.CSSProperties;
  return (
    <div
      className={clsx(styles.tableSkeleton, bordered && styles.surfaceBordered, className)}
      style={gridStyle}
      aria-hidden="true"
    >
      {showHeader && (
        <div className={styles.tableHeader}>
          {columns.map((_, columnIndex) => (
            <span
              key={`header-${columnIndex}`}
              className={styles.bar}
              style={{ '--bar-width': `${48 + (columnIndex % 3) * 10}%` } as React.CSSProperties}
            />
          ))}
        </div>
      )}
      {Array.from({ length: Math.max(0, rows) }, (_, rowIndex) => (
        <div className={styles.tableRow} key={`row-${rowIndex}`}>
          {columns.map((_, columnIndex) => {
            const width = columnIndex === 0
              ? 62 + (rowIndex % 3) * 8
              : 48 + ((rowIndex + columnIndex) % 4) * 12;
            return (
              <span
                key={`cell-${columnIndex}`}
                className={styles.bar}
                style={{ '--bar-width': `${width}%` } as React.CSSProperties}
              />
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** A low contrast table silhouette that preserves the space used by incoming rows. */
export function UISkeletonTable({
  columns = DEFAULT_TABLE_COLUMNS,
  rows = 5,
  showHeader = true,
  bordered = true,
  label,
  className,
  style,
}: UISkeletonTableProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingTable;
  const gridTemplateColumns = columns
    .map((column) => typeof column === 'number' ? `${column}fr` : column)
    .join(' ');
  const gridStyle = { '--table-columns': gridTemplateColumns, ...style } as React.CSSProperties;

  return (
    <div
      className={clsx(styles.tableSkeleton, bordered && styles.surfaceBordered, className)}
      style={gridStyle}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {showHeader && (
        <div className={styles.tableHeader} aria-hidden="true">
          {columns.map((_, columnIndex) => (
            <span
              key={`header-${columnIndex}`}
              className={styles.bar}
              style={{ '--bar-width': `${48 + (columnIndex % 3) * 10}%` } as React.CSSProperties}
            />
          ))}
        </div>
      )}
      {Array.from({ length: Math.max(0, rows) }, (_, rowIndex) => (
        <div className={styles.tableRow} key={`row-${rowIndex}`} aria-hidden="true">
          {columns.map((_, columnIndex) => {
            const width = columnIndex === 0
              ? 62 + (rowIndex % 3) * 8
              : 48 + ((rowIndex + columnIndex) % 4) * 12;
            return (
              <span
                key={`cell-${columnIndex}`}
                className={styles.bar}
                style={{ '--bar-width': `${width}%` } as React.CSSProperties}
              />
            );
          })}
        </div>
      ))}
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

function renderChartSilhouette(height: number | string, series: number, bars: number) {
  const chartStyle = { '--chart-height': typeof height === 'number' ? `${height}px` : height } as React.CSSProperties;
  return (
    <div className={styles.chartSkeleton} style={chartStyle} aria-hidden="true">
      <div className={styles.chartLegend}>
        {Array.from({ length: Math.max(1, series) }, (_, index) => (
          <span className={styles.legendItem} key={`series-${index}`}>
            <span className={styles.legendMark} />
            <span className={styles.legendLabel} />
          </span>
        ))}
      </div>
      <div className={styles.chartPlot}>
        {[0, 1, 2, 3].map((line) => <span className={styles.chartGridLine} key={`grid-${line}`} />)}
        <div className={styles.chartBars}>
          {Array.from({ length: Math.max(3, bars) }, (_, index) => (
            <span
              className={styles.chartBar}
              key={`bar-${index}`}
              style={{ '--bar-height': `${24 + ((index * 37) % 64)}%` } as React.CSSProperties}
            />
          ))}
        </div>
      </div>
      <div className={styles.chartAxis}>
        {[0, 1, 2, 3, 4, 5].map((labelIndex) => <span className={styles.axisLabel} key={`axis-${labelIndex}`} />)}
      </div>
    </div>
  );
}

/** Chart-shaped placeholder for data visualizations. */
export function UISkeletonChart({
  height = 240,
  series = 2,
  bars = 12,
  label,
  className,
  style,
}: UISkeletonChartProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingChart;
  const chartStyle = { '--chart-height': typeof height === 'number' ? `${height}px` : height, ...style } as React.CSSProperties;

  return (
    <div
      className={clsx(styles.chartSkeleton, className)}
      style={chartStyle}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      <div className={styles.chartLegend} aria-hidden="true">
        {Array.from({ length: Math.max(1, series) }, (_, index) => (
          <span className={styles.legendItem} key={`series-${index}`}>
            <span className={styles.legendMark} />
            <span className={styles.legendLabel} />
          </span>
        ))}
      </div>
      <div className={styles.chartPlot} aria-hidden="true">
        {[0, 1, 2, 3].map((line) => <span className={styles.chartGridLine} key={`grid-${line}`} />)}
        <div className={styles.chartBars}>
          {Array.from({ length: Math.max(3, bars) }, (_, index) => (
            <span
              className={styles.chartBar}
              key={`bar-${index}`}
              style={{ '--bar-height': `${24 + ((index * 37) % 64)}%` } as React.CSSProperties}
            />
          ))}
        </div>
      </div>
      <div className={styles.chartAxis} aria-hidden="true">
        {[0, 1, 2, 3, 4, 5].map((labelIndex) => <span className={styles.axisLabel} key={`axis-${labelIndex}`} />)}
      </div>
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

export interface UISkeletonListProps {
  /** Number of placeholder rows per section. */
  rows?: number;
  /** Number of grouped sections (renders an eyebrow label above each bordered group). */
  sections?: number;
  /** Leading icon/avatar placeholder shape. */
  avatar?: boolean | 'circle' | 'square';
  /** Include a muted secondary description line in each row. */
  secondaryLine?: boolean;
  /** Right-aligned trailing silhouette. */
  trailing?: 'action' | 'badge' | 'meta' | 'controls' | 'none';
  /** Wrap each list/section in a hairline bordered panel. */
  bordered?: boolean;
  /** Tighter vertical row padding. */
  compact?: boolean;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

const LIST_PRIMARY_WIDTHS = [34, 46, 28, 42, 38, 50];
const LIST_SECONDARY_WIDTHS = [58, 72, 48, 64, 52, 68];

/** List/row-shaped skeleton matching settings lists, apps lists, and grouped capability rows. */
export function UISkeletonList({
  rows = 5,
  sections = 1,
  avatar = false,
  secondaryLine = true,
  trailing = 'meta',
  bordered = true,
  compact = false,
  label,
  className,
  style,
}: UISkeletonListProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingList;
  const sectionCount = Math.max(1, sections);
  const rowCount = Math.max(1, rows);
  const avatarShape = avatar === true ? 'circle' : avatar === false ? null : avatar;

  return (
    <div
      className={clsx(styles.listSkeleton, className)}
      style={style}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {Array.from({ length: sectionCount }, (_, sectionIndex) => (
        <div
          key={`section-${sectionIndex}`}
          className={styles.listSection}
          data-skeleton-section=""
          aria-hidden="true"
        >
          {sectionCount > 1 && (
            <span
              className={clsx(styles.bar, styles.sectionEyebrow)}
              style={{ '--bar-width': `${18 + (sectionIndex % 3) * 6}%` } as React.CSSProperties}
            />
          )}
          <div className={clsx(styles.listGroup, bordered && styles.surfaceBordered)}>
            {Array.from({ length: rowCount }, (_, rowIndex) => {
              const seed = sectionIndex * rowCount + rowIndex;
              const primaryWidth = LIST_PRIMARY_WIDTHS[seed % LIST_PRIMARY_WIDTHS.length];
              const secondaryWidth = LIST_SECONDARY_WIDTHS[seed % LIST_SECONDARY_WIDTHS.length];
              return (
                <div
                  key={`row-${rowIndex}`}
                  className={clsx(styles.listRow, compact && styles.listRowCompact)}
                  data-skeleton-row=""
                >
                  {avatarShape && (
                    <span
                      className={clsx(
                        styles.avatarMark,
                        avatarShape === 'circle' ? styles.avatarCircle : styles.avatarSquare,
                      )}
                    />
                  )}
                  <div className={styles.listBody}>
                    <span
                      className={clsx(styles.bar, styles.barPrimary)}
                      style={{ '--bar-width': `${primaryWidth}%` } as React.CSSProperties}
                    />
                    {secondaryLine && (
                      <span
                        className={clsx(styles.bar, styles.barSecondary)}
                        style={{ '--bar-width': `${secondaryWidth}%` } as React.CSSProperties}
                      />
                    )}
                  </div>
                  {trailing === 'action' && <span className={styles.trailingAction} />}
                  {trailing === 'badge' && <span className={styles.trailingBadge} />}
                  {trailing === 'controls' && (
                    <span className={styles.trailingControls}>
                      <span className={styles.trailingSwitch} />
                      <span className={styles.trailingMenuDot} />
                    </span>
                  )}
                  {trailing === 'meta' && (
                    <span
                      className={clsx(styles.bar, styles.trailingMeta)}
                      style={{ '--bar-width': `${64 + (seed % 3) * 16}px` } as React.CSSProperties}
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

export interface UISkeletonKeyValueProps {
  /** Number of key/value rows. */
  rows?: number;
  /** Number of grid columns. */
  columns?: 1 | 2;
  /** Wrap rows in a hairline bordered panel. */
  bordered?: boolean;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

const KV_KEY_WIDTHS = [30, 36, 26, 34, 28, 32];
const KV_VAL_WIDTHS = [54, 68, 44, 62, 74, 48];

function renderKeyValueSilhouette(rows: number, columns: 1 | 2, bordered: boolean) {
  return (
    <div
      className={clsx(
        styles.kvSkeleton,
        columns === 2 && styles.kvTwoCol,
        bordered && styles.surfaceBordered,
      )}
      aria-hidden="true"
    >
      {Array.from({ length: Math.max(1, rows) }, (_, index) => (
        <div key={`kv-${index}`} className={styles.kvRow} data-skeleton-row="">
          <span
            className={clsx(styles.bar, styles.barSecondary)}
            style={{ '--bar-width': `${KV_KEY_WIDTHS[index % KV_KEY_WIDTHS.length]}%` } as React.CSSProperties}
          />
          <span
            className={clsx(styles.bar, styles.barPrimary)}
            style={{ '--bar-width': `${KV_VAL_WIDTHS[index % KV_VAL_WIDTHS.length]}%` } as React.CSSProperties}
          />
        </div>
      ))}
    </div>
  );
}

/** Key/value detail-list skeleton matching configuration and overview panels. */
export function UISkeletonKeyValue({
  rows = 6,
  columns = 1,
  bordered = true,
  label,
  className,
  style,
}: UISkeletonKeyValueProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingDetails;
  return (
    <div
      className={className}
      style={style}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {renderKeyValueSilhouette(rows, columns, bordered)}
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

export interface UISkeletonMetricBandProps {
  /** Number of KPI tiles. */
  count?: number;
  /** Wrap tiles in hairline borders. */
  bordered?: boolean;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

function renderMetricBandSilhouette(count: number, bordered: boolean) {
  return (
    <div className={styles.metricBand} aria-hidden="true">
      {Array.from({ length: Math.max(1, count) }, (_, index) => (
        <div
          key={`metric-${index}`}
          className={clsx(styles.metricTile, bordered && styles.surfaceBordered)}
          data-skeleton-metric=""
        >
          <span
            className={clsx(styles.bar, styles.metricEyebrow)}
            style={{ '--bar-width': `${42 + (index % 3) * 12}%` } as React.CSSProperties}
          />
          <span
            className={clsx(styles.bar, styles.metricValue)}
            style={{ '--bar-width': `${38 + (index % 2) * 18}%` } as React.CSSProperties}
          />
          <span
            className={clsx(styles.bar, styles.metricCaption)}
            style={{ '--bar-width': `${56 + (index % 3) * 10}%` } as React.CSSProperties}
          />
        </div>
      ))}
    </div>
  );
}

/** Responsive KPI metric-band skeleton. */
export function UISkeletonMetricBand({
  count = 4,
  bordered = true,
  label,
  className,
  style,
}: UISkeletonMetricBandProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingMetrics;
  return (
    <div
      className={className}
      style={style}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {renderMetricBandSilhouette(count, bordered)}
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

export interface UISkeletonCardsProps {
  /** Number of placeholder cards. */
  count?: number;
  /** Maximum grid columns on wide containers. */
  columns?: 1 | 2 | 3;
  /** Include leading square mark + title header per card. */
  avatar?: boolean;
  /** Number of description lines inside each card. */
  lines?: number;
  /** Include hairline footer with tag + action pill. */
  footer?: boolean;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

const CARD_LINE_WIDTHS = [94, 78, 62, 86];

/** Responsive card-grid skeleton matching Marketplace Discover and preview grids. */
export function UISkeletonCards({
  count = 6,
  columns = 3,
  avatar = true,
  lines = 2,
  footer = true,
  label,
  className,
  style,
}: UISkeletonCardsProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingCards;
  const gridClass = columns === 1 ? styles.cardsGrid1 : columns === 2 ? styles.cardsGrid2 : styles.cardsGrid3;
  return (
    <div
      className={clsx(styles.cardsGrid, gridClass, className)}
      style={style}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {Array.from({ length: Math.max(1, count) }, (_, cardIndex) => (
        <div key={`card-${cardIndex}`} className={clsx(styles.cardTile, styles.surfaceBordered)} data-skeleton-card="" aria-hidden="true">
          <div className={styles.cardHeader}>
            {avatar && <span className={clsx(styles.avatarMark, styles.avatarSquare)} />}
            <div className={styles.cardTitleGroup}>
              <span
                className={clsx(styles.bar, styles.barPrimary)}
                style={{ '--bar-width': `${46 + (cardIndex % 3) * 12}%` } as React.CSSProperties}
              />
              <span
                className={clsx(styles.bar, styles.barSecondary)}
                style={{ '--bar-width': `${32 + (cardIndex % 2) * 14}%` } as React.CSSProperties}
              />
            </div>
          </div>
          {lines > 0 && (
            <div className={styles.cardLines}>
              {Array.from({ length: lines }, (_, lineIndex) => (
                <span
                  key={`line-${lineIndex}`}
                  className={clsx(styles.bar, styles.barSecondary)}
                  style={{ '--bar-width': `${CARD_LINE_WIDTHS[(cardIndex + lineIndex) % CARD_LINE_WIDTHS.length]}%` } as React.CSSProperties}
                />
              ))}
            </div>
          )}
          {footer && (
            <div className={styles.cardFooter}>
              <span className={clsx(styles.bar, styles.cardFooterStatus)} />
              <span className={styles.cardFooterAction} />
            </div>
          )}
        </div>
      ))}
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

export interface UISkeletonDetailProps {
  /** Layout shape matching the target detail surface. */
  variant?: 'page' | 'drawer' | 'document' | 'code';
  /** Render the hero header for the `page` variant. */
  hasHeader?: boolean;
  /** Number of content blocks for `document` variant. */
  sections?: number;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

const CODE_LINE_SPECS: Array<{ indent: number; width: number }> = [
  { indent: 0, width: 38 },
  { indent: 0, width: 52 },
  { indent: 16, width: 64 },
  { indent: 16, width: 46 },
  { indent: 32, width: 72 },
  { indent: 32, width: 58 },
  { indent: 16, width: 34 },
  { indent: 0, width: 22 },
  { indent: 0, width: 60 },
  { indent: 16, width: 48 },
];

/** Content-shaped skeleton for detail pages, drawers, markdown documents, and code/log views. */
export function UISkeletonDetail({
  variant = 'page',
  hasHeader = true,
  sections = 2,
  label,
  className,
  style,
}: UISkeletonDetailProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingContent;
  return (
    <div
      className={clsx(styles.detailSkeleton, className)}
      style={style}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {variant === 'page' && (
        <div className={styles.detailPage} aria-hidden="true">
          {hasHeader && (
            <div className={styles.detailHero}>
              <span className={styles.detailHeroMark} />
              <div className={styles.detailHeroText}>
                <span className={clsx(styles.bar, styles.detailTitle)} />
                <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '58%' } as React.CSSProperties} />
              </div>
              <div className={styles.detailHeroActions}>
                <span className={styles.trailingAction} />
                <span className={clsx(styles.trailingAction, styles.trailingActionWide)} />
              </div>
            </div>
          )}
          <div className={styles.detailTabs}>
            <span className={clsx(styles.bar, styles.detailTab)} />
            <span className={clsx(styles.bar, styles.detailTab)} />
            <span className={clsx(styles.bar, styles.detailTab)} />
          </div>
          <div className={styles.detailColumns}>
            <div className={clsx(styles.detailMainCard, styles.surfaceBordered)}>
              <span className={clsx(styles.bar, styles.sectionEyebrow)} style={{ '--bar-width': '30%' } as React.CSSProperties} />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '92%' } as React.CSSProperties} />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '84%' } as React.CSSProperties} />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '66%' } as React.CSSProperties} />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '78%' } as React.CSSProperties} />
            </div>
            <div className={styles.detailAside}>
              {renderKeyValueSilhouette(4, 1, true)}
            </div>
          </div>
        </div>
      )}

      {variant === 'drawer' && (
        <div className={styles.detailDrawer} aria-hidden="true">
          <div className={styles.detailPillRow}>
            <span className={styles.trailingBadge} />
            <span className={styles.trailingBadge} />
          </div>
          {renderKeyValueSilhouette(5, 1, true)}
          <div className={clsx(styles.detailMainCard, styles.surfaceBordered)}>
            <span className={clsx(styles.bar, styles.sectionEyebrow)} style={{ '--bar-width': '34%' } as React.CSSProperties} />
            <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '88%' } as React.CSSProperties} />
            <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '72%' } as React.CSSProperties} />
          </div>
        </div>
      )}

      {variant === 'document' && (
        <div className={styles.detailDocument} aria-hidden="true">
          {Array.from({ length: Math.max(1, sections) }, (_, idx) => (
            <div key={`doc-${idx}`} className={styles.docSection}>
              <span
                className={clsx(styles.bar, styles.detailTitle)}
                style={{ '--bar-width': `${idx === 0 ? 42 : 30}%` } as React.CSSProperties}
              />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '96%' } as React.CSSProperties} />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '88%' } as React.CSSProperties} />
              <span className={clsx(styles.bar, styles.barSecondary)} style={{ '--bar-width': '74%' } as React.CSSProperties} />
              {idx === 0 && <div className={styles.docCallout} />}
            </div>
          ))}
        </div>
      )}

      {variant === 'code' && (
        <div className={clsx(styles.codeSurface, styles.surfaceBordered)} aria-hidden="true">
          {CODE_LINE_SPECS.map((spec, idx) => (
            <div key={`code-${idx}`} className={styles.codeRow}>
              <span className={clsx(styles.bar, styles.codeGutter)} />
              <span
                className={clsx(styles.bar, styles.codeLine)}
                style={{
                  '--bar-width': `${spec.width}%`,
                  marginLeft: spec.indent,
                } as React.CSSProperties}
              />
            </div>
          ))}
        </div>
      )}

      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}

export interface UISkeletonDashboardProps {
  /** Number of top KPI metric tiles. */
  metrics?: number;
  /** Include a chart silhouette card. */
  chart?: boolean;
  /** Number of table placeholder rows (0 omits the table). */
  tableRows?: number;
  /** Accessible loading label. */
  label?: string;
  className?: string;
  style?: React.CSSProperties;
}

/** Composed dashboard skeleton (KPI band + optional chart + optional table) under a single status region. */
export function UISkeletonDashboard({
  metrics = 4,
  chart = true,
  tableRows = 5,
  label,
  className,
  style,
}: UISkeletonDashboardProps) {
  const { messages } = useUIKitLocale();
  const resolvedLabel = label ?? messages.skeleton.loadingDashboard;
  return (
    <div
      className={clsx(styles.dashboardSkeleton, className)}
      style={style}
      role="status"
      aria-label={resolvedLabel}
      data-ui="skeleton"
    >
      {metrics > 0 && renderMetricBandSilhouette(metrics, true)}
      {chart && (
        <div className={clsx(styles.dashboardChartCard, styles.surfaceBordered)} aria-hidden="true">
          {renderChartSilhouette(220, 2, 12)}
        </div>
      )}
      {tableRows > 0 && renderTableSilhouette(DEFAULT_TABLE_COLUMNS, tableRows, true, true)}
      <span className={styles.srOnly}>{resolvedLabel}</span>
    </div>
  );
}
