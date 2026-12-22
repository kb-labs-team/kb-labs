/**
 * UISplitLayout component - Responsive master-detail layout
 *
 * Renders a two-column split pane on desktop and collapses the sidebar into
 * a UIDrawer on narrow viewports so pages and plugins never squeeze content.
 */

import * as React from 'react';
import { breakpoints } from '@kb-labs/studio-ui-core';
import { UIButton } from '../core/UIButton';
import { UIIcon } from '../core/UIIcon';
import { UIDrawer } from '../overlay/UIDrawer';
import { useUiKitMediaQuery } from '../internal/use-media-query';
import styles from './UISplitLayout.module.css';

export interface UISplitLayoutProps {
  /** Navigation or master list rendered in the left pane (or drawer on narrow screens) */
  sidebar: React.ReactNode;
  /** Primary detail or workspace content */
  children: React.ReactNode;
  /** Desktop sidebar width in CSS pixels */
  sidebarWidth?: number;
  /** Accessible title shown in the narrow-screen drawer header */
  sidebarTitle?: string;
  /** Controlled open state for the narrow-screen drawer */
  sidebarOpen?: boolean;
  /** Callback when the narrow-screen drawer open state changes */
  onSidebarOpenChange?: (open: boolean) => void;
  /** Viewport breakpoint below which the sidebar collapses into a drawer */
  breakpoint?: 'md' | 'lg';
  /** Label for the narrow-screen button that opens the sidebar drawer */
  triggerLabel?: string;
  /** Optional className */
  className?: string;
}

export function UISplitLayout({
  sidebar,
  children,
  sidebarWidth = 280,
  sidebarTitle = 'Navigation',
  sidebarOpen,
  onSidebarOpenChange,
  breakpoint = 'md',
  triggerLabel,
  className,
}: UISplitLayoutProps) {
  const query = `(max-width: ${breakpoints[breakpoint] - 1}px)`;
  const isNarrow = useUiKitMediaQuery(query, false);
  const [internalOpen, setInternalOpen] = React.useState(false);

  const open = sidebarOpen !== undefined ? sidebarOpen : internalOpen;
  const setOpen = React.useCallback(
    (next: boolean) => {
      if (sidebarOpen === undefined) {
        setInternalOpen(next);
      }
      onSidebarOpenChange?.(next);
    },
    [onSidebarOpenChange, sidebarOpen],
  );

  if (isNarrow) {
    return (
      <div className={[styles.narrowRoot, className].filter(Boolean).join(' ')}>
        <div className={styles.narrowBar}>
          <UIButton
            variant="default"
            size="small"
            icon={<UIIcon name="MenuUnfoldOutlined" />}
            onClick={() => setOpen(true)}
            className={styles.trigger}
            aria-label={triggerLabel ?? sidebarTitle}
          >
            {triggerLabel ?? sidebarTitle}
          </UIButton>
        </div>
        <div className={styles.main}>{children}</div>
        <UIDrawer
          title={sidebarTitle}
          placement="left"
          open={open}
          onClose={() => setOpen(false)}
          width={Math.min(sidebarWidth + 40, 340)}
        >
          {sidebar}
        </UIDrawer>
      </div>
    );
  }

  return (
    <div
      className={[styles.root, className].filter(Boolean).join(' ')}
      style={{ '--ui-split-sidebar-width': `${sidebarWidth}px` } as React.CSSProperties}
    >
      <aside className={styles.sidebar} aria-label={sidebarTitle}>
        {sidebar}
      </aside>
      <div className={styles.main}>{children}</div>
    </div>
  );
}
