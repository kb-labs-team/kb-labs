import { MEDIA_QUERIES, type ViewportTier } from '@kb-labs/studio-ui-core';
import { useMediaQuery } from './use-media-query.js';

export interface UseViewportReturn {
  tier: ViewportTier;
  isMobile: boolean;
  isTablet: boolean;
  isDesktop: boolean;
  isWide: boolean;
  isTouch: boolean;
}

/**
 * Track the active Studio viewport tier and coarse-pointer state using canonical
 * breakpoints from `@kb-labs/studio-ui-core`.
 */
export function useViewport(): UseViewportReturn {
  const isMobile = useMediaQuery(MEDIA_QUERIES.mobile, false);
  const isTablet = useMediaQuery(MEDIA_QUERIES.tablet, false);
  const isWide = useMediaQuery(MEDIA_QUERIES.wide, false);
  const isTouch = useMediaQuery(MEDIA_QUERIES.touch, false);

  const isDesktop = !isMobile && !isTablet;
  const tier: ViewportTier = isMobile
    ? 'mobile'
    : isTablet
      ? 'tablet'
      : isWide
        ? 'wide'
        : 'desktop';

  return {
    tier,
    isMobile,
    isTablet,
    isDesktop,
    isWide,
    isTouch,
  };
}
