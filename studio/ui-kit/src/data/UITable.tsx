/**
 * UITable component - Data table
 *
 * Wraps Ant Design Table with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
 */

import * as React from 'react';
import { Table as AntTable } from 'antd';
import type { ColumnType } from 'antd/es/table';
import type { ExpandableConfig } from 'antd/es/table/interface';
import { breakpoints } from '@kb-labs/studio-ui-core';
import { UISkeletonTable } from '../feedback/UISkeleton';
import { UISpinIndicator } from '../feedback/UISpin';
import { toAntSize } from '../core/UISize';
import { useUiKitMediaQuery } from '../internal/use-media-query';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UITable.module.css';
import type { UICompatibleSize } from '../core/UISize';

export interface UITableColumn<T = any> extends ColumnType<T> {
  /** Column key */
  key: string;
  /** Column title */
  title: string;
  /** Data index (object key) */
  dataIndex?: string;
  /** Custom render function */
  render?: (value: any, record: T, index: number) => React.ReactNode;
  /** Column width */
  width?: number | string;
  /** Sortable column */
  sorter?: boolean | ((a: T, b: T) => number);
  /** Filterable column */
  filters?: { text: string; value: any }[];
  /** Default filter value */
  defaultFilteredValue?: any[];
  /** Custom filter function */
  onFilter?: (value: any, record: T) => boolean;
  /** Fixed column */
  fixed?: 'left' | 'right';
  /** Ellipsis text */
  ellipsis?: boolean;
}

export interface UITableProps<T = any> {
  /** Accessible name of the data table. */
  ariaLabel?: string;
  /** Table columns */
  columns: UITableColumn<T>[];
  /** Table data */
  dataSource: T[];
  /** Row key field */
  rowKey?: string | ((record: T) => string);
  /** Loading state */
  loading?: boolean;
  /** Show pagination */
  pagination?: false | { pageSize?: number; current?: number; total?: number };
  /** Row selection */
  rowSelection?: {
    selectedRowKeys?: React.Key[];
    onChange?: (selectedRowKeys: React.Key[], selectedRows: T[]) => void;
  };
  /** Row click handler */
  onRow?: (record: T) => {
    onClick?: () => void;
    onDoubleClick?: () => void;
    onKeyDown?: React.KeyboardEventHandler<HTMLElement>;
    className?: string;
    tabIndex?: number;
  };
  /** Table size */
  size?: UICompatibleSize;
  /** Show border */
  bordered?: boolean;
  /** Expandable row config */
  expandable?: ExpandableConfig<T>;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
  /** Scroll config */
  scroll?: { x?: number | string | true; y?: number | string };
  /** Table layout algorithm */
  tableLayout?: 'auto' | 'fixed';
  /** Optional card renderer used below mobileBreakpoint instead of a horizontal table */
  mobileCardRender?: (record: T, index: number) => React.ReactNode;
  /** Viewport width below which mobileCardRender activates (defaults to 768) */
  mobileBreakpoint?: number;
}

/**
 * UITable - Data table
 *
 * @example
 * ```tsx
 * <UITable
 *   columns={[
 *     { key: 'name', title: 'Name', dataIndex: 'name', sorter: true },
 *     { key: 'age', title: 'Age', dataIndex: 'age', width: 100 },
 *     { key: 'status', title: 'Status', dataIndex: 'status',
 *       render: (status) => <UIBadge variant={status}>{status}</UIBadge>
 *     },
 *   ]}
 *   dataSource={data}
 *   rowKey="id"
 *   loading={isLoading}
 * />
 *
 * <UITable
 *   columns={columns}
 *   dataSource={workflows}
 *   rowKey="workflowId"
 *   rowSelection={{
 *     selectedRowKeys,
 *     onChange: setSelectedRowKeys,
 *   }}
 *   onRow={(record) => ({
 *     onClick: () => handleRowClick(record),
 *   })}
 * />
 * ```
 */
