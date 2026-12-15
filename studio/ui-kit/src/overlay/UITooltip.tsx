/**
 * UITooltip component - Tooltip overlay
 *
 * Wraps Ant Design Tooltip with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"title":"Open gateway settings","placement":"top","children":"Hover for details"}
 */

import * as React from 'react';
import { Tooltip as AntTooltip } from 'antd';

export type UITooltipPlacement =
  | 'top'
  | 'topLeft'
  | 'topRight'
  | 'bottom'
  | 'bottomLeft'
  | 'bottomRight'
  | 'left'
  | 'leftTop'
  | 'leftBottom'
  | 'right'
  | 'rightTop'
  | 'rightBottom';

export interface UITooltipProps {
  /** Tooltip content */
  title: React.ReactNode;
  /** Element to attach tooltip to */
  children: React.ReactNode;
  /** Tooltip placement */
  placement?: UITooltipPlacement;
  /** Show arrow */
  arrow?: boolean;
  /** Trigger mode */
  trigger?: 'hover' | 'focus' | 'click' | Array<'hover' | 'focus' | 'click'>;
  /** Show/hide controlled */
  open?: boolean;
  /** Additional CSS class */
  className?: string;
}

/**
 * UITooltip - Tooltip overlay
 *
 * @example
 * ```tsx
 * <UITooltip title="Click to save">
 *   <UIButton>Save</UIButton>
 * </UITooltip>
 *
 * <UITooltip title="Additional information" placement="right">
 *   <InfoIcon />
 * </UITooltip>
 *
 * <UITooltip title="Detailed help text" trigger="click">
 *   <HelpIcon />
 * </UITooltip>
 * ```
 */
export const UITooltip = React.forwardRef<HTMLElement, UITooltipProps &
  Omit<React.HTMLAttributes<HTMLElement>, 'title' | 'children' | 'className'>>(function UITooltip({
  title,
  children,
  placement = 'top',
  arrow = true,
  trigger = 'hover',
  open,
  className,
  ...triggerProps
}, ref) {
  const triggerChild = React.isValidElement<React.HTMLAttributes<HTMLElement> & React.RefAttributes<HTMLElement>>(children)
    ? React.cloneElement(children, { ...triggerProps, ...(ref ? { ref } : {}) })
    : children;
  return (
    <AntTooltip
      title={title}
      placement={placement}
      arrow={arrow}
      trigger={trigger}
      open={open}
      className={className}
    >
      {triggerChild}
    </AntTooltip>
  );
});
