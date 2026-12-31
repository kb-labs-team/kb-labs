/**
 * UIFilterBar component - Responsive filter toolbar
 *
 * Shows search, primary filters, secondary filters, and actions inline on desktop.
 * Below 768px collapses secondary filters into a bottom drawer so mobile toolbars
 * stay compact and touch-friendly.
 */

import * as React from 'react';
import { MEDIA_QUERIES } from '@kb-labs/studio-ui-core';
import { UIButton } from '../core/UIButton';
import { UIIcon } from '../core/UIIcon';
import { UIDrawer } from '../overlay/UIDrawer';
import { useUiKitMediaQuery } from '../internal/use-media-query';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UIFilterBar.module.css';

export interface UIFilterBarProps {
  /** Primary search input */
  search?: React.ReactNode;
  /** High-frequency filters kept visible on all viewports */
  primary?: React.ReactNode;
  /** Secondary filters moved into a bottom sheet on mobile */
  secondary?: React.ReactNode;
  /** Optional inline summary/count shown before actions (e.g. tabular-nums result count) */
  meta?: React.ReactNode;
  /** Right-aligned toolbar actions */
  actions?: React.ReactNode;
  /** Active count shown on the mobile Filters button */
  activeFilterCount?: number;
  /** Title for the mobile filters sheet */
  drawerTitle?: string;
  /** Optional reset handler rendered inside the mobile filters sheet (and on desktop when showDesktopReset is true) */
  onReset?: () => void;
  /** Render the reset button inline on desktop when activeFilterCount > 0 */
  showDesktopReset?: boolean;
  /** Optional className */
  className?: string;
}

export function UIFilterBar({
  search,
  primary,
  secondary,
  meta,
  actions,
  activeFilterCount = 0,
  drawerTitle,
  onReset,
  showDesktopReset = false,
  className,
}: UIFilterBarProps) {
  const { messages } = useUIKitLocale();
  const isMobile = useUiKitMediaQuery(MEDIA_QUERIES.mobile, false);
  const [open, setOpen] = React.useState(false);

  if (isMobile) {
    const filterLabel = activeFilterCount > 0 ? messages.filters.count(activeFilterCount) : messages.filters.title;
    return (
      <div className={[styles.mobileRoot, className].filter(Boolean).join(' ')}>
        {(search || secondary) && (
          <div className={styles.mobileRow}>
            {search && <div className={styles.mobileSearch}>{search}</div>}
            {secondary && (
              <UIButton
                variant="default"
                icon={<UIIcon name="FilterOutlined" />}
                onClick={() => setOpen(true)}
                className={styles.mobileFiltersButton}
                aria-label={filterLabel}
              >
                <span>{messages.filters.title}</span>
                {activeFilterCount > 0 && (
                  <span className={styles.countPill} aria-hidden="true">
                    {activeFilterCount}
                  </span>
                )}
              </UIButton>
            )}
          </div>
        )}
        {(primary || meta || actions) && (
          <div className={styles.group}>
            {primary}
            {(meta || actions) && (
              <div className={styles.actions}>
                {meta && <span className={styles.meta}>{meta}</span>}
                {actions}
              </div>
            )}
          </div>
        )}
        {secondary && (
          <UIDrawer
            title={drawerTitle ?? messages.filters.title}
            placement="bottom"
            height="auto"
            open={open}
            onClose={() => setOpen(false)}
            mobileBottomSheet
            footer={
              <div className={styles.drawerFooter}>
                {onReset && (
                  <UIButton variant="default" onClick={onReset}>
                    {messages.filters.reset}
                  </UIButton>
                )}
                <UIButton variant="primary" onClick={() => setOpen(false)}>
                  {messages.filters.done}
                </UIButton>
              </div>
            }
          >
            <div className={styles.drawerBody}>{secondary}</div>
          </UIDrawer>
        )}
      </div>
    );
  }

  return (
    <div className={[styles.root, className].filter(Boolean).join(' ')}>
      {search && <div className={styles.search}>{search}</div>}
      {primary && <div className={styles.group}>{primary}</div>}
      {secondary && <div className={styles.group}>{secondary}</div>}
      {showDesktopReset && onReset && activeFilterCount > 0 && (
        <UIButton variant="text" size="small" onClick={onReset} className={styles.desktopReset}>
          {messages.filters.reset}
        </UIButton>
      )}
      {(meta || actions) && (
        <div className={styles.actions}>
          {meta && <span className={styles.meta}>{meta}</span>}
          {actions}
        </div>
      )}
    </div>
  );
}
