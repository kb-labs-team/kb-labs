/**
 * Text component - Typography primitive with design tokens and spacing rhythm
 *
 * Uses tokens from @kb-labs/studio-ui-core for consistent typography & spacing.
 * Prefer `variant` for standard semantic roles (`page-title`, `section-title`,
 * `body`, `body-sm`, `label`, `overline`, `caption`, `metric`, `code`).
 * @demoArgs {"variant":"body-sm","color":"secondary","children":"Last updated 2 minutes ago"}
 */

import * as React from 'react';
import { theme } from 'antd';
import { spacing, typography } from '@kb-labs/studio-ui-core';

const { useToken } = theme;

export type UITextSize = 'xs' | 'sm' | 'md' | 'base' | 'lg' | 'xl' | '2xl';
export type UITextWeight = 'normal' | 'medium' | 'semibold' | 'bold';
export type UITextColor =
  | 'primary'
  | 'secondary'
  | 'tertiary'
  | 'inverse'
  | 'success'
  | 'warning'
  | 'error'
  | 'info';
export type UITextVariant =
  | 'page-title'
  | 'section-title'
  | 'card-title'
  | 'body'
  | 'body-sm'
  | 'label'
  | 'overline'
  | 'caption'
  | 'metric'
  | 'code';
export type UITextMargin = 0 | 1 | 2 | 3 | 4 | 5 | 6;

const VARIANT_STYLES: Record<
  UITextVariant,
  {
    style: React.CSSProperties;
    defaultColor: UITextColor;
  }
> = {
  'page-title': {
    defaultColor: 'primary',
    style: {
      fontFamily: 'var(--font-heading)',
      fontSize: '22px',
      lineHeight: '28px',
      fontWeight: 600,
      letterSpacing: '-0.025em',
    },
  },
  'section-title': {
    defaultColor: 'primary',
    style: {
      fontFamily: 'var(--font-heading)',
      fontSize: '15px',
      lineHeight: '22px',
      fontWeight: 600,
      letterSpacing: '-0.01em',
    },
  },
  'card-title': {
    defaultColor: 'primary',
    style: {
      fontSize: '14px',
      lineHeight: '20px',
      fontWeight: 600,
      letterSpacing: '-0.01em',
    },
  },
  body: {
    defaultColor: 'primary',
    style: {
      fontSize: '14px',
      lineHeight: '22px',
      fontWeight: 400,
    },
  },
  'body-sm': {
    defaultColor: 'secondary',
    style: {
      fontSize: '13px',
      lineHeight: '19px',
      fontWeight: 400,
    },
  },
  label: {
    defaultColor: 'secondary',
    style: {
      fontSize: '12px',
      lineHeight: '16px',
      fontWeight: 500,
    },
  },
  overline: {
    defaultColor: 'tertiary',
    style: {
      fontSize: '11px',
      lineHeight: '14px',
      fontWeight: 600,
      letterSpacing: '0.06em',
      textTransform: 'uppercase',
    },
  },
  caption: {
    defaultColor: 'tertiary',
    style: {
      fontSize: '12px',
      lineHeight: '18px',
      fontWeight: 400,
    },
  },
  metric: {
    defaultColor: 'primary',
    style: {
      fontSize: '20px',
      lineHeight: '26px',
      fontWeight: 600,
      letterSpacing: '-0.02em',
      fontVariantNumeric: 'tabular-nums',
    },
  },
  code: {
    defaultColor: 'primary',
    style: {
      fontFamily: 'var(--font-mono)',
      fontSize: '12.5px',
      lineHeight: '18px',
      fontWeight: 400,
    },
  },
};

