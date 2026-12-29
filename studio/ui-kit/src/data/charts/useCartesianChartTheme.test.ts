import { describe, expect, it } from 'vitest';
import { createCartesianChartTheme, createChartTooltipCss } from './useCartesianChartTheme';

describe('Cartesian chart theme (S-121.12)', () => {
  it.each([
    { name: 'light', text: '#5c616d', grid: '#d9dde5', surface: '#ffffff', foreground: '#161b26' },
    { name: 'dark', text: '#a7b3c4', grid: '#394354', surface: '#202631', foreground: '#f1f5f9' },
  ])('uses visible axis and tooltip colors in $name mode', ({ text, grid, surface, foreground }) => {
    const theme = createCartesianChartTheme({ text, grid, primary: '#4263eb' });
    expect(theme.axis).toMatchObject({
      labelFill: text,
      labelOpacity: 1,
      gridStroke: grid,
      gridStrokeOpacity: 1,
      lineStroke: grid,
      lineStrokeOpacity: 1,
      tickStroke: grid,
      tickOpacity: 1,
      titleFill: text,
      titleOpacity: 1,
    });
    expect(theme.legendCategory).toMatchObject({
      itemLabelFill: text,
      itemLabelFillOpacity: 1,
      itemValueFill: text,
      itemValueFillOpacity: 1,
      titleFill: text,
      titleFillOpacity: 1,
    });
    const css = createChartTooltipCss({ text, grid, primary: '#4263eb', surface, foreground });
    expect(css['.g2-tooltip']).toMatchObject({ 'background-color': surface, color: foreground });
    expect(css['.g2-tooltip-title']).toMatchObject({ color: text });
    expect(css['.g2-tooltip-list-item-name-label']).toMatchObject({ color: text });
    expect(css['.g2-tooltip-list-item-value']).toMatchObject({ color: foreground });
  });
});
