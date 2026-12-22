import * as React from 'react';

export interface UseKeyboardListOptions {
  count: number;
  initialIndex?: number;
  loop?: boolean;
  vimKeys?: boolean;
  enabled?: boolean;
  onSelect?: (index: number) => void;
  onEscape?: () => void;
}

export interface KeyboardListItemProps {
  tabIndex: number;
  'data-active': 'true' | undefined;
  'aria-selected': boolean;
  onFocus: () => void;
  onMouseEnter: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

/**
 * Roving-focus / active-index keyboard navigation for lists, feeds, and tables.
 */
export function useKeyboardList({
  count,
  initialIndex = -1,
  loop = true,
  vimKeys = false,
  enabled = true,
  onSelect,
  onEscape,
}: UseKeyboardListOptions) {
  const [activeIndex, setActiveIndex] = React.useState(initialIndex);

  React.useEffect(() => {
    if (count === 0) {
      setActiveIndex(-1);
    } else if (activeIndex >= count) {
      setActiveIndex(count - 1);
    }
  }, [count, activeIndex]);

  const onKeyDown = React.useCallback(
    (event: React.KeyboardEvent) => {
      if (!enabled || event.defaultPrevented || isEditableTarget(event.target)) {
        return;
      }

      if (event.key === 'Escape') {
        if (onEscape) {
          event.preventDefault();
          onEscape();
        }
        return;
      }

      if (count <= 0) {
        return;
      }

      const moveNext = event.key === 'ArrowDown' || (vimKeys && !event.metaKey && !event.ctrlKey && !event.altKey && event.code === 'KeyJ');
      const movePrev = event.key === 'ArrowUp' || (vimKeys && !event.metaKey && !event.ctrlKey && !event.altKey && event.code === 'KeyK');

      if (moveNext) {
        event.preventDefault();
        setActiveIndex((prev) => {
          if (prev < 0) { return 0; }
          if (prev + 1 < count) { return prev + 1; }
          return loop ? 0 : count - 1;
        });
        return;
      }

      if (movePrev) {
        event.preventDefault();
        setActiveIndex((prev) => {
          if (prev < 0) { return count - 1; }
          if (prev - 1 >= 0) { return prev - 1; }
          return loop ? count - 1 : 0;
        });
        return;
      }

      if (event.key === 'Home') {
        event.preventDefault();
        setActiveIndex(0);
        return;
      }

      if (event.key === 'End') {
        event.preventDefault();
        setActiveIndex(count - 1);
        return;
      }

      if ((event.key === 'Enter' || event.key === ' ') && activeIndex >= 0 && activeIndex < count && onSelect) {
        event.preventDefault();
        onSelect(activeIndex);
      }
    },
    [enabled, count, vimKeys, loop, activeIndex, onSelect, onEscape],
  );

  const getItemProps = React.useCallback(
    (index: number): KeyboardListItemProps => ({
      tabIndex: activeIndex === index || (activeIndex < 0 && index === 0) ? 0 : -1,
      'data-active': activeIndex === index ? 'true' : undefined,
      'aria-selected': activeIndex === index,
      onFocus: () => setActiveIndex(index),
      onMouseEnter: () => setActiveIndex(index),
    }),
    [activeIndex],
  );

  return { activeIndex, setActiveIndex, onKeyDown, getItemProps };
}
