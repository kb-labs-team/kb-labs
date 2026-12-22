/**
 * Canonical responsive breakpoints and media queries for KB Labs Studio.
 *
 * Viewport tiers govern the shell layout (mobile bottom bar, tablet rail + overlay,
 * desktop docked rail + panel). Container breakpoints govern internal page and widget
 * layouts so plugins adapt to their available width rather than guessing the device.
 */

export const breakpoints = {
  sm: 640,
  md: 768,
  lg: 1024,
  xl: 1280,
} as const;

export const containerBreakpoints = {
  xs: 320,
  sm: 540,
  md: 768,
  lg: 960,
} as const;

export type BreakpointKey = keyof typeof breakpoints;
export type ContainerBreakpointKey = keyof typeof containerBreakpoints;
export type ViewportTier = 'mobile' | 'tablet' | 'desktop' | 'wide';

export const MEDIA_QUERIES = {
  mobile: `(max-width: ${breakpoints.md - 1}px)`,
  tablet: `(min-width: ${breakpoints.md}px) and (max-width: ${breakpoints.lg - 1}px)`,
  desktop: `(min-width: ${breakpoints.lg}px)`,
  wide: `(min-width: ${breakpoints.xl}px)`,
  touch: '(pointer: coarse)',
  reducedMotion: '(prefers-reduced-motion: reduce)',
} as const;

export function resolveViewportTier(width: number): ViewportTier {
  if (width < breakpoints.md) {
    return 'mobile';
  }
  if (width < breakpoints.lg) {
    return 'tablet';
  }
  if (width < breakpoints.xl) {
    return 'desktop';
  }
  return 'wide';
}

export function resolveContainerTier(width: number): ContainerBreakpointKey {
  if (width >= containerBreakpoints.lg) {
    return 'lg';
  }
  if (width >= containerBreakpoints.md) {
    return 'md';
  }
  if (width >= containerBreakpoints.sm) {
    return 'sm';
  }
  return 'xs';
}
