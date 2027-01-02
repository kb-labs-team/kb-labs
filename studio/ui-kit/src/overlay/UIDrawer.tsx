/**
 * UIDrawer component - Side panel overlay
 *
 * Wraps Ant Design Drawer for sliding panels with safe-area support, an
 * optional bottom-sheet mode on mobile viewports, native-feel drag-to-dismiss
 * and snap-detent gestures, and 1:1 horizontal swipe dismissal on left drawers.
 * @demoArgs {"title":"Gateway details","placement":"right","width":360,"children":"Authentication and routes for this gateway."}
 */

import * as React from 'react';
import { Drawer as AntDrawer, type DrawerProps as AntDrawerProps } from 'antd';
import { MEDIA_QUERIES } from '@kb-labs/studio-ui-core';
import clsx from 'clsx';
import { useUiKitMediaQuery } from '../internal/use-media-query';
import { useUIKitLocale } from '../i18n/locale-context';
import { UI_OVERLAY_Z_INDEX } from './overlay-layers';
import styles from './UIDrawer.module.css';

export interface UIDrawerProps extends AntDrawerProps {
  /** Switch placement to a bottom sheet below 768px */
  mobileBottomSheet?: boolean;
  /** Optional [halfRatio, fullRatio] viewport height detents on mobile bottom sheets, e.g. [0.62, 0.92] */
  snapPoints?: readonly [number, number];
  /** Initial detent when snapPoints is set (default: 'half') */
  defaultSnap?: 'half' | 'full';
  /** Enable interactive drag-to-dismiss / detent gestures on mobile (default: true) */
  draggable?: boolean;
}

const SPRING_TRANSITION = 'transform 260ms cubic-bezier(0.32, 0.72, 0, 1), height 260ms cubic-bezier(0.32, 0.72, 0, 1)';
const MASK_TRANSITION = 'opacity 220ms ease';
const SHEET_MAX_HEIGHT = 'calc(100dvh - max(24px, env(safe-area-inset-top, 0px)))';

function isTextInputLike(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return Boolean(target.closest('input, textarea, select, [contenteditable="true"]'));
}

function isDndControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  return Boolean(target.closest('[data-dnd-handle]'));
}

function isHeaderButton(target: EventTarget | null, handleEl: HTMLElement | null): boolean {
  if (!(target instanceof Element)) {
    return false;
  }
  if (handleEl && handleEl.contains(target)) {
    return false;
  }
  return Boolean(target.closest('button, a, [role="button"]'));
}

