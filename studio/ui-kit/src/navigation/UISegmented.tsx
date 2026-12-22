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
  return (
    <div style={{ maxWidth: '100%', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}>
      <AntSegmented {...props} size={toAntSize(size)} style={style} />
    </div>
  );
}
