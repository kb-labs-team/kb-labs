import { useMemo } from 'react';
import { theme } from 'antd';

/**
 * Chart color palette configuration
 *
 * Provides a consistent color palette for charts based on Ant Design tokens.
 * Colors are optimized for data visualization with good contrast and accessibility.
 */
export interface ChartColorPalette {
  /** Primary colors for main data series (10 colors) */
  colors: string[];
  /** Extended palette for complex charts (20 colors) */
  extendedColors: string[];
  /** Get color by index with automatic wrapping */
  getColor: (index: number) => string;
  /** Map data series to colors by field value */
  mapColors: (data: any[], colorField: string) => Record<string, string>;
}

/**
 * Hook to get chart color palette based on current theme
 *
 * Returns a palette of 10 primary colors and 20 extended colors,
 * plus helper functions for color mapping.
 *
 * @example
 * ```tsx
 * const palette = useChartColors();
 *
 * // Get color by index
 * const color = palette.getColor(0); // First color
 *
 * // Map data to colors
 * const colorMap = palette.mapColors(data, 'category');
 * // { 'Category A': '#1890ff', 'Category B': '#52c41a', ... }
 * ```
 */
export function useChartColors(): ChartColorPalette {
  const { token } = theme.useToken();
  return useMemo(() => {
    // Canvas needs concrete colors. Studio semantic tokens can contain CSS
    // variables and multiple states of the same hue, so use Ant's series hues.
    const colors = [
      token.blue, token.green, token.gold, token.red, token.purple,
      token.cyan, token.magenta, token.orange, token.geekblue, token.lime,
    ];
    const extendedColors = [
      ...colors, token.blue7, token.green7, token.gold7, token.red7, token.purple7,
      token.cyan7, token.magenta7, token.orange7, token.geekblue7, token.lime7,
    ];

    const getColor = (index: number): string => {
      return colors[index % colors.length] || '#1890ff';
    };

    const mapColors = (data: any[], colorField: string): Record<string, string> => {
      const uniqueValues = Array.from(
        new Set(data.map(item => String(item[colorField] ?? '')))
      );
      const colorMap: Record<string, string> = {};

      uniqueValues.forEach((value, index) => {
        colorMap[value] = getColor(index);
      });

      return colorMap;
    };

    return {
      colors,
      extendedColors,
      getColor,
      mapColors,
    };
  }, [token]);
}

/**
 * Create style.fill function for @ant-design/charts
 *
 * @param colorMap - Map of field values to colors
 * @param colorField - Name of the field to use for color mapping
 *
 * @example
 * ```tsx
 * const palette = useChartColors();
 * const colorMap = palette.mapColors(data, 'type');
 *
 * const config = {
 *   colorField: 'type',
 *   style: {
 *     fill: createFillFunction(colorMap, 'type'),
 *   },
 * };
 * ```
 */
export function createFillFunction(
  colorMap: Record<string, string>,
  colorField: string
): (datum: any) => string {
  return (datum: any) => {
    const value = String(datum[colorField] ?? '');
    const firstKey = Object.keys(colorMap)[0];
    return colorMap[value] || (firstKey ? colorMap[firstKey] : '#1890ff') || '#1890ff';
  };
}
