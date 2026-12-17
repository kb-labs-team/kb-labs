import * as React from 'react';
import { Column } from '@ant-design/charts';
import type { ColumnConfig } from '@ant-design/charts';

import { useCartesianChartTheme, withChartTooltipTheme } from './useCartesianChartTheme';

export interface UIColumnChartProps extends Omit<ColumnConfig, 'theme'> {
  /**
   * Custom colors to override theme colors
   */
  colors?: string[];
}

/**
 * UIColumnChart - Column chart with automatic theming
 *
 * Wrapper around @ant-design/charts Column component that uses theme tokens
 * for automatic light/dark mode support.
 *
 * @example
 * ```tsx
 * <UIColumnChart
 *   data={data}
 *   xField="category"
 *   yField="value"
 *   colorField="type"
 * />
 * ```
 */
export function UIColumnChart({ colors, ...props }: UIColumnChartProps) {
  const { theme: chartTheme, tooltipCss } = useCartesianChartTheme();

  const mergedTheme = colors
    ? { ...chartTheme, category10: colors, category20: colors }
    : chartTheme;

  return <Column {...withChartTooltipTheme(props, tooltipCss)} theme={mergedTheme} />;
}
