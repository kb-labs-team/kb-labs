/**
 * UIFullscreenContainer — Viewport focus/fullscreen wrapper
 *
 * Elevates an editor or canvas subtree above the Studio TopBar and sidebar
 * (while staying strictly below overlay/modal/popover layers), sets
 * `data-fullscreen="true"` so Studio's shell releases `isolation: isolate`,
 * and locks `document.body.style.overflow` while active.
 */

import * as React from 'react';
import clsx from 'clsx';
import styles from './UIFullscreenContainer.module.css';

export interface UIFullscreenContainerProps {
  /** Whether fullscreen mode is currently active */
  fullscreen: boolean;
  /** Content rendered inside the container */
  children: React.ReactNode;
  /** Additional CSS class */
  className?: string;
  /** Optional data-testid */
  testId?: string;
  /** Additional inline styles */
  style?: React.CSSProperties;
}

export function UIFullscreenContainer({
  fullscreen,
  children,
  className,
  testId,
  style,
}: UIFullscreenContainerProps) {
  React.useEffect(() => {
    if (!fullscreen || typeof document === 'undefined') {
      return;
    }
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [fullscreen]);

  return (
    <div
      className={clsx(styles.root, fullscreen && styles.fullscreen, className)}
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-testid={testId}
      style={style}
    >
      {children}
    </div>
  );
}
