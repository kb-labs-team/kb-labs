import { useEffect, useRef, useState, type RefObject } from 'react';
import { resolveContainerTier, type ContainerBreakpointKey } from '@kb-labs/studio-ui-core';

export interface UseContainerSizeReturn<T extends HTMLElement = HTMLDivElement> {
  ref: RefObject<T | null>;
  width: number;
  height: number;
  tier: ContainerBreakpointKey;
}

/**
 * Measure an element's rendered content box with ResizeObserver so plugins and
 * widgets can adapt to their actual container width across desktop, tablet, and mobile.
 */
export function useContainerSize<T extends HTMLElement = HTMLDivElement>(): UseContainerSizeReturn<T> {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 });

  useEffect(() => {
    const node = ref.current;
    if (!node) {
      return;
    }

    const update = (width: number, height: number) => {
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    };

    const rect = node.getBoundingClientRect();
    update(Math.round(rect.width), Math.round(rect.height));

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) {
        return;
      }
      update(Math.round(entry.contentRect.width), Math.round(entry.contentRect.height));
    });

    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  return {
    ref,
    width: size.width,
    height: size.height,
    tier: resolveContainerTier(size.width),
  };
}
