/**
 * UIActionBar — Adaptive grouped action toolbar
 *
 * Provides shared button variants, hairline dividers between visible groups,
 * consistent hover/active/focus craft, floating portal popovers, and
 * ResizeObserver-driven automatic overflow into a unified "⋯" menu so controls
 * never wrap onto two lines or clip inside tight containers.
 */

import * as React from 'react';
import { createPortal } from 'react-dom';
import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react-dom';
import clsx from 'clsx';
import { UITooltip } from '../overlay/UITooltip';
import { useUIKitLocale } from '../i18n/locale-context';
import styles from './UIActionBar.module.css';

export type UIActionBarVariant = 'subtle' | 'default' | 'primary' | 'danger';
export type UIActionBarSize = 'sm' | 'md' | 'lg';
export type UIActionBarAppearance = 'bare' | 'surface';

export interface UIActionBarItem {
  /** Stable unique identifier across all groups */
  id: string;
  /** Accessible name, overflow menu label, and default tooltip */
  label: string;
  /** Optional compact inline label (falls back to label) */
  shortLabel?: string;
  /** Optional leading icon */
  icon?: React.ReactNode;
  /** Render icon-only inline; full label appears in tooltip and overflow menu */
  iconOnly?: boolean;
  /** Tooltip override */
  tooltip?: string;
  /** Keyboard shortcut hint (e.g. "⌘K") */
  shortcut?: string;
  /** Visual style variant */
  variant?: UIActionBarVariant;
  /** Toggle or active state */
  active?: boolean;
  /** Optional compact badge (e.g. unread/proposal count) */
  badge?: React.ReactNode;
  /** Disabled state */
  disabled?: boolean;
  /** Omit item completely when true */
  hidden?: boolean;
  /** Click handler for non-popover actions */
  onClick?: () => void;
  /** Optional custom popover panel content (supports render function with close helper) */
  popoverContent?: React.ReactNode | ((helpers: { close: () => void }) => React.ReactNode);
  /** Accessible label for the popover dialog */
  popoverAriaLabel?: string;
  /** Collapse priority; lower numbers move into overflow first (default: 0) */
  priority?: number;
  /** Never collapse into the overflow menu */
  pin?: boolean;
  /** Always render inside the overflow menu */
  overflowOnly?: boolean;
  /** Optional data-testid forwarded to the inline or overflow button */
  testId?: string;
}

export interface UIActionBarGroup {
  id: string;
  /** Optional group heading shown inside the overflow menu */
  label?: string;
  items: readonly UIActionBarItem[];
}

export interface UIActionBarProps {
  /** Ordered tool groups separated by hairline dividers when adjacent groups are visible */
  groups: readonly UIActionBarGroup[];
  /** Control height & density scale */
  size?: UIActionBarSize;
  /** Optional subtle container surface */
  appearance?: UIActionBarAppearance;
  /** Horizontal alignment inside available container width */
  align?: 'start' | 'end';
  /** Accessible toolbar label */
  ariaLabel?: string;
  /** Accessible label for the overflow trigger button */
  overflowLabel?: string;
  /** Optional data-testid for the overflow trigger button */
  overflowTestId?: string;
  /** Optional data-testid for the root toolbar */
  testId?: string;
  /** Additional CSS class */
  className?: string;
}

const ITEM_GAP_PX = 4;
const DIVIDER_EXTRA_MARGIN_PX = 8; // margin: 0 4px on .divider
const GROUP_EDGE_GAP_PX = ITEM_GAP_PX;

function MoreHorizontalGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="3.2" cy="8" r="1.25" fill="currentColor" />
      <circle cx="8" cy="8" r="1.25" fill="currentColor" />
      <circle cx="12.8" cy="8" r="1.25" fill="currentColor" />
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.2 8.4L6.4 11.6L12.8 4.8"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronGlyph({ expanded }: { expanded: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{
        transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
        transition: 'transform 140ms ease-out',
      }}
    >
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) {
    return false;
  }
  for (const value of a) {
    if (!b.has(value)) {
      return false;
    }
  }
  return true;
}

function formatTooltip(item: UIActionBarItem): string | undefined {
  const base = item.tooltip ?? (item.iconOnly || item.shortcut ? item.label : undefined);
  if (!base) {
    return undefined;
  }
  if (item.shortcut && !base.includes(item.shortcut)) {
    return `${base} (${item.shortcut})`;
  }
  return base;
}

