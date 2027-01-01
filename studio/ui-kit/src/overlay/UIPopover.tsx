/**
 * UIPopover component - Popover overlay
 *
 * Wraps Ant Design Popover for floating content.
 * @demoArgs {"title":"Service status","content":"Healthy · Last checked just now","trigger":"click","children":"Status"}
 */

import * as React from 'react';
import { Popover as AntPopover, type PopoverProps as AntPopoverProps } from 'antd';
import clsx from 'clsx';
import styles from './UIOverlay.module.css';

export interface UIPopoverProps extends AntPopoverProps {
  /** Clamp popover height to available viewport space and scroll body when overflowing. Defaults to true. */
  scrollable?: boolean;
  /** Optional explicit max height cap (still clamped to the visible viewport). */
  maxHeight?: number | string;
}

const VIEWPORT_MARGIN_PX = 16;
const MIN_POPOVER_MAX_HEIGHT_PX = 160;
const PREFERRED_SIDE_MIN_PX = 220;

export function UIPopover({
  scrollable = true,
  maxHeight,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  placement = 'top',
  autoAdjustOverflow = { adjustX: 1, adjustY: 1 },
  classNames,
  styles: propStyles,
  children,
  ...props
}: UIPopoverProps) {
  const triggerId = React.useId();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isOpen = controlledOpen ?? uncontrolledOpen;
  const [viewportMaxPx, setViewportMaxPx] = React.useState<number | null>(null);

  const handleOpenChange = React.useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) {
        setUncontrolledOpen(next);
      }
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  React.useLayoutEffect(() => {
    if (!isOpen || !scrollable || typeof window === 'undefined') {
      setViewportMaxPx(null);
      return;
    }

    const compute = () => {
      const selector = `[data-kb-popover-id="${CSS?.escape ? CSS.escape(triggerId) : triggerId}"]`;
      const triggerEl = document.querySelector(selector) as HTMLElement | null;
      const vh = window.innerHeight;
      const fullCap = Math.max(MIN_POPOVER_MAX_HEIGHT_PX, vh - VIEWPORT_MARGIN_PX * 2);

      if (triggerEl) {
        const rect = triggerEl.getBoundingClientRect();
        const spaceAbove = rect.top - VIEWPORT_MARGIN_PX;
        const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN_PX;
        const bestSide = Math.max(spaceAbove, spaceBelow);

        const placementStr = String(placement);
        const sideSpace = placementStr.startsWith('bottom')
          ? (spaceBelow >= PREFERRED_SIDE_MIN_PX ? spaceBelow : bestSide)
          : placementStr.startsWith('top')
            ? (spaceAbove >= PREFERRED_SIDE_MIN_PX ? spaceAbove : bestSide)
            : fullCap;

        setViewportMaxPx(Math.max(MIN_POPOVER_MAX_HEIGHT_PX, Math.min(fullCap, Math.floor(sideSpace))));
        return;
      }

      // Fallback when trigger component does not forward data-kb-popover-id:
      // derive remaining room directly from the rendered popover container.
      const popEl = Array.from(document.querySelectorAll('.ant-popover')).at(-1) as HTMLElement | undefined;
      if (popEl) {
        const pr = popEl.getBoundingClientRect();
        const isBottom = popEl.className.includes('placement-bottom') || String(placement).startsWith('bottom');
        const isTop = popEl.className.includes('placement-top') || String(placement).startsWith('top');
        const available = isTop
          ? pr.bottom - VIEWPORT_MARGIN_PX
          : isBottom
            ? vh - pr.top - VIEWPORT_MARGIN_PX
            : fullCap;
        if (available > 0) {
          setViewportMaxPx(Math.max(MIN_POPOVER_MAX_HEIGHT_PX, Math.min(fullCap, Math.floor(available))));
          return;
        }
      }

      setViewportMaxPx(fullCap);
    };

    compute();
    const rafId = window.requestAnimationFrame(compute);
    window.addEventListener('resize', compute, { passive: true });
    window.addEventListener('scroll', compute, { passive: true, capture: true });
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('resize', compute);
      window.removeEventListener('scroll', compute, { capture: true });
    };
  }, [isOpen, scrollable, placement, triggerId]);

  const resolvedMaxHeight = React.useMemo(() => {
    if (!scrollable && maxHeight == null) {
      return undefined;
    }
    const maxHeightCss = maxHeight != null
      ? (typeof maxHeight === 'number' ? `${maxHeight}px` : maxHeight)
      : null;
    if (maxHeightCss && viewportMaxPx != null) {
      return `min(${maxHeightCss}, ${viewportMaxPx}px)`;
    }
    if (viewportMaxPx != null) {
      return `${viewportMaxPx}px`;
    }
    return maxHeightCss ?? undefined;
  }, [scrollable, maxHeight, viewportMaxPx]);

  const triggerNode =
    React.isValidElement(children) && children.type !== React.Fragment
      ? React.cloneElement(children as React.ReactElement<Record<string, unknown>>, {
          'data-kb-popover-id': triggerId,
        })
      : children;

  const existingRootStyle =
    propStyles && typeof propStyles === 'object' && 'root' in propStyles
      ? propStyles.root
      : undefined;

  const mergedStyles = resolvedMaxHeight
    ? {
        ...propStyles,
        root: {
          ...(existingRootStyle as React.CSSProperties | undefined),
          '--kb-popover-max-height': resolvedMaxHeight,
        } as React.CSSProperties,
      }
    : propStyles;

  return (
    <AntPopover
      {...props}
      open={isOpen}
      onOpenChange={handleOpenChange}
      placement={placement}
      autoAdjustOverflow={autoAdjustOverflow}
      styles={mergedStyles}
      classNames={{
        ...classNames,
        root: clsx(styles.popover, scrollable && styles.popoverScrollable, classNames?.root),
      }}
    >
      {triggerNode}
    </AntPopover>
  );
}