export function UITable<T extends Record<string, any> = any>({
  ariaLabel,
  columns,
  dataSource,
  rowKey = 'id',
  loading,
  pagination,
  rowSelection,
  onRow,
  size = 'middle',
  bordered = false,
  expandable,
  className,
  style,
  scroll,
  tableLayout,
  mobileCardRender,
  mobileBreakpoint = breakpoints.md,
}: UITableProps<T>) {
  const { messages } = useUIKitLocale();
  const isMobile = useUiKitMediaQuery(`(max-width: ${mobileBreakpoint - 1}px)`, false);
  const initialLoading = Boolean(loading && dataSource.length === 0);
  const skeletonColumns = columns.map((column) => {
    if (typeof column.width === 'number') { return `${column.width}px`; }
    return column.width ?? '1fr';
  });

  if (mobileCardRender && isMobile) {
    if (initialLoading) {
      return <UISkeletonTable columns={['1fr']} rows={4} showHeader={false} label={messages.table.loading} />;
    }
    if (dataSource.length === 0) {
      return (
        <div className={className} style={{ padding: '24px 12px', textAlign: 'center', color: 'var(--text-secondary)' }}>
          {messages.table.empty}
        </div>
      );
    }
    return (
      <div
        role="list"
        aria-label={ariaLabel}
        className={[styles.mobileList, className].filter(Boolean).join(' ')}
        style={style}
      >
        {dataSource.map((record, index) => {
          const key = typeof rowKey === 'function' ? rowKey(record) : String(record[rowKey] ?? index);
          const rowHandlers = onRow?.(record);
          const clickable = Boolean(rowHandlers?.onClick || rowHandlers?.onDoubleClick);
          return (
            <div
              key={key}
              role="listitem"
              data-clickable={clickable ? 'true' : undefined}
              className={[styles.mobileCard, clickable && styles.mobileCardClickable].filter(Boolean).join(' ')}
              onClick={rowHandlers?.onClick}
              onDoubleClick={rowHandlers?.onDoubleClick}
            >
              {mobileCardRender(record, index)}
            </div>
          );
        })}
      </div>
    );
  }

  const resolvedOnRow = onRow
    ? (record: T) => {
        const rowHandlers = onRow(record);
        if (!rowHandlers) {
          return {};
        }
        const clickable = Boolean(rowHandlers.onClick || rowHandlers.onDoubleClick);
        if (!clickable) {
          return rowHandlers;
        }
        return {
          ...rowHandlers,
          'data-clickable': 'true',
          className: [styles.clickableRow, rowHandlers.className].filter(Boolean).join(' '),
          tabIndex: rowHandlers.tabIndex ?? 0,
          onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
            rowHandlers.onKeyDown?.(event);
            if (
              !event.defaultPrevented &&
              rowHandlers.onClick &&
              event.target === event.currentTarget &&
              (event.key === 'Enter' || event.key === ' ')
            ) {
              event.preventDefault();
              rowHandlers.onClick();
            }
          },
        } as React.HTMLAttributes<HTMLElement>;
      }
    : undefined;

  return (
    <div className={styles.tableScrollWrap}>
      <AntTable<T>
        aria-label={ariaLabel}
        columns={columns}
        dataSource={dataSource}
        rowKey={rowKey}
        loading={loading && !initialLoading ? { spinning: true, indicator: <UISpinIndicator size="small" /> } : false}
        locale={initialLoading ? {
          emptyText: <UISkeletonTable columns={skeletonColumns} rows={5} showHeader={false} label={messages.table.loading} />,
        } : undefined}
        pagination={pagination}
        rowSelection={rowSelection}
        onRow={resolvedOnRow}
        size={toAntSize(size)}
        bordered={bordered}
        expandable={expandable}
        className={[styles.table, !bordered && styles.unbordered, className].filter(Boolean).join(' ')}
        style={style}
        scroll={scroll ?? { x: 'max-content' }}
        tableLayout={tableLayout}
      />
    </div>
  );
}
