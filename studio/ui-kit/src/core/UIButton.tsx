/**
 * UIButton component - Action button with semantic variants
 *
 * Wraps Ant Design Button with consistent styling and proper SVG icon theming.
 * NO hardcoded colors, uses Ant Design theme tokens + CSS variables.
 *
 * IMPORTANT: This component ensures all SVG icons (lucide-react, etc.)
 * inherit colors correctly in both light and dark themes through CSS.
  * @demoArgs {"children":"Create project","variant":"primary","size":"md"}
 */

import * as React from 'react';
import { Button as AntButton, type ButtonProps as AntButtonProps } from 'antd';
import styles from './UIButton.module.css';
import { UISpinIndicator } from '../feedback/UISpin';
import { toAntSize } from './UISize';
import type { UICompatibleSize } from './UISize';

export type UIButtonVariant = 'primary' | 'default' | 'dashed' | 'text' | 'link';

export interface UIButtonProps extends Omit<AntButtonProps, 'type' | 'variant' | 'size'> {
  /** Button label or content */
  children?: React.ReactNode;
  /** Button variant (maps to Ant Design 'type' prop) */
  variant?: UIButtonVariant;
  /** Shared size scale. Ant Design values remain accepted as aliases. */
  size?: UICompatibleSize;
  /** Additional CSS class */
  className?: string;
}

/**
 * UIButton - Action button with proper icon theming
 *
 * @example
 * ```tsx
 * import { X, Check } from 'lucide-react';
 *
 * <UIButton variant="primary">Submit</UIButton>
 * <UIButton variant="default" icon={<Check />}>Confirm</UIButton>
 * <UIButton variant="text" danger icon={<X />}>Delete</UIButton>
 * <UIButton variant="text" icon={<X />} /> // Icon-only close button
 * ```
 */
export const UIButton = React.forwardRef<HTMLButtonElement, UIButtonProps>(
  function UIButton({ variant = 'default', className, loading, size, children, icon, disabled, ...rest }, ref) {
    const hasTextContent = children !== undefined && children !== null && children !== false;
    const useOverlayLoading = loading === true && !icon && hasTextContent;
    const { 'aria-busy': ariaBusy, ...buttonRest } = rest;
    const combinedClassName = [
      styles.uiButton,
      useOverlayLoading && styles.loadingOverlay,
      className,
    ].filter(Boolean).join(' ');
    const buttonLoading = useOverlayLoading
      ? false
      : loading === true
        ? { icon: <UISpinIndicator size="small" tone="inherit" /> }
        : loading;
    return (
      <AntButton
        ref={ref}
        type={variant}
        size={toAntSize(size)}
        className={combinedClassName}
        icon={icon}
        disabled={useOverlayLoading ? true : disabled}
        {...buttonRest}
        aria-busy={useOverlayLoading ? true : ariaBusy}
        {...(useOverlayLoading ? { 'data-loading': 'true' } : {})}
        loading={buttonLoading}
      >
        {useOverlayLoading ? (
          <>
            <span className={styles.loadingLabel}>{children}</span>
            <span className={styles.loadingSpinner} aria-hidden="true">
              <UISpinIndicator size="small" tone="inherit" />
            </span>
          </>
        ) : (
          children
        )}
      </AntButton>
    );
  },
);
