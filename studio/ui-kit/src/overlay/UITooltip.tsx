/**
 * UITooltip component - Tooltip overlay
 *
 * Wraps Ant Design Tooltip with simplified API.
 * NO hardcoded colors, uses Ant Design theme.
  * @demoArgs {"title":"Open gateway settings","placement":"top","children":"Hover for details"}
 */

import * as React from 'react';
import { Tooltip as AntTooltip } from 'antd';
import clsx from 'clsx';
import styles from './UIOverlay.module.css';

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
  /** Show arrow. Default: false */
  arrow?: boolean;
  /** Trigger mode */
  trigger?: 'hover' | 'focus' | 'click' | Array<'hover' | 'focus' | 'click'>;
  /** Show/hide controlled */
  open?: boolean;
  /** Only show tooltip when the wrapped trigger element overflows its box (scrollWidth > clientWidth or scrollHeight > clientHeight) */
  onlyWhenTruncated?: boolean;
  /** Delay before showing tooltip on hover (seconds). Default: 0.45 */
  mouseEnterDelay?: number;
  /** Delay before hiding tooltip after leave (seconds). Default: 0.08 */
  mouseLeaveDelay?: number;
  /** Additional CSS class */
  className?: string;
  /** Additional CSS class applied to the tooltip popup overlay */
  overlayClassName?: string;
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
function assignRef<T>(ref: React.Ref<T> | undefined, value: T | null) {
  if (!ref) {
    return;
  }
  if (typeof ref === 'function') {
    ref(value);
  } else {
    (ref as React.MutableRefObject<T | null>).current = value;
  }
}

export const UITooltip = React.forwardRef<HTMLElement, UITooltipProps &
  Omit<React.HTMLAttributes<HTMLElement>, 'title' | 'children' | 'className'>>(function UITooltip({
  title,
  children,
  placement = 'top',
  arrow = false,
  trigger = 'hover',
  open,
  onlyWhenTruncated = false,
  mouseEnterDelay = 0.45,
  mouseLeaveDelay = 0.08,
  className,
  overlayClassName,
  ...triggerProps
}, ref) {
  const [truncatedOpen, setTruncatedOpen] = React.useState(false);
  const targetRef = React.useRef<HTMLElement | null>(null);
  const gateByTruncation = onlyWhenTruncated && open === undefined;

  const isElementChild = React.isValidElement<React.HTMLAttributes<HTMLElement> & React.RefAttributes<HTMLElement>>(children);
  const childRef = isElementChild
    ? (children.props as { ref?: React.Ref<HTMLElement> }).ref
    : undefined;

  const mergedRef = React.useCallback((node: HTMLElement | null) => {
    targetRef.current = node;
    assignRef(childRef, node);
    assignRef(ref, node);
  }, [childRef, ref]);

  const triggerChild = isElementChild
    ? React.cloneElement(children, {
      ...triggerProps,
      ...(gateByTruncation ? { ref: mergedRef } : (ref ? { ref } : {})),
    })
    : children;

  const handleOpenChange = React.useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      setTruncatedOpen(false);
      return;
    }
    const el = targetRef.current;
    const overflowing = Boolean(
      el && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1),
    );
    setTruncatedOpen(overflowing);
  }, []);

  return (
    <AntTooltip
      title={title}
      placement={placement}
      arrow={arrow}
      trigger={trigger}
      open={gateByTruncation ? truncatedOpen : open}
      onOpenChange={gateByTruncation ? handleOpenChange : undefined}
      mouseEnterDelay={mouseEnterDelay}
      mouseLeaveDelay={mouseLeaveDelay}
      className={className}
      classNames={{ root: clsx(styles.tooltip, overlayClassName) }}
    >
      {triggerChild}
    </AntTooltip>
  );
});
