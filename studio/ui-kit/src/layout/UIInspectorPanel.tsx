/**
 * UIInspectorPanel — Docked, drag-resizable editor side panel with sticky
 * header, breadcrumb back navigation, sticky tabs, and scrollable body.
 *
 * Follows Linear / Figma craft: calm monochrome surface, crisp hairlines,
 * inner-edge resize handle (double-click resets width), optional persistence.
 */

import * as React from 'react';
import clsx from 'clsx';
import styles from './UIInspectorPanel.module.css';

export interface UIInspectorPanelProps {
  /** Controls visibility on desktop viewports */
  open: boolean;
  /** Which edge of the workspace the panel docks to */
  side?: 'left' | 'right';
  /** Controlled panel width in px */
  width?: number;
  /** Called whenever the user resizes or resets panel width */
  onWidthChange?: (width: number) => void;
  /** Default panel width in px */
  defaultWidth?: number;
  /** Minimum resize width in px */
  minWidth?: number;
  /** Maximum resize width in px */
  maxWidth?: number;
  /** Optional localStorage key to remember resized width */
  storageKey?: string;
  /** Sticky header title */
  title: React.ReactNode;
  /** Optional compact monospace/muted subtitle under the title */
  subtitle?: React.ReactNode;
  /** Optional leading icon badge next to the title */
  icon?: React.ReactNode;
  /** Optional breadcrumb back link shown above the title */
  backLabel?: string;
  onBack?: () => void;
  /** Optional icon actions rendered in the header before the close button */
  headerActions?: React.ReactNode;
  /** Close handler rendered as an × button in the sticky header */
  onClose?: () => void;
  /** Accessible label for the close button */
  closeLabel?: string;
  /** Accessible label for the resize separator handle */
  resizeHandleLabel?: string;
  /** Optional tooltip for the resize handle (e.g. double-click reset hint) */
  resetWidthLabel?: string;
  /** Optional sticky tab bar rendered immediately below the header */
  tabs?: React.ReactNode;
  /** Optional sticky footer bar */
  footer?: React.ReactNode;
  /** Controls drawer visibility below 768px */
  mobileOpen?: boolean;
  ariaLabel?: string;
  testId?: string;
  className?: string;
  children: React.ReactNode;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function readStoredWidth(
  storageKey: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!storageKey || typeof window === 'undefined') {
    return clamp(fallback, min, max);
  }
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) {
      return clamp(fallback, min, max);
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clamp(parsed, min, max) : clamp(fallback, min, max);
  } catch {
    return clamp(fallback, min, max);
  }
}