export interface UITextProps {
  /** Text content */
  children: React.ReactNode;
  /** Semantic typography preset enforcing Studio hierarchy, tracking & leading */
  variant?: UITextVariant;
  /** Typography size from design tokens (overrides variant size when specified) */
  size?: UITextSize;
  /** Font weight from design tokens (overrides variant weight when specified) */
  weight?: UITextWeight;
  /** Semantic color using design/Ant Design tokens (overrides variant default color) */
  color?: UITextColor;
  /** Align numeric digits for metrics, durations, counts, and table columns */
  tabular?: boolean;
  /** Use monospace font family for paths, IDs, SHAs, and commands */
  mono?: boolean;
  /** Truncate to 1 line (true) or clamp to N lines */
  truncate?: boolean | number;
  /** Bottom spacing step from token scale (0=0, 1=4px, 2=8px, 3=12px, 4=16px, 5=20px, 6=24px) */
  mb?: UITextMargin;
  /** HTML element to render */
  as?: 'span' | 'p' | 'div' | 'label' | 'pre' | 'code' | 'h1' | 'h2' | 'h3' | 'h4';
  /** Optional DOM id */
  id?: string;
  /** Optional native tooltip title */
  title?: string;
  /** Additional CSS class */
  className?: string;
  /** Additional styles (use sparingly) */
  style?: React.CSSProperties;
}

/**
 * UIText component with design system tokens & vertical rhythm
 *
 * @example
 * ```tsx
 * <UIText variant="overline" mb={2}>Delivery</UIText>
 * <UIText variant="metric" tabular>142 ms</UIText>
 * <UIText variant="body-sm" color="secondary" truncate>Long description…</UIText>
 * <UIText size="sm" color="secondary">Label text</UIText>
 * ```
 */
export function UIText({
  children,
  variant,
  size,
  weight,
  color,
  tabular,
  mono,
  truncate,
  mb,
  as: Component = 'span',
  id,
  title,
  className,
  style: customStyle,
}: UITextProps) {
  const { token } = useToken();

  const colorMap: Record<UITextColor, string> = {
    primary: token.colorText,
    secondary: token.colorTextSecondary,
    tertiary: token.colorTextTertiary,
    inverse: 'var(--text-inverse, #FFFFFF)',
    success: token.colorSuccess,
    warning: token.colorWarning,
    error: token.colorError,
    info: token.colorInfo,
  };

  const preset = variant ? VARIANT_STYLES[variant] : undefined;
  const resolvedSize = size ?? (preset ? undefined : 'base');
  const resolvedWeight = weight ?? (preset ? undefined : 'normal');
  const resolvedColor = color ?? preset?.defaultColor ?? 'primary';

  const truncateStyle: React.CSSProperties | undefined =
    truncate === true
      ? {
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
          maxWidth: '100%',
        }
      : typeof truncate === 'number' && truncate > 0
        ? {
            display: '-webkit-box',
            WebkitLineClamp: truncate,
            WebkitBoxOrient: 'vertical',
            overflow: 'hidden',
          }
        : undefined;

  const baseStyle: React.CSSProperties = {
    ...(preset ? preset.style : undefined),
    ...(resolvedSize
      ? {
          fontSize: typography.fontSize[resolvedSize === 'md' ? 'base' : resolvedSize][0],
          lineHeight: typography.fontSize[resolvedSize === 'md' ? 'base' : resolvedSize][1].lineHeight,
        }
      : undefined),
    ...(resolvedWeight ? { fontWeight: typography.fontWeight[resolvedWeight] } : undefined),
    color: colorMap[resolvedColor],
    ...(tabular ? { fontVariantNumeric: 'tabular-nums' } : undefined),
    ...(mono ? { fontFamily: 'var(--font-mono)' } : undefined),
    ...(mb !== undefined ? { marginBottom: spacing[mb] } : undefined),
    ...truncateStyle,
  };

  const isHeading = Component === 'h1' || Component === 'h2' || Component === 'h3' || Component === 'h4';
  const style = { ...(isHeading ? { margin: 0 } : undefined), ...baseStyle, ...customStyle };

  return (
    <Component id={id} title={title} style={style} className={className}>
      {children}
    </Component>
  );
}
