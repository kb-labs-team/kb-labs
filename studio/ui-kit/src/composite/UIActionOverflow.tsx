/**
 * UIActionOverflow component - Responsive action bar
 *
 * Displays primary action plus inline secondary buttons on desktop, and collapses
 * secondary actions into an accessible "More actions" menu on narrow viewports.
 */

import * as React from 'react';
import { breakpoints } from '@kb-labs/studio-ui-core';
import { UIButton } from '../core/UIButton';
import { UIIcon } from '../core/UIIcon';
import { UIDropdown } from '../navigation/UIDropdown';
import { useUiKitMediaQuery } from '../internal/use-media-query';
import { useUIKitLocale } from '../i18n/locale-context';

export interface UIActionOverflowItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  onClick: () => void;
  danger?: boolean;
  disabled?: boolean;
}

export interface UIActionOverflowProps {
  /** Primary action kept visible on all viewports */
  primary?: React.ReactNode;
  /** Secondary actions shown inline on desktop or inside a menu below collapseBelow */
  items: readonly UIActionOverflowItem[];
  /** Breakpoint below which secondary actions collapse into a dropdown */
  collapseBelow?: 'sm' | 'md';
  /** Accessible label for the overflow trigger button */
  menuLabel?: string;
  /** Optional className */
  className?: string;
}

export function UIActionOverflow({
  primary,
  items,
  collapseBelow = 'md',
  menuLabel,
  className,
}: UIActionOverflowProps) {
  const { messages } = useUIKitLocale();
  const query = `(max-width: ${breakpoints[collapseBelow] - 1}px)`;
  const isCollapsed = useUiKitMediaQuery(query, false);

  return (
    <div
      className={className}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
    >
      {primary}
      {isCollapsed && items.length > 0 ? (
        <UIDropdown
          trigger={['click']}
          menu={{
            items: items.map((item) => ({
              key: item.key,
              label: item.label,
              icon: item.icon,
              danger: item.danger,
              disabled: item.disabled,
              onClick: item.onClick,
            })),
          }}
        >
          <UIButton
            variant="default"
            aria-label={menuLabel ?? messages.actionOverflow.more}
            icon={<UIIcon name="MoreOutlined" />}
          />
        </UIDropdown>
      ) : (
        items.map((item) => (
          <UIButton
            key={item.key}
            variant="default"
            danger={item.danger}
            disabled={item.disabled}
            icon={item.icon}
            onClick={item.onClick}
          >
            {item.label}
          </UIButton>
        ))
      )}
    </div>
  );
}
