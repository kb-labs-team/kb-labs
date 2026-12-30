import { useMemo, useSyncExternalStore } from 'react';
import { theme } from 'antd';
import type { ColumnConfig } from '@ant-design/charts';

interface ChartColors {
  text: string;
  grid: string;
  primary: string;
  surface: string;
  foreground: string;
}

/** G2 uses canvas colors, so CSS variables must be resolved before rendering. */
function resolveColor(value: string): string {
  const match = /^var\((--[\w-]+)(?:,\s*(.+))?\)$/.exec(value);
  if (!match) { return value; }
  const resolved = typeof document === 'undefined' || typeof window === 'undefined'
    ? ''
    : window.getComputedStyle(document.documentElement).getPropertyValue(match[1]!).trim();
  return resolved || match[2] || value;
}

function subscribeToTheme(callback: () => void): () => void {
  if (typeof document === 'undefined') { return () => {}; }
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'class', 'style'],
  });
  return () => observer.disconnect();
}

function getThemeSnapshot(): string {
  if (typeof document === 'undefined') { return ''; }
  const root = document.documentElement;
  return [root.getAttribute('data-theme'), root.className, root.getAttribute('style')].join('|');
}

export function createCartesianChartTheme(colors: Pick<ChartColors, 'text' | 'grid' | 'primary'>) {
  return {
    type: 'classic' as const,
    color: colors.primary,
    view: {
      viewFill: 'transparent',
      plotFill: 'transparent',
      mainFill: 'transparent',
      contentFill: 'transparent',
    },
    axis: {
      labelFill: colors.text,
      labelOpacity: 1,
      gridStroke: colors.grid,
      gridStrokeOpacity: 1,
      lineStroke: colors.grid,
      lineStrokeOpacity: 1,
      tickStroke: colors.grid,
      tickOpacity: 1,
      titleFill: colors.text,
      titleOpacity: 1,
    },
    label: {
      fill: colors.text,
      fillOpacity: 1,
    },
    legendCategory: {
      labelFill: colors.text,
      labelOpacity: 1,
      itemLabelFill: colors.text,
      itemLabelFillOpacity: 1,
      itemValueFill: colors.text,
      itemValueFillOpacity: 1,
      navButtonFill: colors.text,
      navButtonFillOpacity: 0.85,
      navPageNumFill: colors.text,
      navPageNumFillOpacity: 0.85,
      titleFill: colors.text,
      titleFillOpacity: 1,
    },
    legendContinuous: {
      labelFill: colors.text,
      labelOpacity: 1,
      titleFill: colors.text,
      titleFillOpacity: 1,
    },
  };
}

/* eslint-disable @typescript-eslint/naming-convention -- G2 external CSS selector keys */
export function createChartTooltipCss(colors: ChartColors) {
  return {
    '.g2-tooltip': {
      'background-color': colors.surface,
      color: colors.foreground,
      border: `1px solid ${colors.grid}`,
    },
    '.g2-tooltip-title': { color: colors.text },
    '.g2-tooltip-list-item-name-label': { color: colors.text },
    '.g2-tooltip-list-item-value': { color: colors.foreground },
    '.g2-tooltip-crosshair-x': { 'background-color': colors.grid },
    '.g2-tooltip-crosshair-y': { 'background-color': colors.grid },
  };
}
/* eslint-enable @typescript-eslint/naming-convention */

/** Preserve chart interaction settings and explicitly disabled tooltips. */
export function withChartTooltipTheme<T extends Pick<ColumnConfig, 'interaction' | 'tooltip'>>(
  props: T,
  css: ReturnType<typeof createChartTooltipCss>,
) {
  if (props.interaction?.tooltip === false || props.tooltip === false) {
    return props;
  }
  const tooltip = props.interaction?.tooltip;
  const options = typeof tooltip === 'object' && tooltip !== null ? tooltip : {};
  return {
    ...props,
    interaction: {
      ...props.interaction,
      tooltip: {
        ...options,
        css: { ...css, ...options.css },
      },
    },
  };
}

export function useCartesianChartTheme() {
  const { token } = theme.useToken();
  const themeSnapshot = useSyncExternalStore(subscribeToTheme, getThemeSnapshot, () => '');
  return useMemo(() => {
    void themeSnapshot;
    const colors: ChartColors = {
      text: resolveColor(token.colorTextSecondary),
      grid: resolveColor(token.colorBorderSecondary),
      primary: resolveColor(token.colorPrimary),
      surface: resolveColor(token.colorBgElevated),
      foreground: resolveColor(token.colorText),
    };
    return {
      theme: createCartesianChartTheme(colors),
      tooltipCss: createChartTooltipCss(colors),
    };
  }, [token, themeSnapshot]);
}