function stripTestIds(node: React.ReactNode): React.ReactNode {
  if (!React.isValidElement(node)) {
    return node;
  }
  const props = node.props as Record<string, unknown>;
  const hasTestId = 'data-testid' in props || 'id' in props;
  const nextChildren =
    'children' in props && props.children !== undefined
      ? React.Children.map(props.children as React.ReactNode, stripTestIds)
      : undefined;
  if (!hasTestId && nextChildren === undefined) {
    return node;
  }
  const nextProps: Record<string, unknown> = {};
  if ('data-testid' in props) {
    nextProps['data-testid'] = undefined;
  }
  if ('id' in props) {
    nextProps.id = undefined;
  }
  if (nextChildren !== undefined) {
    nextProps.children = nextChildren;
  }
  return React.cloneElement(node, nextProps);
}

const SIZE_CLASS: Record<UIActionBarSize, string> = {
  sm: styles.sizeSm ?? '',
  md: styles.sizeMd ?? '',
  lg: styles.sizeLg ?? '',
};

const VARIANT_CLASS: Record<UIActionBarVariant, string> = {
  subtle: styles.subtle ?? '',
  default: styles.default ?? '',
  primary: styles.primary ?? '',
  danger: styles.danger ?? '',
};

export function UIActionBar({
  groups,
  size = 'md',
  appearance = 'bare',
  align = 'end',
  ariaLabel,
  overflowLabel,
  overflowTestId,
  testId,
  className,
}: UIActionBarProps) {
  const { messages } = useUIKitLocale();
  const resolvedOverflowLabel = overflowLabel ?? messages.actionOverflow.more;

  const rootRef = React.useRef<HTMLDivElement>(null);
  const measureRef = React.useRef<HTMLDivElement>(null);
  const overflowBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const inlineBtnRefs = React.useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const floatingRef = React.useRef<HTMLDivElement | null>(null);

  const [collapsedIds, setCollapsedIds] = React.useState<Set<string>>(() => new Set());
  const [overflowOpen, setOverflowOpen] = React.useState(false);
  const [openPopoverId, setOpenPopoverId] = React.useState<string | null>(null);
  const [expandedOverflowId, setExpandedOverflowId] = React.useState<string | null>(null);

  const { refs, floatingStyles } = useFloating({
    open: overflowOpen || openPopoverId !== null,
    placement: 'bottom-end',
    middleware: [offset(6), flip({ padding: 8 }), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });

  const normalizedGroups = React.useMemo(
    () =>
      groups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => !item.hidden),
        }))
        .filter((group) => group.items.length > 0),
    [groups],
  );

  const hasOverflowOnly = React.useMemo(
    () => normalizedGroups.some((group) => group.items.some((item) => item.overflowOnly)),
    [normalizedGroups],
  );

  const layoutSignature = React.useMemo(
    () =>
      normalizedGroups
        .map((group) =>
          `${group.id}:${group.items
            .map((item) =>
              `${item.id}|${item.shortLabel ?? item.label}|${item.iconOnly ? 1 : 0}|${item.pin ? 1 : 0}|${item.overflowOnly ? 1 : 0}|${item.priority ?? 0}|${item.badge ? 1 : 0}|${item.variant ?? 'subtle'}`,
            )
            .join(',')}`,
        )
        .join(';'),
    [normalizedGroups],
  );

  const recalculate = React.useCallback(() => {
    const rootEl = rootRef.current;
    const measureEl = measureRef.current;
    if (!rootEl || !measureEl) {
      return;
    }

    const containerWidth = rootEl.clientWidth;
    if (containerWidth <= 0) {
      setCollapsedIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    const itemWidths = new Map<string, number>();
    let hasPositiveMeasurement = false;
    const measureNodes = measureEl.querySelectorAll<HTMLElement>('[data-measure-id]');
    measureNodes.forEach((node) => {
      const id = node.getAttribute('data-measure-id');
      if (!id) {
        return;
      }
      const w = Math.ceil(node.getBoundingClientRect().width || node.offsetWidth || 0);
      if (w > 0) {
        hasPositiveMeasurement = true;
      }
      itemWidths.set(id, w);
    });

    if (!hasPositiveMeasurement) {
      setCollapsedIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    const dividerNode = measureEl.querySelector<HTMLElement>('[data-measure-divider]');
    const overflowNode = measureEl.querySelector<HTMLElement>('[data-measure-overflow]');
    const dividerWidth =
      Math.ceil(dividerNode?.getBoundingClientRect().width || dividerNode?.offsetWidth || 1) +
      DIVIDER_EXTRA_MARGIN_PX;
    const overflowWidth = Math.ceil(
      overflowNode?.getBoundingClientRect().width || overflowNode?.offsetWidth || 30,
    );

    const eligibleGroups = normalizedGroups
      .map((group, groupIndex) => ({
        groupIndex,
        items: group.items
          .filter((item) => !item.overflowOnly)
          .map((item, itemIndex) => ({ item, groupIndex, itemIndex })),
      }))
      .filter((group) => group.items.length > 0);

    const collapsible = eligibleGroups
      .flatMap((group) => group.items)
      .filter((entry) => !entry.item.pin)
      .sort((a, b) => {
        const pa = a.item.priority ?? 0;
        const pb = b.item.priority ?? 0;
        if (pa !== pb) {
          return pa - pb;
        }
        if (a.groupIndex !== b.groupIndex) {
          return b.groupIndex - a.groupIndex;
        }
        return b.itemIndex - a.itemIndex;
      });

    const nextCollapsed = new Set<string>();

    const computeRequiredWidth = () => {
      let total = 0;
      let visibleGroupCount = 0;

      for (const group of eligibleGroups) {
        let groupWidth = 0;
        let visibleInGroup = 0;
        for (const entry of group.items) {
          if (nextCollapsed.has(entry.item.id)) {
            continue;
          }
          groupWidth += (itemWidths.get(entry.item.id) ?? 0);
          if (visibleInGroup > 0) {
            groupWidth += ITEM_GAP_PX;
          }
          visibleInGroup += 1;
        }
        if (visibleInGroup > 0) {
          if (visibleGroupCount > 0) {
            total += dividerWidth + GROUP_EDGE_GAP_PX * 2;
          }
          total += groupWidth;
          visibleGroupCount += 1;
        }
      }

      const needsOverflow = hasOverflowOnly || nextCollapsed.size > 0;
      if (needsOverflow) {
        if (visibleGroupCount > 0) {
          total += GROUP_EDGE_GAP_PX;
        }
        total += overflowWidth;
      }

      return total;
    };

    const horizontalBudget =
      appearance === 'surface' ? Math.max(0, containerWidth - 8) : containerWidth;

    let candidateIndex = 0;
    while (computeRequiredWidth() > horizontalBudget && candidateIndex < collapsible.length) {
      nextCollapsed.add(collapsible[candidateIndex]!.item.id);
      candidateIndex += 1;
    }

    setCollapsedIds((prev) => (setsEqual(prev, nextCollapsed) ? prev : nextCollapsed));
  }, [appearance, hasOverflowOnly, normalizedGroups]);

  React.useLayoutEffect(() => {
    recalculate();
  }, [layoutSignature, recalculate, size]);

  React.useEffect(() => {
    const rootEl = rootRef.current;
    if (!rootEl || typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      recalculate();
    });
    observer.observe(rootEl);
    return () => observer.disconnect();
  }, [recalculate]);

  const visibleGroups = React.useMemo(
    () =>
      normalizedGroups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => !item.overflowOnly && !collapsedIds.has(item.id)),
        }))
        .filter((group) => group.items.length > 0),
    [collapsedIds, normalizedGroups],
  );

  const overflowGroups = React.useMemo(
    () =>
      normalizedGroups
        .map((group) => ({
          ...group,
          items: group.items.filter((item) => item.overflowOnly || collapsedIds.has(item.id)),
        }))
        .filter((group) => group.items.length > 0),
    [collapsedIds, normalizedGroups],
  );

  const showOverflowTrigger = overflowGroups.length > 0;

  const hasActiveOverflowItem = React.useMemo(
    () => overflowGroups.some((group) => group.items.some((item) => Boolean(item.active))),
    [overflowGroups],
  );

  const activePopoverItem = React.useMemo(() => {
    if (!openPopoverId) {
      return null;
    }
    for (const group of visibleGroups) {
      for (const item of group.items) {
        if (item.id === openPopoverId && item.popoverContent !== undefined) {
          return item;
        }
      }
    }
    return null;
  }, [openPopoverId, visibleGroups]);

  // If the currently open popover item collapses into overflow during resize, close the inline popover cleanly.
  React.useEffect(() => {
    if (openPopoverId && !activePopoverItem) {
      setOpenPopoverId(null);
    }
  }, [activePopoverItem, openPopoverId]);

  React.useEffect(() => {
    if (overflowOpen && !showOverflowTrigger) {
      setOverflowOpen(false);
    }
  }, [overflowOpen, showOverflowTrigger]);

  // Attach floating reference to whichever trigger is currently open.
  React.useEffect(() => {
    if (activePopoverItem) {
      const btn = inlineBtnRefs.current.get(activePopoverItem.id) ?? null;
      refs.setReference(btn);
    } else if (overflowOpen) {
      refs.setReference(overflowBtnRef.current);
    }
  }, [activePopoverItem, overflowOpen, refs]);

  const closeAll = React.useCallback((restoreFocus = false) => {
    const returnTarget =
      openPopoverId
        ? inlineBtnRefs.current.get(openPopoverId) ?? null
        : overflowOpen
          ? overflowBtnRef.current
          : null;
    setOverflowOpen(false);
    setOpenPopoverId(null);
    setExpandedOverflowId(null);
    if (restoreFocus && returnTarget) {
      returnTarget.focus();
    }
  }, [openPopoverId, overflowOpen]);

  React.useEffect(() => {
    if (!overflowOpen && !activePopoverItem) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (floatingRef.current?.contains(target)) {
        return;
      }
      if (overflowOpen && overflowBtnRef.current?.contains(target)) {
        return;
      }
      if (activePopoverItem) {
        const trigger = inlineBtnRefs.current.get(activePopoverItem.id);
        if (trigger?.contains(target)) {
          return;
        }
      }
      closeAll(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeAll(true);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [activePopoverItem, closeAll, overflowOpen]);

  const renderMeasureClone = (item: UIActionBarItem) => {
    const variant = item.variant ?? 'subtle';
    return (
      <span
        data-measure-id={item.id}
        className={clsx(
          styles.item,
          VARIANT_CLASS[variant],
          item.iconOnly && styles.iconOnly,
        )}
      >
        {stripTestIds(item.icon)}
        {!item.iconOnly && (
          <span className={styles.itemLabel}>{item.shortLabel ?? item.label}</span>
        )}
        {item.badge && <span className={styles.badge}>{stripTestIds(item.badge)}</span>}
      </span>
    );
  };

  const renderInlineButton = (item: UIActionBarItem) => {
    const variant = item.variant ?? 'subtle';
    const isPopover = item.popoverContent !== undefined;
    const isPopoverOpen = isPopover && openPopoverId === item.id;
    const isActive = Boolean(item.active) || isPopoverOpen;
    const tooltipTitle = formatTooltip(item);

    const button = (
      <button
        ref={(node) => {
          if (node) {
            inlineBtnRefs.current.set(item.id, node);
          } else {
            inlineBtnRefs.current.delete(item.id);
          }
        }}
        type="button"
        className={clsx(
          styles.item,
          VARIANT_CLASS[variant],
          item.iconOnly && styles.iconOnly,
          isActive && styles.itemActive,
        )}
        disabled={item.disabled}
        aria-label={item.label}
        aria-pressed={!isPopover && item.active !== undefined ? Boolean(item.active) : undefined}
        aria-expanded={isPopover ? isPopoverOpen : undefined}
        aria-haspopup={isPopover ? 'dialog' : undefined}
        data-testid={item.testId}
        title={!item.disabled ? undefined : tooltipTitle}
        onClick={() => {
          if (isPopover) {
            setOverflowOpen(false);
            setExpandedOverflowId(null);
            setOpenPopoverId((prev) => (prev === item.id ? null : item.id));
          } else {
            closeAll(false);
            item.onClick?.();
          }
        }}
      >
        {item.icon}
        {!item.iconOnly && (
          <span className={styles.itemLabel}>{item.shortLabel ?? item.label}</span>
        )}
        {item.badge && <span className={styles.badge}>{item.badge}</span>}
      </button>
    );

    if (item.disabled || !tooltipTitle) {
      return button;
    }

    return (
      <UITooltip
        key={item.id}
        title={tooltipTitle}
        placement="bottom"
        mouseEnterDelay={0.35}
        open={isPopoverOpen ? false : undefined}
      >
        {button}
      </UITooltip>
    );
  };

  const renderFloatingContent = (
    content: UIActionBarItem['popoverContent'],
  ): React.ReactNode => {
    if (typeof content === 'function') {
      return content({ close: () => closeAll(true) });
    }
    return content ?? null;
  };

  const floatingPortal =
    typeof document !== 'undefined' && (activePopoverItem || (overflowOpen && showOverflowTrigger))
      ? createPortal(
          <div
            ref={(node) => {
              floatingRef.current = node;
              refs.setFloating(node);
            }}
            style={floatingStyles}
            className={clsx(styles.floatingPanel, overflowOpen && styles.overflowMenu)}
            role={activePopoverItem ? 'dialog' : 'menu'}
            aria-label={
              activePopoverItem
                ? activePopoverItem.popoverAriaLabel ?? activePopoverItem.label
                : resolvedOverflowLabel
            }
          >
            {activePopoverItem && activePopoverItem.popoverContent !== undefined
              ? renderFloatingContent(activePopoverItem.popoverContent)
              : overflowGroups.map((group, groupIndex) => (
                  <React.Fragment key={group.id}>
                    {groupIndex > 0 && <div className={styles.menuDivider} role="separator" />}
                    {group.label && <div className={styles.menuGroupLabel}>{group.label}</div>}
                    {group.items.map((item) => {
                      const hasPopover = item.popoverContent !== undefined;
                      const isExpanded = hasPopover && expandedOverflowId === item.id;
                      const isDanger = item.variant === 'danger';

                      return (
                        <React.Fragment key={item.id}>
                          <button
                            type="button"
                            role="menuitem"
                            className={clsx(
                              styles.menuItem,
                              (item.active || isExpanded) && styles.menuItemActive,
                              isDanger && styles.menuItemDanger,
                            )}
                            disabled={item.disabled}
                            aria-expanded={hasPopover ? isExpanded : undefined}
                            data-testid={item.testId}
                            onClick={() => {
                              if (hasPopover) {
                                setExpandedOverflowId((prev) =>
                                  prev === item.id ? null : item.id,
                                );
                                return;
                              }
                              closeAll(false);
                              item.onClick?.();
                            }}
                          >
                            {item.icon && <span className={styles.menuItemIcon}>{item.icon}</span>}
                            <span className={styles.menuItemLabel}>{item.label}</span>
                            <span className={styles.menuItemTrailing}>
                              {item.badge && <span className={styles.badge}>{item.badge}</span>}
                              {item.shortcut && (
                                <kbd className={styles.menuShortcut}>{item.shortcut}</kbd>
                              )}
                              {!hasPopover && item.active && (
                                <span className={styles.menuCheck} aria-hidden="true">
                                  <CheckGlyph />
                                </span>
                              )}
                              {hasPopover && <ChevronGlyph expanded={isExpanded} />}
                            </span>
                          </button>
                          {isExpanded && item.popoverContent !== undefined && (
                            <div className={styles.menuSubPanel}>
                              {renderFloatingContent(item.popoverContent)}
                            </div>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </React.Fragment>
                ))}
          </div>,
          document.body,
        )
      : null;

  return (
    <div
      ref={rootRef}
      role="toolbar"
      aria-label={ariaLabel}
      data-testid={testId}
      className={clsx(
        styles.root,
        SIZE_CLASS[size],
        align === 'start' ? styles.alignStart : styles.alignEnd,
        appearance === 'surface' && styles.surface,
        className,
      )}
    >
      {/* Hidden non-interactive measurement layer for deterministic ResizeObserver overflow calculation */}
      <div ref={measureRef} aria-hidden="true" className={styles.measureLayer}>
        {normalizedGroups.flatMap((group) =>
          group.items
            .filter((item) => !item.overflowOnly)
            .map((item) => (
              <React.Fragment key={item.id}>{renderMeasureClone(item)}</React.Fragment>
            )),
        )}
        <span data-measure-divider="" className={styles.divider} />
        <span
          data-measure-overflow=""
          className={clsx(styles.item, styles.subtle, styles.iconOnly)}
        >
          <MoreHorizontalGlyph />
        </span>
      </div>

      <div className={styles.track}>
        {visibleGroups.map((group, groupIndex) => (
          <React.Fragment key={group.id}>
            {groupIndex > 0 && (
              <span role="separator" aria-orientation="vertical" className={styles.divider} />
            )}
            <div className={styles.group} data-action-group={group.id}>
              {group.items.map((item) => (
                <React.Fragment key={item.id}>{renderInlineButton(item)}</React.Fragment>
              ))}
            </div>
          </React.Fragment>
        ))}

        {showOverflowTrigger && (
          <UITooltip
            title={resolvedOverflowLabel}
            placement="bottom"
            mouseEnterDelay={0.35}
            open={overflowOpen ? false : undefined}
          >
            <button
              ref={overflowBtnRef}
              type="button"
              className={clsx(
                styles.item,
                styles.subtle,
                styles.iconOnly,
                overflowOpen && styles.itemActive,
              )}
              aria-label={resolvedOverflowLabel}
              aria-expanded={overflowOpen}
              aria-haspopup="menu"
              data-testid={overflowTestId}
              onClick={() => {
                setOpenPopoverId(null);
                setOverflowOpen((prev) => {
                  const next = !prev;
                  if (!next) {
                    setExpandedOverflowId(null);
                  }
                  return next;
                });
              }}
            >
              <MoreHorizontalGlyph />
              {hasActiveOverflowItem && !overflowOpen && (
                <span className={styles.overflowDot} aria-hidden="true" />
              )}
            </button>
          </UITooltip>
        )}
      </div>

      {floatingPortal}
    </div>
  );
}