function BackArrowGlyph() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M9.5 3.5L5 8l4.5 4.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 4l8 8M12 4l-8 8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function UIInspectorPanel({
  open,
  side = 'right',
  width: controlledWidth,
  onWidthChange,
  defaultWidth = 348,
  minWidth = 300,
  maxWidth = 540,
  storageKey,
  title,
  subtitle,
  icon,
  backLabel,
  onBack,
  headerActions,
  onClose,
  closeLabel = 'Close',
  resizeHandleLabel = 'Resize panel',
  resetWidthLabel,
  tabs,
  footer,
  mobileOpen = false,
  ariaLabel,
  testId,
  className,
  children,
}: UIInspectorPanelProps) {
  const [internalWidth, setInternalWidth] = React.useState<number>(() =>
    readStoredWidth(storageKey, defaultWidth, minWidth, maxWidth),
  );
  const isControlled = controlledWidth !== undefined;
  const [dragging, setDragging] = React.useState(false);
  const cleanupDragRef = React.useRef<(() => void) | null>(null);
  const activePointerIdRef = React.useRef<number | null>(null);
  const clampedWidth = clamp(isControlled ? controlledWidth : internalWidth, minWidth, maxWidth);

  React.useEffect(() => {
    return () => {
      cleanupDragRef.current?.();
    };
  }, []);

  const persistWidth = React.useCallback(
    (next: number) => {
      if (!storageKey || typeof window === 'undefined') {
        return;
      }
      try {
        window.localStorage.setItem(storageKey, String(next));
      } catch {
        // Storage quota / private mode
      }
    },
    [storageKey],
  );

  const updateWidth = React.useCallback(
    (next: number, persist: boolean) => {
      if (!isControlled) {
        setInternalWidth(next);
      }
      onWidthChange?.(next);
      if (persist) {
        persistWidth(next);
      }
    },
    [isControlled, onWidthChange, persistWidth],
  );

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerIdRef.current !== null) {
      return;
    }
    event.preventDefault();
    cleanupDragRef.current?.();

    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const activePointerId = typeof pointerId === 'number' ? pointerId : null;
    activePointerIdRef.current = activePointerId;
    const startX = event.clientX;
    const startWidth = clampedWidth;
    let finished = false;
    setDragging(true);

    if (typeof pointerId === 'number' && typeof handle.setPointerCapture === 'function') {
      try {
        handle.setPointerCapture(pointerId);
      } catch {
        // Ignore synthetic / unsupported pointer capture errors
      }
    }

    const computeWidth = (clientX: number) => {
      const delta = side === 'right' ? startX - clientX : clientX - startX;
      return clamp(startWidth + delta, minWidth, maxWidth);
    };

    const cleanup = (skipState = false) => {
      if (finished) {
        return;
      }
      finished = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      handle.removeEventListener('lostpointercapture', onLostCapture);
      if (
        typeof pointerId === 'number' &&
        typeof handle.releasePointerCapture === 'function' &&
        (typeof handle.hasPointerCapture !== 'function' || handle.hasPointerCapture(pointerId))
      ) {
        try {
          handle.releasePointerCapture(pointerId);
        } catch {
          // Ignore if capture was already released
        }
      }
      activePointerIdRef.current = null;
      cleanupDragRef.current = null;
      if (!skipState) {
        setDragging(false);
      }
    };

    const isActivePointer = (targetEvent: PointerEvent) =>
      activePointerId === null || targetEvent.pointerId === activePointerId;

    const onMove = (moveEvent: PointerEvent) => {
      if (!isActivePointer(moveEvent)) {
        return;
      }
      updateWidth(computeWidth(moveEvent.clientX), false);
    };

    const onUp = (upEvent: PointerEvent) => {
      if (!isActivePointer(upEvent)) {
        return;
      }
      const finalWidth = computeWidth(upEvent.clientX);
      updateWidth(finalWidth, true);
      cleanup();
    };

    const onCancel = (cancelEvent: PointerEvent) => {
      if (!isActivePointer(cancelEvent)) {
        return;
      }
      cleanup();
    };

    const onLostCapture = (captureEvent: PointerEvent) => {
      if (!isActivePointer(captureEvent)) {
        return;
      }
      cleanup();
    };

    cleanupDragRef.current = () => cleanup(true);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    handle.addEventListener('lostpointercapture', onLostCapture);
  };

  const handleDoubleClick = () => {
    const reset = clamp(defaultWidth, minWidth, maxWidth);
    updateWidth(reset, true);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    let next: number | null = null;

    if (event.key === 'ArrowLeft') {
      next = clamp(clampedWidth + (side === 'right' ? step : -step), minWidth, maxWidth);
    } else if (event.key === 'ArrowRight') {
      next = clamp(clampedWidth + (side === 'right' ? -step : step), minWidth, maxWidth);
    } else if (event.key === 'Home') {
      next = clamp(minWidth, minWidth, maxWidth);
    } else if (event.key === 'End') {
      next = clamp(maxWidth, minWidth, maxWidth);
    }

    if (next === null) {
      return;
    }

    event.preventDefault();
    updateWidth(next, true);
  };

  return (
    <aside
      aria-label={ariaLabel}
      data-testid={testId}
      data-inspector-side={side}
      data-open={open ? 'true' : 'false'}
      data-mobile-open={mobileOpen ? 'true' : 'false'}
      style={{ width: clampedWidth }}
      className={clsx(
        styles.panel,
        side === 'left' ? styles.sideLeft : styles.sideRight,
        !open && styles.closedDesktop,
        !mobileOpen && styles.closedMobile,
        mobileOpen && styles.mobileOpen,
        className,
      )}
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={resizeHandleLabel}
        aria-valuenow={clampedWidth}
        aria-valuemin={minWidth}
        aria-valuemax={maxWidth}
        title={resetWidthLabel}
        data-testid={testId ? `${testId}-resize-handle` : undefined}
        className={clsx(styles.resizeHandle, dragging && styles.resizeHandleActive)}
        onPointerDown={handlePointerDown}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
      />

      <div className={styles.header}>
        {backLabel && onBack && (
          <button
            type="button"
            className={styles.backLink}
            onClick={onBack}
            data-testid={testId ? `${testId}-back-btn` : undefined}
          >
            <BackArrowGlyph />
            <span>{backLabel}</span>
          </button>
        )}

        <div className={styles.headerRow}>
          <div className={styles.headerIdentity}>
            {icon && <span className={styles.headerIcon}>{icon}</span>}
            <div className={styles.headerText}>
              <div className={styles.title}>{title}</div>
              {subtitle && <div className={styles.subtitle}>{subtitle}</div>}
            </div>
          </div>

          <div className={styles.headerActions}>
            {headerActions}
            {onClose && (
              <button
                type="button"
                className={styles.closeBtn}
                aria-label={closeLabel}
                title={closeLabel}
                onClick={onClose}
                data-testid={testId ? `${testId}-close-btn` : undefined}
              >
                <CloseGlyph />
              </button>
            )}
          </div>
        </div>
      </div>

      {tabs && <div className={styles.tabsBar}>{tabs}</div>}

      <div className={styles.body}>{children}</div>

      {footer && <div className={styles.footer}>{footer}</div>}
    </aside>
  );
}
