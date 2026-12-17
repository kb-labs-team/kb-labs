import * as React from 'react';
import { Bar } from '@ant-design/charts';
import type { BarConfig } from '@ant-design/charts';
import { useChartColors } from './useChartColors';

import { useCartesianChartTheme, withChartTooltipTheme } from './useCartesianChartTheme';

export interface UIBarChartProps extends Omit<BarConfig, 'theme'> {
  /**
   * Custom colors to override theme colors
   * If not provided, automatic color palette will be used
   */
  colors?: string[];
  /**
   * Disable automatic color mapping
   * Set to true if you want to handle colors manually
   */
  disableAutoColors?: boolean;
}

/**
 * UIBarChart - Horizontal bar chart with automatic theming and color mapping
 *
 * Wrapper around @ant-design/charts Bar component that uses theme tokens
 * for automatic light/dark mode support and automatic color mapping.
 *
 * @example
 * ```tsx
 * // Automatic color mapping (recommended)
 * <UIBarChart
 *   data={data}
 *   xField="value"
 *   yField="category"
 *   seriesField="type"
 * />
 *
 * // Custom colors
 * <UIBarChart
 *   data={data}
 *   xField="value"
 *   yField="category"
 *   seriesField="type"
 *   colors={['#ff0000', '#00ff00']}
 * />
 * ```
 */
export function UIBarChart({ colors, disableAutoColors, ...props }: UIBarChartProps) {
  const { theme: chartTheme, tooltipCss } = useCartesianChartTheme();
  const palette = useChartColors();

  // Auto-map colors if seriesField is provided and auto-colors are not disabled
  const enhancedProps = React.useMemo(() => {
    if (disableAutoColors || !props.seriesField || !props.data) {
      return props;
    }

    // Use custom colors if provided, otherwise use palette
    const colorSource = colors || palette.colors;

    return {
      ...props,
      scale: {
        ...props.scale,
        color: {
          range: colorSource,
        },
      },
    };
  }, [props, colors, palette.colors, disableAutoColors]);

  return <Bar {...withChartTooltipTheme(enhancedProps, tooltipCss)} theme={chartTheme} />;
}
