/**
 * UISegmented component - Segmented control
 *
 * Wraps Ant Design Segmented for tab-like selection.
 * @demoArgs {"size":"md","options":["Overview","Routes","Access"],"defaultValue":"Overview"}
 */

import * as React from 'react';
import { Segmented as AntSegmented, type SegmentedProps as AntSegmentedProps } from 'antd';
import { toAntSize } from '../core/UISize';
import type { UICompatibleSize } from '../core/UISize';

export interface UISegmentedProps extends Omit<AntSegmentedProps, 'size'> {
  /** Shared size scale. Ant Design values remain accepted as aliases. */
  size?: UICompatibleSize;
}

export function UISegmented({ size, style, ...props }: UISegmentedProps) {
  const isBlock = Boolean(props.block);
  return (
    <div
      style={{
        display: isBlock ? 'flex' : 'inline-flex',
        width: isBlock ? '100%' : undefined,
        maxWidth: '100%',
        minWidth: 0,
        overflowX: 'auto',
        WebkitOverflowScrolling: 'touch',
        fontVariantNumeric: 'tabular-nums',
      }}
    >
      <AntSegmented
        {...props}
        role={props.role ?? (props['aria-label'] ? 'radiogroup' : undefined)}
        size={toAntSize(size)}
        style={isBlock ? { width: '100%', ...style } : style}
      />
    </div>
  );
}
