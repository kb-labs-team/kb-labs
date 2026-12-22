/**
 * UIKeyValueList — standardized metadata grid/list for Details cards and side rails.
 * @demoArgs {"items":[{"key":"id","label":"Plugin ID","value":"@kb-labs/github","mono":true,"copyText":"@kb-labs/github"}]}
 */

import * as React from 'react';
import clsx from 'clsx';
import { UICopyButton } from '../core/UICopyButton';
import styles from './UIKeyValueList.module.css';

export interface UIKeyValueItem {
  key: string;
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  copyText?: string;
  span?: 1 | 2;
  hidden?: boolean;
}

export interface UIKeyValueListProps {
  items: readonly UIKeyValueItem[];
  columns?: 1 | 2 | 3 | 'auto';
  layout?: 'vertical' | 'horizontal';
  className?: string;
}

const COLUMN_CLASS: Record<NonNullable<UIKeyValueListProps['columns']>, string | undefined> = {
  auto: styles.colsAuto,
  1: styles.cols1,
  2: styles.cols2,
  3: styles.cols3,
};

export function UIKeyValueList({
  items,
  columns = 'auto',
  layout = 'vertical',
  className,
}: UIKeyValueListProps) {
  const visibleItems = items.filter((item) => !item.hidden);
  return (
    <dl
      className={clsx(
        styles.list,
        layout === 'horizontal' ? styles.horizontal : COLUMN_CLASS[columns],
        className,
      )}
    >
      {visibleItems.map((item) => (
        <div
          key={item.key}
          className={clsx(
            styles.item,
            layout === 'horizontal' && styles.itemHorizontal,
            item.span === 2 && layout === 'vertical' && styles.span2,
          )}
        >
          <dt className={styles.label}>{item.label}</dt>
          <dd className={clsx(styles.value, item.mono && styles.mono)}>
            <span className={styles.valueContent}>{item.value}</span>
            {item.copyText ? (
              <UICopyButton value={item.copyText} aria-label={`Copy ${item.label}`} />
            ) : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}
