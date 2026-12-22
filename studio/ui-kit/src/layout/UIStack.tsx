/**
 * UIStack component - Vertical/horizontal spacing layout
 *
 * Simplified wrapper around UIFlex for consistent spacing.
 * NO inline styles, uses spacing tokens.
  * @demoArgs {"direction":"vertical","spacing":16,"align":"stretch","children":"Stacked content"}
 */

import * as React from 'react';
import { UIFlex } from '../primitives/UIFlex';
import type { UIBoxSpacingValue } from '../primitives/UIBox';
import styles from './UIStack.module.css';

export type UIStackDirection = 'vertical' | 'horizontal';
export type UIStackSpacing = UIBoxSpacingValue;
export type UIStackAlign = 'start' | 'end' | 'center' | 'stretch';
export type UIStackBreakpoint = 'sm' | 'md' | 'lg';

export interface UIStackProps {
  /** Stack direction */
  direction?: UIStackDirection;
  /** Spacing between items (from design tokens) */
  spacing?: UIStackSpacing;
  /** Align items */
  align?: UIStackAlign;
  /** Collapse a horizontal stack vertically below the given viewport breakpoint */
  stackBelow?: UIStackBreakpoint;
  /** Stack content */
  children: React.ReactNode;
  /** HTML element to render */
  as?: keyof React.JSX.IntrinsicElements;
  /** Additional CSS class */
  className?: string;
  /** Additional styles */
  style?: React.CSSProperties;
}

const STACK_BELOW_CLASS: Record<UIStackBreakpoint, string> = {
  sm: styles.stackBelowSm ?? '',
  md: styles.stackBelowMd ?? '',
  lg: styles.stackBelowLg ?? '',
};

/**
 * UIStack - Consistent spacing layout
 *
 * @example
 * ```tsx
 * <UIStack direction="vertical" spacing={4}>
 *   <Card>Item 1</Card>
 *   <Card>Item 2</Card>
 *   <Card>Item 3</Card>
 * </UIStack>
 *
 * <UIStack direction="horizontal" spacing={2} align="center">
 *   <Button>Cancel</Button>
 *   <Button>Submit</Button>
 * </UIStack>
 * ```
 */
export function UIStack({
  direction = 'vertical',
  spacing = 2,
  align,
  stackBelow,
  children,
  as,
  className,
  style,
}: UIStackProps) {
  const combinedClassName = [
    direction === 'horizontal' && stackBelow ? STACK_BELOW_CLASS[stackBelow] : undefined,
    className,
  ].filter(Boolean).join(' ') || undefined;

  return (
    <UIFlex
      direction={direction === 'vertical' ? 'column' : 'row'}
      gap={spacing}
      align={align}
      as={as}
      className={combinedClassName}
      style={style}
    >
      {children}
    </UIFlex>
  );
}