export function UIDrawer({
  mobileBottomSheet = false,
  snapPoints,
  defaultSnap = 'half',
  draggable = true,
  placement,
  height,
  width,
  className,
  rootClassName,
  classNames: drawerClassNames,
  styles: drawerStyles,
  contentWrapperStyle,
  open,
  onClose,
  title,
  zIndex = UI_OVERLAY_Z_INDEX.drawer,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledby,
  drawerRender,
  children,
  ...props
}: UIDrawerProps) {
  const { messages } = useUIKitLocale();
  const isMobile = useUiKitMediaQuery(MEDIA_QUERIES.mobile, false);
  const useSheet = mobileBottomSheet && isMobile;
  const isLeftSwipeDrawer = isMobile && !useSheet && placement === 'left';
  const enableGestures = draggable && (useSheet || isLeftSwipeDrawer);

  const [detent, setDetent] = React.useState<'half' | 'full'>(defaultSnap);
  const [bodyNode, setBodyNode] = React.useState<HTMLDivElement | null>(null);
  const detentRef = React.useRef<'half' | 'full'>(defaultSnap);
  const handleRef = React.useRef<HTMLButtonElement | null>(null);
  const onCloseRef = React.useRef(onClose);
  const suppressHandleClickRef = React.useRef(false);

  onCloseRef.current = onClose;
  detentRef.current = detent;

  const snapHalf = snapPoints?.[0];
  const snapFull = snapPoints?.[1];
  const hasSnaps = snapHalf !== undefined && snapFull !== undefined;

  const clearInlineStyles = React.useCallback((wrapper: HTMLElement | null, mask: HTMLElement | null) => {
    if (wrapper) {
      wrapper.style.transform = '';
      wrapper.style.transition = '';
      if (!hasSnaps) {
        wrapper.style.height = '';
      }
    }
    if (mask) {
      mask.style.opacity = '';
      mask.style.transition = '';
    }
  }, [hasSnaps]);

  // Reset detent & inline gesture styles whenever the drawer opens or closes.
  React.useEffect(() => {
    setDetent(defaultSnap);
    detentRef.current = defaultSnap;
    if (!bodyNode) {
      return;
    }
    const wrapper = bodyNode.closest('.ant-drawer-content-wrapper') as HTMLElement | null;
    const drawerRoot = bodyNode.closest('.ant-drawer') as HTMLElement | null;
    const mask = drawerRoot?.querySelector('.ant-drawer-mask') as HTMLElement | null;
    if (wrapper) {
      wrapper.style.transform = '';
      wrapper.style.transition = '';
      if (useSheet && hasSnaps) {
        const vh = window.innerHeight || 844;
        const ratio = defaultSnap === 'full' ? snapFull! : snapHalf!;
        wrapper.style.height = `${Math.round(vh * ratio)}px`;
      } else if (!open) {
        wrapper.style.height = '';
      }
    }
    if (mask) {
      mask.style.opacity = '';
      mask.style.transition = '';
    }
  }, [open, bodyNode, defaultSnap, useSheet, hasSnaps, snapHalf, snapFull]);

  // Attach native pointer gesture engine to the AntD portal wrapper.
  React.useEffect(() => {
    if (!open || !enableGestures || !bodyNode) {
      return;
    }
    const wrapper = bodyNode.closest('.ant-drawer-content-wrapper') as HTMLElement | null;
    const content = bodyNode.closest('.ant-drawer-content') as HTMLElement | null;
    const drawerRoot = bodyNode.closest('.ant-drawer') as HTMLElement | null;
    const mask = drawerRoot?.querySelector('.ant-drawer-mask') as HTMLElement | null;
    const body = content?.querySelector('.ant-drawer-body') as HTMLElement | null;
    if (!wrapper) {
      return;
    }

    let cleanupTimer: number | undefined;
    let activePointerId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastY = 0;
    let lastTime = 0;
    let velocityX = 0;
    let velocityY = 0;
    let startHeight = 0;
    let startWidth = 0;
    let engaged = false;
    let startedOnHandle = false;
    let startedInBody = false;

    const handlePointerDown = (event: PointerEvent) => {
      if (event.button !== 0 && event.pointerType === 'mouse') {
        return;
      }
      const target = event.target;
      if (isDndControl(target) || isTextInputLike(target)) {
        return;
      }
      const handleEl = handleRef.current;
      const onHandle = Boolean(handleEl && target instanceof Node && handleEl.contains(target));
      if (!onHandle && isHeaderButton(target, handleEl) && !(body && target instanceof Node && body.contains(target))) {
        return;
      }
      if (cleanupTimer !== undefined) {
        window.clearTimeout(cleanupTimer);
        cleanupTimer = undefined;
      }
      activePointerId = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      lastX = event.clientX;
      lastY = event.clientY;
      lastTime = event.timeStamp || Date.now();
      velocityX = 0;
      velocityY = 0;
      const rect = wrapper.getBoundingClientRect();
      startHeight = rect.height || (window.innerHeight * (snapHalf ?? 0.62));
      startWidth = rect.width || 300;
      engaged = false;
      startedOnHandle = onHandle;
      startedInBody = Boolean(body && target instanceof Node && body.contains(target));
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (activePointerId === null || event.pointerId !== activePointerId) {
        return;
      }
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      const now = event.timeStamp || Date.now();
      const dt = Math.max(1, now - lastTime);
      velocityX = (event.clientX - lastX) / dt;
      velocityY = (event.clientY - lastY) / dt;
      lastX = event.clientX;
      lastY = event.clientY;
      lastTime = now;

      if (useSheet) {
        if (!engaged) {
          const threshold = startedOnHandle ? 4 : 8;
          if (Math.abs(dy) < threshold || Math.abs(dy) <= Math.abs(dx) * 1.1) {
            return;
          }
          if (startedInBody && !startedOnHandle) {
            const scrollTop = body?.scrollTop ?? 0;
            const canPullDown = dy > 0 && scrollTop <= 0;
            const canExpandUp = hasSnaps && detentRef.current === 'half' && dy < 0;
            if (!canPullDown && !canExpandUp) {
              activePointerId = null;
              return;
            }
          }
          engaged = true;
          if (startedOnHandle) {
            suppressHandleClickRef.current = true;
          }
          wrapper.style.transition = 'none';
          if (mask) {
            mask.style.transition = 'none';
          }
        }

        if (event.cancelable) {
          event.preventDefault();
        }

        const vh = window.innerHeight || 844;
        const fullPx = hasSnaps ? Math.round(vh * snapFull!) : startHeight;

        if (dy < 0) {
          if (hasSnaps && detentRef.current === 'half') {
            const rawHeight = startHeight - dy;
            const clamped = rawHeight <= fullPx ? rawHeight : fullPx + (rawHeight - fullPx) * 0.18;
            wrapper.style.height = `${Math.round(clamped)}px`;
            wrapper.style.transform = 'translate3d(0, 0, 0)';
          } else {
            const rubber = Math.max(-36, dy * 0.18);
            wrapper.style.transform = `translate3d(0, ${rubber}px, 0)`;
          }
          if (mask) {
            mask.style.opacity = '1';
          }
        } else {
          if (hasSnaps && detentRef.current === 'half') {
            wrapper.style.height = `${Math.round(startHeight)}px`;
          }
          wrapper.style.transform = `translate3d(0, ${dy}px, 0)`;
          if (mask) {
            mask.style.opacity = String(Math.max(0.15, 1 - dy / Math.max(startHeight, 260)));
          }
        }
      } else if (isLeftSwipeDrawer) {
        if (!engaged) {
          if (dx > -6 || Math.abs(dx) <= Math.abs(dy) * 1.2) {
            return;
          }
          engaged = true;
          wrapper.style.transition = 'none';
          if (mask) {
            mask.style.transition = 'none';
          }
        }
        if (event.cancelable) {
          event.preventDefault();
        }
        const clampedDx = Math.min(0, dx);
        wrapper.style.transform = `translate3d(${clampedDx}px, 0, 0)`;
        if (mask) {
          mask.style.opacity = String(Math.max(0.15, 1 - Math.abs(clampedDx) / Math.max(startWidth, 240)));
        }
      }
    };

    const handlePointerEnd = (event: PointerEvent) => {
      if (activePointerId === null || event.pointerId !== activePointerId) {
        return;
      }
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      const vy = velocityY;
      const vx = velocityX;
      const wasEngaged = engaged;
      activePointerId = null;
      engaged = false;

      if (!wasEngaged) {
        return;
      }

      if (startedOnHandle) {
        window.setTimeout(() => {
          suppressHandleClickRef.current = false;
        }, 60);
      }

      wrapper.style.transition = SPRING_TRANSITION;
      if (mask) {
        mask.style.transition = MASK_TRANSITION;
      }

      const scheduleClear = () => {
        cleanupTimer = window.setTimeout(() => {
          wrapper.style.transition = '';
          if (mask) {
            mask.style.transition = '';
          }
        }, 280);
      };

      if (useSheet) {
        const vh = window.innerHeight || 844;
        if (hasSnaps) {
          const halfPx = Math.round(vh * snapHalf!);
          const fullPx = Math.round(vh * snapFull!);
          if (detentRef.current === 'full') {
            if (dy > startHeight * 0.45 || (vy > 0.65 && dy > 110)) {
              clearInlineStyles(wrapper, mask);
              onCloseRef.current?.(event as unknown as React.MouseEvent | React.KeyboardEvent);
              return;
            }
            if (dy > 70 || vy > 0.35) {
              setDetent('half');
              detentRef.current = 'half';
              wrapper.style.height = `${halfPx}px`;
              wrapper.style.transform = 'translate3d(0, 0, 0)';
              if (mask) {
                mask.style.opacity = '';
              }
              scheduleClear();
              return;
            }
            wrapper.style.height = `${fullPx}px`;
            wrapper.style.transform = 'translate3d(0, 0, 0)';
            if (mask) {
              mask.style.opacity = '';
            }
            scheduleClear();
            return;
          }

          // From 'half'
          if (dy < -55 || vy < -0.35) {
            setDetent('full');
            detentRef.current = 'full';
            wrapper.style.height = `${fullPx}px`;
            wrapper.style.transform = 'translate3d(0, 0, 0)';
            if (mask) {
              mask.style.opacity = '';
            }
            scheduleClear();
            return;
          }
          if (dy > 75 || vy > 0.4) {
            clearInlineStyles(wrapper, mask);
            onCloseRef.current?.(event as unknown as React.MouseEvent | React.KeyboardEvent);
            return;
          }
          wrapper.style.height = `${halfPx}px`;
          wrapper.style.transform = 'translate3d(0, 0, 0)';
          if (mask) {
            mask.style.opacity = '';
          }
          scheduleClear();
          return;
        }

        // Single-detent bottom sheet
        if (dy > 75 || vy > 0.4) {
          clearInlineStyles(wrapper, mask);
          onCloseRef.current?.(event as unknown as React.MouseEvent | React.KeyboardEvent);
          return;
        }
        wrapper.style.transform = 'translate3d(0, 0, 0)';
        if (mask) {
          mask.style.opacity = '';
        }
        scheduleClear();
        return;
      }

      if (isLeftSwipeDrawer) {
        if (dx < -75 || vx < -0.45) {
          clearInlineStyles(wrapper, mask);
          onCloseRef.current?.(event as unknown as React.MouseEvent | React.KeyboardEvent);
          return;
        }
        wrapper.style.transform = 'translate3d(0, 0, 0)';
        if (mask) {
          mask.style.opacity = '';
        }
        scheduleClear();
      }
    };

    wrapper.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointermove', handlePointerMove, { passive: false });
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);

    return () => {
      if (cleanupTimer !== undefined) {
        window.clearTimeout(cleanupTimer);
      }
      wrapper.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };
  }, [open, bodyNode, enableGestures, useSheet, isLeftSwipeDrawer, hasSnaps, snapHalf, snapFull, clearInlineStyles]);

  const handleGrabClick = React.useCallback(() => {
    if (suppressHandleClickRef.current) {
      suppressHandleClickRef.current = false;
      return;
    }
    if (hasSnaps) {
      const next = detentRef.current === 'full' ? 'half' : 'full';
      setDetent(next);
      detentRef.current = next;
    } else {
      onCloseRef.current?.({} as React.MouseEvent);
    }
  }, [hasSnaps]);

  const showGrabHandle = useSheet && draggable;
  const grabHandleLabel = hasSnaps
    ? (detent === 'full' ? messages.drawer.collapseSheet : messages.drawer.expandSheet)
    : messages.drawer.dismissSheet;
  const grabHandleDetent = hasSnaps ? detent : 'auto';

  const computedHeight = useSheet
    ? (hasSnaps
      ? `${Math.round((detent === 'full' ? snapFull! : snapHalf!) * 100)}dvh`
      : (height ?? 'auto'))
    : height;

  const shouldSuppressAutoLabelledBy = Boolean(ariaLabel) && !ariaLabelledby;
  const resolvedDrawerRender = React.useMemo<AntDrawerProps['drawerRender']>(() => {
    if (!shouldSuppressAutoLabelledBy && !showGrabHandle) {
      return drawerRender;
    }
    return (node) => {
      let nextNode = node;
      if (React.isValidElement<{ children?: React.ReactNode; 'aria-labelledby'?: string }>(nextNode)) {
        const extraProps: { children?: React.ReactNode; 'aria-labelledby'?: string } = {};
        if (shouldSuppressAutoLabelledBy) {
          extraProps['aria-labelledby'] = undefined;
        }
        if (showGrabHandle) {
          extraProps.children = (
            <>
              <button
                key="ui-drawer-grab-handle"
                ref={handleRef}
                type="button"
                className={styles.grabHandleZone}
                data-testid="ui-drawer-handle"
                data-sheet-detent={grabHandleDetent}
                aria-label={grabHandleLabel}
                onClick={handleGrabClick}
              >
                <span className={styles.grabHandlePill} aria-hidden="true" />
              </button>
              {nextNode.props.children}
            </>
          );
        }
        nextNode = React.cloneElement(nextNode, extraProps);
      }
      return drawerRender ? drawerRender(nextNode) : nextNode;
    };
  }, [shouldSuppressAutoLabelledBy, showGrabHandle, grabHandleDetent, grabHandleLabel, handleGrabClick, drawerRender]);

  return (
    <AntDrawer
      {...props}
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledby}
      drawerRender={resolvedDrawerRender}
      open={open}
      onClose={onClose}
      title={title}
      placement={useSheet ? 'bottom' : placement}
      height={computedHeight}
      width={useSheet ? undefined : width}
      zIndex={zIndex}
      rootClassName={clsx(styles.drawerRoot, useSheet && styles.sheetRoot, rootClassName)}
      className={clsx(styles.drawer, useSheet && styles.sheet, useSheet && draggable && styles.sheetDraggable, className)}
      classNames={useSheet ? {
        ...drawerClassNames,
        wrapper: clsx(styles.sheetWrapper, drawerClassNames?.wrapper),
      } : drawerClassNames}
      styles={useSheet || contentWrapperStyle ? {
        ...drawerStyles,
        wrapper: {
          ...(useSheet ? { maxHeight: SHEET_MAX_HEIGHT } : undefined),
          ...drawerStyles?.wrapper,
          ...contentWrapperStyle,
        },
      } : drawerStyles}
    >
      <div ref={setBodyNode} className={styles.gestureBody}>
        {children}
      </div>
    </AntDrawer>
  );
}
